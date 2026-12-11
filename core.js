// encoding core: pure byte/text helpers for the encoding_* tools.
// Same semantics and error names as the retired source-encoding script:
// unknown-encoding, encoding-conflict, decode-failed, unencodable,
// unsafe-encoding, missing-file. An error result always means "not written".

// BOM detection is explicit: TextDecoder's default BOM stripping is what
// silently destroyed BOM bytes on the old read path.
export function bomInfo(b) {
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
        return { encoding: "utf-8", length: 3 };
    }
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
        return { encoding: "utf-16le", length: 2 };
    }
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
        return { encoding: "utf-16be", length: 2 };
    }
    return null;
}

export function splitBOM(b) {
    const info = bomInfo(b);
    if (!info) return { encoding: null, body: b };
    return { encoding: info.encoding, body: b.subarray(info.length) };
}

export function bomBytes(encoding) {
    if (encoding === "utf-8") return Buffer.from([0xef, 0xbb, 0xbf]);
    if (encoding === "utf-16le") return Buffer.from([0xff, 0xfe]);
    if (encoding === "utf-16be") return Buffer.from([0xfe, 0xff]);
    return null;
}

export function bomMatches(bomEncoding, label) {
    return !!bomEncoding && bomBytes(bomEncoding) !== null && bomEncoding === label;
}

// BOM-less UTF-16 has no signature; detect it by the NUL pattern in the high
// (LE) or low (BE) byte of each code unit. This is what the byte-level
// newline fixer must refuse before rewriting 0x0A/0x0D bytes.
export function looksLikeBOMlessUTF16(b) {
    if (b.length < 4 || b.length % 2 !== 0) return false;
    let lowNul = 0;
    let highNul = 0;
    const units = b.length / 2;
    for (let i = 0; i < b.length; i += 2) {
        if (b[i] === 0) lowNul++;
        if (b[i + 1] === 0) highNul++;
    }
    const le = highNul / units > 0.3 && lowNul / units < 0.05;
    const be = lowNul / units > 0.3 && highNul / units < 0.05;
    return le || be;
}

// Reject anything that is not plausibly single-byte/UTF-8 text before doing
// byte-level newline surgery: NULs and C0 control bytes are binary markers.
export function looksLikeBinary(b) {
    for (let i = 0; i < b.length; i++) {
        const x = b[i];
        if (x === 0 || x < 0x09 || x === 0x0b || x === 0x0c || (x > 0x0d && x < 0x20) || x === 0x7f) {
            return true;
        }
    }
    return false;
}

export function classifyBytes(b) {
    const bom = bomInfo(b);
    if (bom?.encoding === "utf-8") return "utf-8-bom";
    if (bom && bom.encoding.startsWith("utf-16")) return "utf-16";
    if (looksLikeBOMlessUTF16(b)) return "utf-16";
    try {
        const t = new TextDecoder("utf-8", { fatal: true }).decode(b);
        for (let i = 0; i < t.length; i++) {
            if (t.charCodeAt(i) > 0x7f) return "utf-8";
        }
        return "ascii";
    } catch {
        return "non-utf8";
    }
}

export function newlineCounts(b) {
    let crlf = 0;
    for (let i = 0; i < b.length - 1; i++) {
        if (b[i] === 0x0d && b[i + 1] === 0x0a) crlf++;
    }
    let lf = 0, cr = 0;
    for (let i = 0; i < b.length; i++) {
        if (b[i] === 0x0a) lf++;
        else if (b[i] === 0x0d) cr++;
    }
    return { crlf, lf: lf - crlf, cr: cr - crlf };
}

export function newlineStyle(b) {
    const counts = newlineCounts(b);
    const present = ["crlf", "lf", "cr"].filter((s) => counts[s] > 0);
    if (present.length === 0) return "none";
    if (present.length > 1) return "mixed";
    return present[0];
}

export function dominantNewline(b) {
    const counts = newlineCounts(b);
    const rank = { crlf: 0, lf: 1, cr: 2 };
    return ["crlf", "lf", "cr"].sort((x, y) => counts[y] - counts[x] || rank[x] - rank[y])[0];
}

export function normalizeNewlineText(text, style) {
    const t = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (style === "crlf") return t.replace(/\n/g, "\r\n");
    if (style === "cr") return t.replace(/\n/g, "\r");
    return t;
}

export function fixNewlineBytes(b, to) {
    const counts = newlineCounts(b);
    const outLen = to === "crlf"
        ? b.length + counts.lf + counts.cr
        : b.length - counts.crlf;
    const out = Buffer.allocUnsafe(outLen);
    let n = 0;
    for (let i = 0; i < b.length; i++) {
        const byte = b[i];
        if (byte === 0x0d || byte === 0x0a) {
            if (byte === 0x0d && b[i + 1] === 0x0a) i++; // consume CRLF as one break
            if (to === "crlf") {
                out[n++] = 0x0d;
                out[n++] = 0x0a;
            } else {
                out[n++] = to === "cr" ? 0x0d : 0x0a;
            }
        } else {
            out[n++] = byte;
        }
    }
    return out;
}

export function resolveLabel(name) {
    // Canonical WHATWG label via TextDecoder; null = unknown-encoding.
    if (typeof name !== "string" || name.trim() === "") return null;
    try {
        return new TextDecoder(name).encoding;
    } catch {
        return null;
    }
}

// WHATWG collapses several legacy names onto other code pages (latin1 ->
// windows-1252, utf-16 -> utf-16le). For a tool whose contract is "the
// encoding the user named", that silent substitution is wrong: implement the
// legacy encodings precisely, and refuse endian-ambiguous UTF-16 labels.
const LEGACY_LABELS = new Map([
    ["latin1", "iso-8859-1"], ["latin-1", "iso-8859-1"],
    ["iso-8859-1", "iso-8859-1"], ["iso8859-1", "iso-8859-1"],
    ["iso_8859-1", "iso-8859-1"], ["l1", "iso-8859-1"],
    ["us-ascii", "us-ascii"], ["ascii", "us-ascii"], ["usascii", "us-ascii"],
]);
const AMBIGUOUS_LABELS = new Set(["utf-16", "utf16", "unicode", "ucs-2", "ucs2"]);

export function resolveEncoding(name) {
    if (typeof name !== "string" || name.trim() === "") {
        return { error: "unknown-encoding" };
    }
    const requested = name.trim();
    const key = requested.toLowerCase();
    if (AMBIGUOUS_LABELS.has(key)) {
        return {
            error: "ambiguous-encoding",
            requested,
            hint: "name utf-16le or utf-16be explicitly; a BOM, if present, must match",
        };
    }
    if (LEGACY_LABELS.has(key)) {
        const label = LEGACY_LABELS.get(key);
        return {
            label,
            requested,
            ...(key !== label ? { note: `${requested} interpreted as ${label}` } : {}),
        };
    }
    let label;
    try {
        label = new TextDecoder(requested).encoding;
    } catch {
        return { error: "unknown-encoding", requested };
    }
    // Never canonicalize silently: the tool reports `requested` and `note`.
    const note = label !== key ? `WHATWG canonical label for ${requested} is ${label}` : undefined;
    return { label, requested, note };
}

export function conflicts(kind, label) {
    if ((kind === "utf-8" || kind === "utf-8-bom") && label !== "utf-8") return true;
    if (kind === "utf-16" && label !== "utf-16le" && label !== "utf-16be") return true;
    return false;
}

export function decodeStrict(b, label) {
    // fatal is supported by every WHATWG decoder: an invalid byte (an undefined
    // byte in a single-byte code page, or a lone UTF-16 surrogate) throws
    // instead of silently emitting U+FFFD. A real U+FFFD character in a valid
    // UTF-8 stream (EF BF BD) is therefore accepted. ignoreBOM keeps BOM
    // handling explicit in splitBOM() instead of silently stripping it here.
    if (label === "iso-8859-1") {
        const buf = Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
        return { text: buf.toString("latin1") };
    }
    if (label === "us-ascii") {
        for (let i = 0; i < b.length; i++) {
            if (b[i] >= 0x80) return { error: "decode-failed", position: String(i) };
        }
        const buf = Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
        return { text: buf.toString("latin1") };
    }
    try {
        const text = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(b);
        return { text };
    } catch {
        return { error: "decode-failed" };
    }
}

// The definitive WHATWG single-byte encodings. Anything else (Shift_JIS, GBK,
// EUC-JP, Big5, ...) is multi-byte or stateful and must be refused for writing
// rather than half-encoded. Undefined bytes within these pages are skipped, not
// a reason to reject the whole code page.
export const SINGLE_BYTE_LABELS = new Set([
    "ibm866", "iso-8859-2", "iso-8859-3", "iso-8859-4", "iso-8859-5",
    "iso-8859-6", "iso-8859-7", "iso-8859-8", "iso-8859-8-i", "iso-8859-10",
    "iso-8859-13", "iso-8859-14", "iso-8859-15", "iso-8859-16",
    "koi8-r", "koi8-u", "macintosh", "windows-874",
    "windows-1250", "windows-1251", "windows-1252", "windows-1253",
    "windows-1254", "windows-1255", "windows-1256", "windows-1257", "windows-1258",
    "x-mac-cyrillic", "x-user-defined",
]);

const singleByteCache = new Map();

function singleByteEncoderMap(label) {
    // Derive an encoder from the decoder. Only single-byte code pages qualify;
    // bytes without a defined glyph (which decode to U+FFFD) are simply absent
    // from the map, so encodeText reports "unencodable" for those characters.
    if (singleByteCache.has(label)) return singleByteCache.get(label);
    if (!SINGLE_BYTE_LABELS.has(label)) {
        singleByteCache.set(label, null);
        return null;
    }
    const dec = new TextDecoder(label);
    const map = new Map();
    for (let b = 0x80; b <= 0xff; b++) {
        const ch = dec.decode(new Uint8Array([b]));
        if (ch.length !== 1 || ch === "\ufffd") continue; // undefined byte
        if (!map.has(ch)) map.set(ch, b); // first byte wins if two map to one glyph
    }
    singleByteCache.set(label, map);
    return map;
}

export function encodeText(text, label) {
    if (label === "utf-8") return { bytes: Buffer.from(text, "utf-8") };
    if (label === "iso-8859-1" || label === "us-ascii") {
        const limit = label === "us-ascii" ? 0x80 : 0x100;
        const out = Buffer.alloc(text.length);
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code >= limit) {
                const cp = text.codePointAt(i);
                return {
                    error: "unencodable", encoding: label, position: String(i),
                    character: "U+" + cp.toString(16).toUpperCase(),
                };
            }
            out[i] = code;
        }
        return { bytes: out };
    }
    if (label === "utf-16le" || label === "utf-16be") {
        const le = Buffer.from(text, "utf16le");
        if (label === "utf-16le") return { bytes: le };
        const be = Buffer.from(le);
        for (let i = 0; i + 1 < be.length; i += 2) {
            const t = be[i];
            be[i] = be[i + 1];
            be[i + 1] = t;
        }
        return { bytes: be };
    }
    const map = singleByteEncoderMap(label);
    if (map === null) return { error: "not-supported", encoding: label };
    const out = Buffer.alloc(text.length);
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
            out[n++] = code;
            continue;
        }
        const b = map.get(text[i]);
        if (b === undefined) {
            const cp = text.codePointAt(i);
            return { error: "unencodable", encoding: label, position: String(i), character: "U+" + cp.toString(16).toUpperCase() };
        }
        out[n++] = b;
    }
    return { bytes: out.subarray(0, n) };
}

export function asciiSafeName(name) {
    // Report-safe rendering of a possibly non-ASCII codec name.
    return /^[\x20-\x7e]*$/.test(name) ? name : JSON.stringify(name);
}

export function safeValue(v) {
    // Keep key=value output parseable: a control character in a path must not
    // be able to inject a fake header line into the tool result.
    if (v === undefined || v === null) return "";
    return String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) =>
        "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function formatReport(fields) {
    return Object.entries(fields).map(([k, v]) => `${k}=${safeValue(v)}`).join("\n");
}

export function splitLines(text) {
    // LF-normalized text with no phantom trailing element for a final newline.
    const t = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (t === "") return [];
    const parts = t.split("\n");
    if (parts[parts.length - 1] === "") parts.pop();
    return parts;
}

export function replaceText(text, oldString, newString, replaceAll) {
    // Literal replacement, never a regexp: split/join also keeps "$&", "$'" etc.
    // in newString literal (String.replace with a string would interpolate them).
    if (typeof oldString !== "string" || oldString.length === 0) {
        return { error: "invalid-edit" };
    }
    const parts = text.split(oldString);
    const count = parts.length - 1;
    if (count === 0) return { error: "no-match" };
    if (count > 1 && !replaceAll) return { error: "multiple-matches", count };
    return { text: parts.join(newString), count };
}

export function textNewlineStyle(text) {
    // Count line breaks in decoded text, not raw bytes: in UTF-16 a CRLF is
    // 0D 00 0A 00, which byte-level newlineStyle() would call "mixed".
    const counts = { crlf: 0, lf: 0, cr: 0 };
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\r") {
            if (text[i + 1] === "\n") { counts.crlf++; i++; }
            else counts.cr++;
        } else if (text[i] === "\n") counts.lf++;
    }
    const present = ["crlf", "lf", "cr"].filter((s) => counts[s] > 0);
    if (present.length === 0) return "none";
    if (present.length > 1) return "mixed";
    return present[0];
}
