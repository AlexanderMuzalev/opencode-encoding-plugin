// encoding plugin: registers encoding_detect / encoding_read / encoding_write /
// encoding_edit / encoding_fix_newlines in the OpenCode server. Safe handling of
// source files whose bytes must stay in an explicitly named non-UTF-8 encoding
// (CP1251 etc.): the built-in read/write/edit tools always re-encode through UTF-8.
//
// Every tool asserts the matching permission against a canonical absolute path:
// readers assert "read", writers assert "edit", and paths outside the active
// Location also assert "external_directory".

import { Plugin } from "@opencode/plugin";
import fs from "node:fs";
import path from "node:path";
import {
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
        return { abs: canonicalPath(requested), dir: canonicalPath(dir) };
    } catch (e) {
        return { failure: reply({ error: "io-error", path: requested, code: e.code ?? "unknown" }) };
    }
}

function isOutside(dir, abs) {
    const rel = path.relative(dir, abs);
    return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
}

async function assertAccess(ctx, context, action, { abs, dir }) {
    const source = { type: "tool", messageID: context.messageID, id: context.id };
    const base = { sessionID: context.sessionID, agent: context.agent, source };
    if (isOutside(dir, abs)) {
        await ctx.permission.assert({
            ...base,
            action: "external_directory",
            resources: [abs],
            save: [],
        });
    }
    await ctx.permission.assert({ ...base, action, resources: [abs], save: [abs] });
}

function statOrNull(abs) {
    try {
        return fs.statSync(abs);
    } catch {
        return null;
    }
}

function readBytes(abs, required) {
    const st = statOrNull(abs);
    if (!st || st.isDirectory()) {
        return required
            ? { failure: reply({ error: "missing-file", path: abs }) }
            : { data: null };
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

function atomicWrite(target, bytes) {
    // Swap a temp file into the authorized path so a failed write never
    // truncates the original. Callers wrap this in their own error handling.
    const existing = fs.statSync(target, { throwIfNoEntry: false });
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const nonce = Math.random().toString(36).slice(2);
    const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.${nonce}.tmp`);
    // A missing target uses Node's default mode for new files (0666 before umask).
    // On POSIX, replacements start without group or other access.
    const fd = fs.openSync(tmp, "wx", existing ? existing.mode & 0o600 : 0o666);
    try {
        try {
            fs.writeFileSync(fd, bytes);
            if (existing) fs.fchmodSync(fd, existing.mode & 0o777);
        } finally {
            fs.closeSync(fd);
        }
        // Windows can briefly hold a freshly written file (indexer / antivirus),
        // making the replace fail with EPERM. Retry a few times before giving up.
        for (let attempt = 0; ; attempt++) {
            try {
                fs.renameSync(tmp, target);
                break;
            } catch (e) {
                if (attempt >= 4 || (e.code !== "EPERM" && e.code !== "EACCES")) throw e;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
            }
        }
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* already removed */ }
        throw e;
    }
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
    const body = exists ? (bomEncoding ? splitBOM(data).body : data) : null;
    let currentNewlines = exists ? newlineStyle(data) : "none";
    if (exists && (enc.label === "utf-16le" || enc.label === "utf-16be")) {
        const dec = decodeStrict(body, enc.label);
        if (!dec.error) currentNewlines = textNewlineStyle(dec.text);
    }
    return { data, body, currentNewlines, bomEncoding };
}

// Shared encode/verify/write path. `originalBody` ({ text, bytes }) enables the
// byte-fidelity check used by edit: re-encoding the untouched original text
// must reproduce its bytes exactly, otherwise the edit could corrupt other parts.
function encodeAndWrite(abs, enc, bomEncoding, text, originalBody) {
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
    const bytes = bomEncoding
        ? Buffer.concat([bomBytes(bomEncoding), encoded.bytes])
        : encoded.bytes;
    try {
        atomicWrite(abs, bytes);
    } catch (e) {
        return { failure: reply({ error: "io-error", path: abs, code: e.code ?? "unknown" }) };
    }
    return { bytes };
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
                    "(none, utf-8, utf-16le, utf-16be), newline style (crlf, lf, cr, mixed, none) and size. " +
                    "Never guesses the encoding.",
                input: pathSchema,
                options: { namespace: "encoding", codemode: true },
                execute: async (input, context) => {
                    const target = resolveTarget(ctx, input.path);
                    if (target.failure) return target.failure;
                    const { abs } = target;
                    await assertAccess(ctx, context, "read", target);
                    const file = readBytes(abs, true);
                    if (file.failure) return file.failure;
                    const data = file.data;
                    const bom = bomInfo(data);
                    let newlines = newlineStyle(data);
                    if (bom && bom.encoding.startsWith("utf-16")) {
                        const dec = decodeStrict(splitBOM(data).body, bom.encoding);
                        if (!dec.error) newlines = textNewlineStyle(dec.text);
                    }
                    return reply({
                        path: abs,
                        encoding: classifyBytes(data),
                        bom: bom?.encoding ?? "none",
                        newlines,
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
                options: { namespace: "encoding", codemode: true },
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
                    "Encode text with the explicitly named encoding and atomically overwrite the file. " +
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
                options: { namespace: "encoding", codemode: true },
                execute: async (input, context) => {
                    const { abs, enc, failure } = await authorizeEdit(ctx, context, input);
                    if (failure) return failure;
                    const prep = prepareEdit(abs, enc, input, {
                        required: false,
                        bomChoice: input.bom ?? "keep",
                    });
                    if (prep.failure) return prep.failure;
                    const { currentNewlines, bomEncoding } = prep;
                    let style = input.newline ?? "keep";
                    if (style === "keep") {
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
                    const out = encodeAndWrite(abs, enc, bomEncoding, text, null);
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
                options: { namespace: "encoding", codemode: true },
                execute: async (input, context) => {
                    const { abs, enc, failure } = await authorizeEdit(ctx, context, input);
                    if (failure) return failure;
                    const prep = prepareEdit(abs, enc, input, {
                        required: true,
                        bomChoice: "keep",
                        allowForcedRawBom: true,
                    });
                    if (prep.failure) return prep.failure;
                    const { body, currentNewlines, bomEncoding } = prep;
                    const decoded = decodeStrict(body, enc.label);
                    if (decoded.error) {
                        return reply({ error: decoded.error, ...encodingFields(enc), path: abs });
                    }
                    const originalText = decoded.text;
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
                    const out = encodeAndWrite(abs, enc, bomEncoding, replaced.text, {
                        text: originalText,
                        bytes: body,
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
                        replacements: replaced.count,
                        byte_fidelity: "ok",
                        roundtrip: "ok",
                    });
                },
            });

            editor.add({
                name: "fix_newlines",
                description:
                    "Convert a file's line endings in place at byte level (encoding bytes untouched, no encoding " +
                    "argument). Refuses NUL-containing and binary-looking files, and changes that could " +
                    "corrupt UTF-16. Only on an explicit user request; idempotent.",
                input: {
                    type: "object",
                    properties: { path: { type: "string" }, to: { type: "string", enum: ["crlf", "lf", "cr"] } },
                    required: ["path", "to"],
                    additionalProperties: false,
                },
                options: { namespace: "encoding", codemode: true },
                execute: async (input, context) => {
                    const target = resolveTarget(ctx, input.path);
                    if (target.failure) return target.failure;
                    const { abs } = target;
                    await assertAccess(ctx, context, "edit", target);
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
                    const before = newlineStyle(data);
                    const fixed = fixNewlineBytes(data, input.to);
                    if (fixed.equals(data)) return reply({ path: abs, newlines: before, changed: "no" });
                    // A CR or LF byte can be part of a UTF-16 character even without NULs.
                    if (!bom && data.length % 2 === 0 &&
                        (!decodeStrict(data, "utf-16le").error || !decodeStrict(data, "utf-16be").error)) {
                        return reply({
                            error: "unsafe-encoding",
                            path: abs,
                            hint: "file could be UTF-16; normalize via encoding_read/encoding_write with a named encoding",
                        });
                    }
                    try {
                        atomicWrite(abs, fixed);
                    } catch (e) {
                        return reply({ error: "io-error", path: abs, code: e.code ?? "unknown" });
                    }
                    return reply({
                        path: abs,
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
