// Behavioral matrix for the encoding plugin core (run: node test/core.test.mjs).
// Keep in sync with live tool probes; WHATWG windows-1251 differs from Microsoft
// cp1251 only in the fill-in of undefined bytes (0x81 -> U+0403), which round-trips.
import {
    classifyBytes, newlineStyle, newlineCounts, dominantNewline, fixNewlineBytes,
    resolveLabel, resolveEncoding, conflicts, decodeStrict, encodeText, normalizeNewlineText,
    formatReport, splitLines, safeValue, textNewlineStyle, replaceText,
    bomInfo, splitBOM, bomBytes, bomMatches, looksLikeBOMlessUTF16, looksLikeBinary,
} from "../core.js";

let fails = 0;
const ok = (name, cond, extra = "") => {
    console.log((cond ? "PASS" : "FAIL") + " " + name + (extra ? "  [" + extra + "]" : ""));
    if (!cond) fails++;
};

// fixtures: cp1251 bytes built through encodeText (round-trip validated below)
const RUS = "Первая строка — русская";
const toCp = (s) => encodeText(s, "windows-1251").bytes;

// 1. detect: cp1251 with mixed newlines
const mixed = toCp("unit A;\r\n// " + RUS + "\n// line3\r\nend.");
ok("classify cp1251 -> non-utf8", classifyBytes(mixed) === "non-utf8");
ok("newlines mixed -> mixed", newlineStyle(mixed) === "mixed", JSON.stringify(newlineCounts(mixed)));

// 2. fix to crlf, encoding intact
const fixed = fixNewlineBytes(mixed, "crlf");
const back = decodeStrict(fixed, "windows-1251");
ok("fix mixed->crlf keeps cp1251 text", back.text && back.text.includes(RUS));
ok("no lone LF after fix", newlineStyle(fixed) === "crlf");
ok("re-detect crlf", newlineStyle(fixed) === "crlf" && classifyBytes(fixed) === "non-utf8");

// 3. idempotency
ok("fix crlf->crlf is byte-identity", fixNewlineBytes(fixed, "crlf").equals(fixed));

// 4. crlf -> lf on cp1251
const lf = fixNewlineBytes(fixed, "lf");
ok("crlf->lf: no CR", !lf.includes(0x0d) && lf.includes(0x0a));
ok("crlf->lf still decodes", decodeStrict(lf, "windows-1251").text.includes("end."));

// 5. lone cr -> crlf
const crFile = toCp("old mac\rfile\r");
ok("lone CR classified cr", newlineStyle(crFile) === "cr");
const crFixed = fixNewlineBytes(crFile, "crlf");
ok("cr->crlf", newlineStyle(crFixed) === "crlf" && decodeStrict(crFixed, "windows-1251").text.includes("old mac"));

// 6. UTF-16 classification + NUL detection (guard inputs)
const u16 = Buffer.from("привет\r\nмир\r\n", "utf16le");
ok("BOM-less utf16le has NUL bytes", u16.includes(0));
const u16bom = Buffer.concat([Buffer.from([0xff, 0xfe]), u16]);
ok("utf16 BOM classified utf-16", classifyBytes(u16bom) === "utf-16");

// 7. utf-8-bom preserved by byte-level fix
const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("привет\nмир\n", "utf-8")]);
const bomFixed = fixNewlineBytes(bom, "crlf");
ok("BOM kept", bomFixed.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
ok("bom all CRLF", newlineCounts(bomFixed).crlf === 2 && newlineCounts(bomFixed).lf === 0);

// 8. dominant style
const dom1 = toCp("a\r\nb\r\nc\r\nd\n");
const dom2 = toCp("a\r\nb\nc\n");
ok("dominant crlf (3 vs 1)", dominantNewline(dom1) === "crlf");
ok("dominant lf (1 vs 2)", dominantNewline(dom2) === "lf");

// 9. full write-style round trip: normalize + encode + decode + verify
const text = "unit Foo;\r\n// Проверка соединения — русская строка\r\nend.\r\nconst S_Тест = 'да';\r\n";
const norm = normalizeNewlineText(text, "crlf");
const enc = encodeText(norm, "windows-1251");
ok("no encode error", !enc.error, enc.error || "");
ok("bytes not valid utf-8", classifyBytes(enc.bytes) === "non-utf8");
const rt = decodeStrict(enc.bytes, "windows-1251");
ok("round-trip equal", rt.text === norm);
ok("crlf count", newlineCounts(enc.bytes).crlf === 4 && newlineCounts(enc.bytes).lf === 0);

// 10. encode errors
const bad = encodeText("test \u{1F600}", "windows-1251");
ok("emoji -> unencodable", bad.error === "unencodable" && bad.position === "5", JSON.stringify(bad));
const koi = encodeText("тест", "koi8-r");
ok("koi8-r encodes", !koi.error && decodeStrict(koi.bytes, "koi8-r").text === "тест");
const multi = encodeText("テスト", "shift_jis");
ok("shift_jis write refused as not-supported", multi.error === "not-supported", multi.error || "");

// 11. WHATWG windows-1251 fills Microsoft-cp1251-undefined bytes with extra glyphs
// (0x81 -> Ѓ U+0403) - these round-trip byte-identically; ё uses 0xB8 like real cp1251.
const undef = Buffer.from([0x81]);
const undefDec = decodeStrict(undef, "windows-1251");
ok("0x81 round-trips byte-identically", undefDec.text === "\u0403" && encodeText("\u0403", "windows-1251").bytes[0] === 0x81);
ok("ё encodes as cp1251 0xB8", encodeText("\u0451", "windows-1251").bytes[0] === 0xb8);
// real decode-failure: invalid UTF-8 sequence under utf-8
ok("bad utf-8 -> decode-failed", decodeStrict(Buffer.from([0xff, 0xfe, 0x41]), "utf-8").error === "decode-failed");

// 12. unknown / empty encodings; label resolution
ok("empty encoding rejected", resolveLabel("") === null && resolveLabel("  ") === null);
ok("koi8-fake rejected", resolveLabel("koi8-fake") === null);
ok("cp1251 -> windows-1251", resolveLabel("cp1251") === "windows-1251");
ok("windows-1251 stable", resolveLabel("windows-1251") === "windows-1251");
ok("utf-16 alias", resolveLabel("utf-16") === "utf-16le");

// 13. conflict guard logic
ok("utf8 bytes + cp1251 named -> conflict", conflicts("utf-8", "windows-1251") === true);
ok("utf8 bytes + utf-8 named -> ok", conflicts("utf-8", "utf-8") === false);
ok("bom + utf-8 named -> ok", conflicts("utf-8-bom", "utf-8") === false);
ok("utf16 + cp1251 -> conflict", conflicts("utf-16", "windows-1251") === true);
ok("utf16 + utf-16le -> ok", conflicts("utf-16", "utf-16le") === false);
ok("non-utf8 + cp1251 -> no conflict", conflicts("non-utf8", "windows-1251") === false);

// 14. empty file
ok("empty file -> none/newlines", newlineStyle(Buffer.alloc(0)) === "none");
ok("fix on empty = identity", fixNewlineBytes(Buffer.alloc(0), "crlf").equals(Buffer.alloc(0)));

// 15. utf-16 write path
const u16enc = encodeText("привет\n", "utf-16le");
ok("utf-16le write + read back", decodeStrict(u16enc.bytes, "utf-16le").text === "привет\n" && !u16enc.bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])));
const u16be = encodeText("привет", "utf-16be");
ok("utf-16be round-trip", decodeStrict(u16be.bytes, "utf-16be").text === "привет");

// 16. strict decoding: real U+FFFD accepted, invalid bytes rejected
const realFFFD = Buffer.from("a\ufffdb", "utf-8");
ok("real U+FFFD in utf-8 is readable", decodeStrict(realFFFD, "utf-8").text === "a\ufffdb");
ok("undefined windows-1253 byte -> decode-failed", decodeStrict(Buffer.from([0xaa]), "windows-1253").error === "decode-failed");
ok("undefined iso-8859-7 byte -> decode-failed", decodeStrict(Buffer.from([0xae]), "iso-8859-7").error === "decode-failed");

// 17. single-byte code pages with undefined bytes are still writable
const greek = "Αθήνα";
const gr = encodeText(greek, "windows-1253");
ok("windows-1253 write no longer not-supported", !gr.error, gr.error || "");
ok("windows-1253 round-trip", !gr.error && decodeStrict(gr.bytes, "windows-1253").text === greek);
ok("unencodable in windows-1253 stays an error", encodeText("\u0416", "windows-1253").error === "unencodable");

// 18. precise legacy labels and no silent canonicalization
ok("latin1 -> true iso-8859-1", resolveEncoding("latin1").label === "iso-8859-1");
ok("iso-8859-1 -> iso-8859-1", resolveEncoding("iso-8859-1").label === "iso-8859-1");
ok("windows-1252 unchanged", resolveEncoding("windows-1252").label === "windows-1252");
ok("ascii -> us-ascii", resolveEncoding("ascii").label === "us-ascii");
ok("0x80 is U+0080 in latin1", decodeStrict(Buffer.from([0x80]), "iso-8859-1").text === "\u0080");
ok("0x80 is not EUR in latin1", decodeStrict(Buffer.from([0x80]), "windows-1252").text === "\u20ac");
ok("latin1 byte identity", [...encodeText("caf\u00e9", "iso-8859-1").bytes].join(",") === "99,97,102,233");
ok("us-ascii rejects high bytes", decodeStrict(Buffer.from([0x41, 0xe9]), "us-ascii").error === "decode-failed");
ok("us-ascii write rejects non-ascii", encodeText("caf\u00e9", "us-ascii").error === "unencodable");
ok("iso-8859-1 reports full code point for emoji", encodeText("a\u{1F600}", "iso-8859-1").character === "U+1F600");
ok("us-ascii reports full code point for emoji", encodeText("a\u{1F600}", "us-ascii").character === "U+1F600");
ok("utf-16 is refused as ambiguous", resolveEncoding("utf-16").error === "ambiguous-encoding");
ok("unicode is refused as ambiguous", resolveEncoding("unicode").error === "ambiguous-encoding");
ok("utf-16le stays explicit", resolveEncoding("utf-16le").label === "utf-16le");
ok("cp1251 note is surfaced", resolveEncoding("cp1251").note !== undefined);

// 19. safe report output and line splitting
ok("newline in a value cannot inject a header", formatReport({ path: "a\nb=evil" }) === "path=a\\u000ab=evil");
ok("undefined values are blank", formatReport({ a: undefined }) === "a=");
ok("safeValue escapes control chars", safeValue("x\u0000y") === "x\\u0000y");
ok("trailing newline adds no phantom line", splitLines("a\nb\nc\n").length === 3);
ok("empty text has no lines", splitLines("").length === 0);
ok("crlf is normalized", JSON.stringify(splitLines("a\r\nb\r\n")) === JSON.stringify(["a", "b"]));

// 20. BOM detection and endianness
ok("utf-8 BOM detected", bomInfo(Buffer.from([0xef, 0xbb, 0xbf, 0x41])).encoding === "utf-8");
ok("utf-16le BOM detected", bomInfo(Buffer.from([0xff, 0xfe, 0x41, 0x00])).encoding === "utf-16le");
ok("utf-16be BOM detected", bomInfo(Buffer.from([0xfe, 0xff, 0x00, 0x41])).encoding === "utf-16be");
ok("no BOM", bomInfo(Buffer.from([0x41, 0x42])) === null);
ok("splitBOM strips the BOM", splitBOM(Buffer.from([0xef, 0xbb, 0xbf, 0x41])).body.equals(Buffer.from([0x41])));
ok("splitBOM reports the encoding", splitBOM(Buffer.from([0xff, 0xfe, 0x41, 0x00])).encoding === "utf-16le");
ok("bomBytes utf-16be", [...bomBytes("utf-16be")].join(",") === "254,255");
ok("bomBytes unknown", bomBytes("windows-1251") === null);
ok("bomMatches utf-8/utf-8", bomMatches("utf-8", "utf-8") === true);
ok("bomMatches rejects LE label on BE BOM", bomMatches("utf-16be", "utf-16le") === false);
ok("bomMatches rejects a BOM on a code page", bomMatches("utf-8", "windows-1251") === false);

// 21. BOM-less UTF-16 and binary detection
ok("bom-less utf16le classified utf-16", classifyBytes(u16) === "utf-16");
ok("bom-less utf16le NUL pattern", looksLikeBOMlessUTF16(u16) === true);
ok("tricky utf16 (no NUL) is binary", looksLikeBinary(Buffer.from([0x0a, 0x01, 0x0a, 0x01])) === true);
ok("cp1251 text is not binary", looksLikeBinary(mixed) === false);
ok("utf-8 BOM + text is not binary", looksLikeBinary(bom) === false);
ok("plain ascii is not binary", looksLikeBinary(Buffer.from("unit Foo;\r\nend.")) === false);
ok("utf16 BOM still classified utf-16", classifyBytes(u16bom) === "utf-16");

// 22. newline style measured on decoded text (matters for UTF-16)
ok("textNewlineStyle crlf", textNewlineStyle("a\r\nb\r\n") === "crlf");
ok("textNewlineStyle lf", textNewlineStyle("a\nb\n") === "lf");
ok("textNewlineStyle cr", textNewlineStyle("a\rb\r") === "cr");
ok("textNewlineStyle mixed", textNewlineStyle("a\r\nb\nc") === "mixed");
ok("textNewlineStyle none", textNewlineStyle("abc") === "none");

// 23. literal text replacement
ok("replaceText single", replaceText("aXb", "X", "Y", false).text === "aYb");
ok("replaceText reports count", replaceText("aXb", "X", "Y", false).count === 1);
ok("replaceText no-match", replaceText("abc", "X", "Y", false).error === "no-match");
ok("replaceText multiple-matches", replaceText("aXbXc", "X", "Y", false).error === "multiple-matches");
const allRepl = replaceText("aXbXc", "X", "Y", true);
ok("replaceText replaceAll", allRepl.text === "aYbYc" && allRepl.count === 2);
ok("replaceText empty oldString", replaceText("abc", "", "Y", false).error === "invalid-edit");
ok("replaceText keeps $ literal", replaceText("aXb", "X", "$&", false).text === "a$&b");
ok("replaceText does not use regexp", replaceText("a.b", ".", "Y", false).text === "aYb");

console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
