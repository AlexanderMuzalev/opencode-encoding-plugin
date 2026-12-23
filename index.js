// encoding plugin: registers encoding_detect / encoding_read / encoding_write /
// encoding_edit / encoding_fix_newlines in the OpenCode server. Safe handling of
// source files whose bytes must stay in an explicitly named non-UTF-8 encoding
// (CP1251 etc.): the built-in read/write/edit tools always re-encode through UTF-8.
//
// Resolve links before deriving OpenCode permission resources. Only disk I/O
// and tool reports use the canonical absolute path for internal files.

import { Plugin } from "@opencode/plugin";
import fs from "node:fs";
import path from "node:path";
import {
    SINGLE_BYTE_LABELS,
    asciiSafeName,
    bomInfo,
    bomBytes,
    bomMatches,
    classifyBytes,
    conflicts,
    decodeStrict,
    encodeText,
    fixNewlineBytes,
    formatReport,
    looksLikeBinary,
    newlineStyle,
    normalizeNewlineText,
    replaceText,
    resolveEncoding,
    splitBOM,
    splitLines,
    textNewlineStyle,
} from "./core.js";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LINES = 2000;
const NEWLINE_ENCODINGS = new Set(["utf-8", "us-ascii", "iso-8859-1", ...SINGLE_BYTE_LABELS]);

function report(fields) {
    return formatReport(fields);
}

function reply(fields) {
    return { content: report(fields) };
}

function locationDir(ctx) {
    return ctx.location?.directory ?? process.cwd();
}

function canonicalPath(abs) {
    try {
        return fs.realpathSync.native(abs);
    } catch (e) {
        const dir = path.dirname(abs);
        // A new file can have missing ancestors. Do not fall back on broken links.
        if (e.code !== "ENOENT" || dir === abs || fs.lstatSync(abs, { throwIfNoEntry: false })) throw e;
        return path.join(canonicalPath(dir), path.basename(abs));
    }
}

function resolveTarget(ctx, p) {
    if (typeof p !== "string" || p === "") return { failure: reply({ error: "invalid-path" }) };
    const dir = locationDir(ctx);
    const requested = path.isAbsolute(p) ? path.normalize(p) : path.resolve(dir, p);
    try {
        const abs = canonicalPath(requested);
        const location = canonicalPath(dir);
        const projectDir = ctx.location?.project?.directory;
        let external = isOutside(location, abs);
        if (external && projectDir && path.isAbsolute(projectDir)) {
            const project = canonicalPath(projectDir);
            // OpenCode can use a filesystem root for a project without a VCS.
            if (project !== path.parse(project).root) external = isOutside(project, abs);
        }
        const resource = permissionPath(external ? abs : path.relative(location, abs) || ".");
        return { abs, resource, external };
    } catch (e) {
        return { failure: reply({ error: "io-error", path: requested, code: e.code ?? "unknown" }) };
    }
}

function isOutside(dir, abs) {
    const rel = path.relative(dir, abs);
    return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
}

function permissionPath(file) {
    return file.split(path.sep).join("/");
}

async function assertAccess(ctx, context, action, { abs, resource, external }) {
    const source = { type: "tool", messageID: context.messageID, id: context.id };
    const base = { sessionID: context.sessionID, agent: context.agent, source };
    if (external) {
        const pattern = permissionPath(path.join(path.dirname(abs), "*"));
        await ctx.permission.assert({
            ...base,
            action: "external_directory",
            resources: [pattern],
            save: [pattern],
        });
    }
    await ctx.permission.assert({ ...base, action, resources: [resource], save: [resource] });
}

function readBytes(abs, required) {
    let st;
    try {
        st = fs.statSync(abs, { throwIfNoEntry: false });
    } catch (e) {
        return { failure: reply({ error: "io-error", path: abs, code: e.code ?? "unknown" }) };
    }
    if (!st && !required) return { data: null };
    if (!st || st.isDirectory()) {
        return { failure: reply({ error: "missing-file", path: abs }) };
    }
    if (!st.isFile()) {
        return {
            failure: reply({ error: "not-regular-file", path: abs, hint: "only regular files can be read" }),
        };
    }
    if (st.size > MAX_FILE_BYTES) {
        return { failure: reply({ error: "file-too-large", path: abs, limit: MAX_FILE_BYTES }) };
    }
    try {
        return { data: fs.readFileSync(abs) };
    } catch (e) {
        return { failure: reply({ error: "io-error", path: abs, code: e.code ?? "unknown" }) };
    }
}

function writeBytes(abs, bytes) {
    if (bytes.length > MAX_FILE_BYTES) {
        return { failure: reply({ error: "file-too-large", path: abs, limit: MAX_FILE_BYTES, bytes: bytes.length }) };
    }
    try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, bytes);
    } catch (e) {
        return { failure: reply({ error: "io-error", path: abs, code: e.code ?? "unknown" }) };
    }
    return { bytes, changed: "yes" };
}

function encodingFields(enc) {
    return {
        encoding: enc.label,
        ...(enc.requested !== enc.label ? { requested: enc.requested } : {}),
        ...(enc.note ? { label_note: enc.note } : {}),
    };
}

function encodingError(enc, raw) {
    return reply({
        error: enc.error,
        encoding: asciiSafeName(String(raw)),
        ...(enc.hint ? { hint: enc.hint } : {}),
    });
}

async function authorizeEdit(ctx, context, input) {
    const target = resolveTarget(ctx, input.path);
    if (target.failure) return target;
    const { abs } = target;
    const enc = resolveEncoding(input.encoding);
    if (enc.error) return { failure: encodingError(enc, input.encoding) };
    await assertAccess(ctx, context, "edit", target);
    return { abs, enc };
}

// A destination encoding cannot tell us the byte order of the existing file.
function sourceNewlines(data, kind) {
    if (kind !== "utf-16") return newlineStyle(data);
    const { encoding, body } = splitBOM(data);
    if (!encoding) return "unknown";
    const decoded = decodeStrict(body, encoding);
    return decoded.error ? "unknown" : textNewlineStyle(decoded.text);
}

// Keep preparation and writing synchronous after authorization so overlapping
// edits in this process cannot read the same file version before either writes.
function prepareEdit(abs, enc, input, { required, bomChoice, allowForcedRawBom = false }) {
    const existing = readBytes(abs, required);
    if (existing.failure) return { failure: existing.failure };
    const data = existing.data;
    const exists = data !== null;
    const kind = exists ? classifyBytes(data) : "missing";
    const existingBom = exists ? bomInfo(data) : null;
    const chosen = bomChoice ?? "keep";
    let bomEncoding = chosen === "keep"
        ? (existingBom?.encoding ?? null)
        : (chosen === "none" ? null : chosen);
    if (bomEncoding && !bomMatches(bomEncoding, enc.label)) {
        if (allowForcedRawBom && input.force === true) {
            bomEncoding = null;
        } else {
            return {
                failure: reply({
                    error: "bom-conflict",
                    path: abs,
                    bom: bomEncoding,
                    ...encodingFields(enc),
                    hint: "a BOM must match the named encoding; choose a matching encoding or drop the BOM",
                }),
            };
        }
    }
    if (conflicts(kind, enc.label) && input.force !== true) {
        return {
            failure: reply({
                error: "encoding-conflict",
                ...encodingFields(enc),
                detected: kind,
                hint: "pass force=true only when this file must be stored in the stated encoding",
            }),
        };
    }
    return { data, kind, bomEncoding };
}

// Shared encode/verify/write path. `originalBody` ({ text, bytes }) enables the
// byte-fidelity check used by edit: re-encoding the untouched original text
// must reproduce its bytes exactly, otherwise the edit could corrupt other parts.
function encodeAndWrite(abs, enc, { data, bomEncoding }, text, { originalBody, force }) {
    const encoded = encodeText(text, enc.label);
    if (encoded.error === "not-supported") {
        return {
            failure: reply({
                error: "not-supported",
                ...encodingFields(enc),
                hint: "writing supports UTF-8, UTF-16 and single-byte code pages",
            }),
        };
    }
    if (encoded.error) {
        return {
            failure: reply({
                error: encoded.error,
                ...encodingFields(enc),
                position: encoded.position,
                character: encoded.character,
            }),
        };
    }
    const back = decodeStrict(encoded.bytes, enc.label);
    if (back.error || back.text !== text) {
        return {
            failure: reply({
                error: "roundtrip-mismatch",
                path: abs,
                ...encodingFields(enc),
                hint: "encoded bytes do not decode back to the requested text; nothing was written",
            }),
        };
    }
    if (originalBody) {
        const rebuilt = encodeText(originalBody.text, enc.label);
        if (rebuilt.error || !rebuilt.bytes.equals(originalBody.bytes)) {
            return {
                failure: reply({
                    error: "byte-fidelity",
                    path: abs,
                    ...encodingFields(enc),
                    hint: "decoding and re-encoding the original bytes is not byte-identical; nothing was written",
                }),
            };
        }
    }
    // The next read strips a matching signature even with force=true.
    const prefix = !bomEncoding && bomInfo(encoded.bytes);
    if (prefix && (prefix.encoding === enc.label || force !== true)) {
        return {
            failure: reply({
                error: "bom-conflict", path: abs, ...encodingFields(enc), bom: prefix.encoding,
                hint: prefix.encoding === enc.label
                    ? "leading U+FEFF would be stripped on read; write with an explicit matching BOM to keep it as text"
                    : "output starts with a different encoding's BOM; use force=true only for intentional raw bytes",
            }),
        };
    }
    const bytes = bomEncoding
        ? Buffer.concat([bomBytes(bomEncoding), encoded.bytes])
        : encoded.bytes;
    if (data !== null && bytes.equals(data)) return { bytes, changed: "no" };
    return writeBytes(abs, bytes);
}

const pathSchema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };

export default Plugin.define({
    id: "encoding",
    async setup(ctx) {
        await ctx.tool.transform((editor) => {
            editor.namespace({
                name: "encoding",
                description:
                    "Read, write and edit files whose bytes must stay in an explicitly named non-UTF-8 encoding " +
                    "(user statement or project declaration, e.g. CP1251 for .pas/.dfm/.lpi/.dpr). " +
                    "Never substitute a guessed encoding. Writers (write/edit/fix_newlines) obey the agent's " +
                    "edit permission; readers and detect obey the read permission.",
            });

            editor.add({
                name: "detect",
                description:
                    "Report a file's byte class (utf-8, utf-8-bom, utf-16, ascii, non-utf8), BOM " +
                    "(none, utf-8, utf-16le, utf-16be), newline style (crlf, lf, cr, mixed, none, " +
                    "or unknown for UTF-16 without a reliable decode) and size. " +
                    "Never guesses the encoding.",
                input: pathSchema,
                options: { namespace: "encoding", codemode: true, permission: "read" },
                execute: async (input, context) => {
                    const target = resolveTarget(ctx, input.path);
                    if (target.failure) return target.failure;
                    const { abs } = target;
                    await assertAccess(ctx, context, "read", target);
                    const file = readBytes(abs, true);
                    if (file.failure) return file.failure;
                    const data = file.data;
                    const kind = classifyBytes(data);
                    return reply({
                        path: abs,
                        encoding: kind,
                        bom: bomInfo(data)?.encoding ?? "none",
                        newlines: sourceNewlines(data, kind),
                        bytes: data.length,
                    });
                },
            });

            editor.add({
                name: "read",
                description:
                    "Decode a file with the explicitly named encoding and return its text (normalized to LF, " +
                    "with a line window). Reports the BOM; a BOM or UTF-16 bytes that disagree with the named " +
                    "encoding are refused unless force=true. Name utf-16le/utf-16be explicitly, not utf-16. " +
                    "Use for reading real Cyrillic comments/strings in CP1251 sources instead of the read tool's mojibake.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        encoding: { type: "string" },
                        offset: { type: "integer", description: "first line, 1-based (default 1)" },
                        limit: { type: "integer", description: `max lines (default 2000, capped at ${MAX_LINES})` },
                        force: { type: "boolean" },
                    },
                    required: ["path", "encoding"],
                    additionalProperties: false,
                },
                options: { namespace: "encoding", codemode: true, permission: "read" },
                execute: async (input, context) => {
                    const target = resolveTarget(ctx, input.path);
                    if (target.failure) return target.failure;
                    const { abs } = target;
                    const enc = resolveEncoding(input.encoding);
                    if (enc.error) return encodingError(enc, input.encoding);
                    await assertAccess(ctx, context, "read", target);
                    const file = readBytes(abs, true);
                    if (file.failure) return file.failure;
                    const data = file.data;
                    const kind = classifyBytes(data);
                    const { encoding: bomEncoding, body } = splitBOM(data);
                    const matchingBom = bomMatches(bomEncoding, enc.label);
                    if (bomEncoding && !matchingBom && input.force !== true) {
                        return reply({
                            error: "bom-conflict",
                            path: abs,
                            bom: bomEncoding,
                            ...encodingFields(enc),
                            hint: `file has a ${bomEncoding} BOM; use encoding=${bomEncoding} or pass force=true`,
                        });
                    }
                    if (conflicts(kind, enc.label) && input.force !== true) {
                        return reply({
                            error: "encoding-conflict",
                            ...encodingFields(enc),
                            detected: kind,
                            hint: "pass force=true to decode these bytes as the stated encoding",
                        });
                    }
                    const decoded = decodeStrict(matchingBom ? body : data, enc.label);
                    if (decoded.error) return reply({ error: decoded.error, ...encodingFields(enc), path: abs });
                    const lines = splitLines(decoded.text);
                    const start = Math.max(1, Math.floor(input.offset ?? 1));
                    const count = Math.min(MAX_LINES, Math.max(0, Math.floor(input.limit ?? 2000)));
                    const window = lines.slice(start - 1, start - 1 + count);
                    const truncated = start > 1 || start - 1 + window.length < lines.length ? "yes" : "no";
                    const header = report({
                        path: abs,
                        ...encodingFields(enc),
                        detected: kind,
                        bom: bomEncoding ?? "none",
                        force: input.force === true ? "yes" : "no",
                        newlines: textNewlineStyle(decoded.text),
                        bytes: data.length,
                        lines: lines.length,
                        window: window.length ? `${start}-${start + window.length - 1}` : "empty",
                        truncated,
                    });
                    // splitLines() reports logical lines, so a final newline has
                    // no phantom element. Restore it in the returned text when
                    // the window reaches the end, otherwise read -> write loses
                    // the file's trailing newline.
                    let windowText = window.join("\n");
                    if (window.length && start - 1 + window.length === lines.length && /[\r\n]$/.test(decoded.text)) {
                        windowText += "\n";
                    }
                    return { content: `${header}\n--- text (LF-normalized) ---\n${windowText}` };
                },
            });

            editor.add({
                name: "write",
                description:
                    "Encode text with the explicitly named encoding and write directly to the file. " +
                    "newline: keep (current style, LF for new files), crlf, lf or cr; mixed styles must be " +
                    "resolved explicitly. bom: keep (default, preserves the existing BOM), none, utf-8, " +
                    "utf-16le or utf-16be; a BOM must match the named encoding. Refuses UTF-8/UTF-16-stored " +
                    "bytes unless force=true; nothing is written on unencodable characters or a failed round-trip.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        encoding: { type: "string" },
                        text: { type: "string" },
                        newline: { type: "string", enum: ["keep", "crlf", "lf", "cr"] },
                        bom: { type: "string", enum: ["keep", "none", "utf-8", "utf-16le", "utf-16be"] },
                        force: { type: "boolean" },
                    },
                    required: ["path", "encoding", "text"],
                    additionalProperties: false,
                },
                options: { namespace: "encoding", codemode: true, permission: "edit" },
                execute: async (input, context) => {
                    const { abs, enc, failure } = await authorizeEdit(ctx, context, input);
                    if (failure) return failure;
                    const prep = prepareEdit(abs, enc, input, {
                        required: false,
                        bomChoice: input.bom ?? "keep",
                    });
                    if (prep.failure) return prep.failure;
                    const { data, kind, bomEncoding } = prep;
                    let style = input.newline ?? "keep";
                    if (style === "keep") {
                        const currentNewlines = data ? sourceNewlines(data, kind) : "none";
                        if (currentNewlines === "unknown") {
                            return reply({
                                error: "unknown-newlines", path: abs,
                                hint: "cannot determine existing UTF-16 line endings; pass newline=crlf|lf|cr explicitly",
                            });
                        }
                        if (currentNewlines === "none") style = "lf";
                        else if (currentNewlines === "mixed") {
                            return reply({
                                error: "mixed-newlines",
                                path: abs,
                                newlines: currentNewlines,
                                hint: "mixed newlines cannot be reconstructed from LF-normalized text; pass newline=crlf|lf|cr explicitly",
                            });
                        } else style = currentNewlines;
                    }
                    const text = normalizeNewlineText(input.text, style);
                    const out = encodeAndWrite(abs, enc, prep, text, { force: input.force });
                    if (out.failure) return out.failure;
                    const newlines = (enc.label === "utf-16le" || enc.label === "utf-16be")
                        ? textNewlineStyle(text)
                        : newlineStyle(out.bytes);
                    return reply({
                        path: abs,
                        ...encodingFields(enc),
                        bom: bomEncoding ?? "none",
                        newlines,
                        bytes: out.bytes.length,
                        changed: out.changed,
                        roundtrip: "ok",
                    });
                },
            });

            editor.add({
                name: "edit",
                description:
                    "Replace one exact string in a file stored in the explicitly named encoding, preserving every " +
                    "other byte (BOM, CRLF and mixed newlines untouched). oldString/newString are written with LF " +
                    "and converted to the file's uniform newline style (newline=auto, default); mixed-newline files " +
                    "require exact matches (newline=exact). Exactly one match is required unless replaceAll=true. " +
                    "Nothing is written on no-match, multiple-matches, unencodable text, or a failed round-trip / " +
                    "byte-fidelity check.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        encoding: { type: "string" },
                        oldString: { type: "string" },
                        newString: { type: "string" },
                        newline: { type: "string", enum: ["auto", "exact"] },
                        replaceAll: { type: "boolean" },
                        force: { type: "boolean" },
                    },
                    required: ["path", "encoding", "oldString", "newString"],
                    additionalProperties: false,
                },
                options: { namespace: "encoding", codemode: true, permission: "edit" },
                execute: async (input, context) => {
                    const { abs, enc, failure } = await authorizeEdit(ctx, context, input);
                    if (failure) return failure;
                    const prep = prepareEdit(abs, enc, input, {
                        required: true,
                        bomChoice: "keep",
                        allowForcedRawBom: true,
                    });
                    if (prep.failure) return prep.failure;
                    const { data, bomEncoding } = prep;
                    const body = bomEncoding ? splitBOM(data).body : data;
                    const decoded = decodeStrict(body, enc.label);
                    if (decoded.error) {
                        return reply({ error: decoded.error, ...encodingFields(enc), path: abs });
                    }
                    const originalText = decoded.text;
                    const currentNewlines = textNewlineStyle(originalText);
                    let oldString = input.oldString;
                    let newString = input.newString;
                    if ((input.newline ?? "auto") === "auto" && ["crlf", "lf", "cr"].includes(currentNewlines)) {
                        oldString = normalizeNewlineText(oldString, currentNewlines);
                        newString = normalizeNewlineText(newString, currentNewlines);
                    }
                    const replaced = replaceText(originalText, oldString, newString, input.replaceAll === true);
                    if (replaced.error) {
                        return reply({
                            error: replaced.error,
                            path: abs,
                            ...encodingFields(enc),
                            ...(replaced.count ? { matches: replaced.count } : {}),
                            hint: replaced.error === "multiple-matches"
                                ? "pass replaceAll=true to replace every match"
                                : "oldString must match the file's exact text and newline style",
                        });
                    }
                    const out = encodeAndWrite(abs, enc, prep, replaced.text, {
                        originalBody: { text: originalText, bytes: body },
                        force: input.force,
                    });
                    if (out.failure) return out.failure;
                    const newlines = (enc.label === "utf-16le" || enc.label === "utf-16be")
                        ? textNewlineStyle(replaced.text)
                        : newlineStyle(out.bytes);
                    return reply({
                        path: abs,
                        ...encodingFields(enc),
                        bom: bomEncoding ?? "none",
                        newlines,
                        bytes: out.bytes.length,
                        changed: out.changed,
                        replacements: out.changed === "yes" ? replaced.count : 0,
                        byte_fidelity: "ok",
                        roundtrip: "ok",
                    });
                },
            });

            editor.add({
                name: "fix_newlines",
                description:
                    "Convert only line endings in place on explicit request. Supply a known UTF-8 or single-byte " +
                    "encoding to resolve ambiguity with BOM-less UTF-16. Never guess. Refuses UTF-16 BOMs " +
                    "and binary-looking files.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        to: { type: "string", enum: ["crlf", "lf", "cr"] },
                        encoding: { type: "string", description: "Known UTF-8 or single-byte encoding, e.g. windows-1251" },
                    },
                    required: ["path", "to"],
                    additionalProperties: false,
                },
                options: { namespace: "encoding", codemode: true, permission: "edit" },
                execute: async (input, context) => {
                    const target = resolveTarget(ctx, input.path);
                    if (target.failure) return target.failure;
                    const { abs } = target;
                    await assertAccess(ctx, context, "edit", target);
                    const enc = input.encoding === undefined ? null : resolveEncoding(input.encoding);
                    if (enc?.error === "ambiguous-encoding" || enc?.label === "utf-16le" || enc?.label === "utf-16be") {
                        return reply({
                            error: enc.error ?? "not-supported", path: abs,
                            encoding: enc.label ?? enc.requested,
                            hint: "for UTF-16 use encoding_read and encoding_write with the known byte order",
                        });
                    }
                    if (enc?.error) return encodingError(enc, input.encoding);
                    if (enc && !NEWLINE_ENCODINGS.has(enc.label)) {
                        return reply({
                            error: "not-supported", path: abs, ...encodingFields(enc),
                            hint: "fix_newlines supports UTF-8 and single-byte encodings only",
                        });
                    }
                    const file = readBytes(abs, true);
                    if (file.failure) return file.failure;
                    const data = file.data;
                    const bom = bomInfo(data);
                    if ((bom && bom.encoding.startsWith("utf-16")) || looksLikeBinary(data)) {
                        return reply({
                            error: "unsafe-encoding",
                            path: abs,
                            hint: "file looks UTF-16 or binary; normalize via encoding_read/encoding_write with a named encoding",
                        });
                    }
                    const info = enc ? encodingFields(enc) : {};
                    if (enc) {
                        if (bom && !bomMatches(bom.encoding, enc.label)) {
                            return reply({ error: "bom-conflict", path: abs, ...info, bom: bom.encoding });
                        }
                        const decoded = decodeStrict(data, enc.label);
                        if (decoded.error) return reply({ path: abs, ...info, ...decoded });
                    }
                    const before = newlineStyle(data);
                    const fixed = fixNewlineBytes(data, input.to);
                    if (fixed.equals(data)) return reply({ path: abs, ...info, newlines: before, changed: "no" });
                    // A CR or LF byte can be part of a UTF-16 character even without NULs.
                    if (!enc && !bom && data.length % 2 === 0 &&
                        (!decodeStrict(data, "utf-16le").error || !decodeStrict(data, "utf-16be").error)) {
                        return reply({
                            error: "unsafe-encoding",
                            path: abs,
                            hint: "file could be UTF-16; retry with encoding only if known to be UTF-8 or single-byte text",
                        });
                    }
                    const out = writeBytes(abs, fixed);
                    if (out.failure) return out.failure;
                    return reply({
                        path: abs,
                        ...info,
                        newlines_before: before,
                        newlines_after: newlineStyle(fixed),
                        changed: "yes",
                        bytes: fixed.length,
                    });
                },
            });
        });
    },
});
