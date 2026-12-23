// Exercises the index.js tool layer with a mock OpenCode plugin context.
// The source is loaded with its @opencode/plugin import rewritten to ./stub.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "..");
const stubURL = pathToFileURL(path.join(dir, "stub.mjs")).href;
const coreURL = pathToFileURL(path.join(root, "core.js")).href;

const source = fs.readFileSync(path.join(root, "index.js"), "utf8")
    .replace('from "@opencode/plugin"', `from "${stubURL}"`)
    .replace('from "./core.js"', `from "${coreURL}"`);
const entry = path.join(os.tmpdir(), `encoding-index-${process.pid}.mjs`);
fs.writeFileSync(entry, source);
const { default: plugin } = await import(pathToFileURL(entry).href);
fs.unlinkSync(entry);

let fails = 0;
const ok = (name, cond, extra = "") => {
    console.log((cond ? "PASS" : "FAIL") + " " + name + (extra ? "  [" + extra + "]" : ""));
    if (!cond) fails++;
};

const TEXT_MARKER = "\n--- text (LF-normalized) ---\n";
function textOf(result) {
    const i = result.content.indexOf(TEXT_MARKER);
    return i < 0 ? null : result.content.slice(i + TEXT_MARKER.length);
}

function fields(result) {
    return Object.fromEntries(
        result.content.split("\n")
            .filter((line) => line.includes("=") && !line.startsWith("---"))
            .map((line) => {
                const i = line.indexOf("=");
                return [line.slice(0, i), line.slice(i + 1)];
            }),
    );
}

function harness(directory) {
    const tools = {};
    const assertions = [];
    const ctx = {
        location: { directory },
        permission: { assert: async (a) => { assertions.push(a); } },
        tool: {
            transform: async (cb) => {
                cb({
                    namespace: () => {},
                    add: (tool) => { tools[tool.name] = tool; },
                });
                return { dispose: async () => {} };
            },
        },
    };
    return { tools, assertions, ctx };
}

const context = { sessionID: "s1", agent: "build", messageID: "m1", id: "t1" };

async function setup(directory) {
    const h = harness(directory);
    await plugin.setup(h.ctx);
    return h;
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "encoding-test-")));
process.on("exit", () => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});
const inTmp = (name) => path.join(tmp, name);

// 1. registration
const h = await setup(tmp);
for (const [name, permission] of Object.entries({
    detect: "read",
    read: "read",
    write: "edit",
    edit: "edit",
    fix_newlines: "edit",
})) {
    assert.equal(h.tools[name].options.permission, permission, `${name} must declare ${permission} permission`);
}

// 2. Permission resources are relative, while reported paths remain absolute.
const target = inTmp("plain.pas");
fs.writeFileSync(target, Buffer.from("unit Foo;\r\nend.\r\n", "ascii"));
const det = await h.tools.detect.execute({ path: target }, context);
ok("detect reports byte count", fields(det).bytes === String(Buffer.byteLength("unit Foo;\r\nend.\r\n")), JSON.stringify(fields(det)));
ok("detect asserts read", h.assertions.at(-1).action === "read" && h.assertions.at(-1).resources[0] === "plain.pas");
ok("detect uses canonical absolute path", fields(det).path === target);

// 3. relative paths resolve against the Location
const rel = await h.tools.detect.execute({ path: "plain.pas" }, context);
ok("relative path resolved to Location", fields(rel).path === target);
ok("relative path asserts the resolved path", h.assertions.at(-1).resources[0] === "plain.pas");

// Resolve an ordinary in-project directory link before asserting permission.
const actualDir = fs.mkdtempSync(inTmp("actual-"));
const linkedDir = inTmp("linked");
fs.symlinkSync(actualDir, linkedDir, "junction");
const linkedFile = path.join(actualDir, "example.pas");
fs.writeFileSync(linkedFile, "unit Example;\n");
await h.tools.detect.execute({ path: path.join(linkedDir, "example.pas") }, context);
const linkedAssertion = h.assertions.at(-1);
ok("detect asserts read on the file behind a local link",
    linkedAssertion.action === "read" && linkedAssertion.resources[0] === `${path.basename(actualDir)}/example.pas`);

// 4. read asserts read; write and fix_newlines assert edit
const rd = await h.tools.read.execute({ path: target, encoding: "windows-1251" }, context);
ok("read asserts read", h.assertions.filter((a) => a.action === "read").length >= 3);
ok("read returns text", rd.content.includes("unit Foo;"));

const wr = await h.tools.write.execute({ path: inTmp("out.pas"), encoding: "windows-1251", text: "unit Bar;\nend.\n" }, context);
ok("write asserts edit", h.assertions.at(-1).action === "edit" && h.assertions.at(-1).resources[0] === "out.pas");
assert.deepEqual(h.assertions.at(-1).save, ["out.pas"]);
ok("write succeeded", fields(wr).roundtrip === "ok", JSON.stringify(fields(wr)));

if (process.platform !== "win32") {
    const script = inTmp("mode.sh");
    fs.writeFileSync(script, "echo before\n");
    fs.chmodSync(script, 0o750);
    const previousUmask = process.umask(0o077);
    try {
        const result = await h.tools.write.execute({ path: script, encoding: "us-ascii", text: "echo after\n" }, context);
        const mode = fs.statSync(script).mode & 0o777;
        ok("write preserves executable permissions despite a stricter umask",
            fields(result).roundtrip === "ok" && mode === 0o750 && fs.readFileSync(script, "ascii") === "echo after\n",
            `mode=${mode.toString(8)}`);
    } finally {
        process.umask(previousUmask);
    }

    const privateFile = inTmp("private.txt");
    fs.writeFileSync(privateFile, "before\n");
    fs.chmodSync(privateFile, 0o600);
    const result = await h.tools.edit.execute({
        path: privateFile, encoding: "us-ascii", oldString: "before", newString: "after",
    }, context);
    ok("edit preserves private permissions",
        fields(result).replacements === "1" && (fs.statSync(privateFile).mode & 0o777) === 0o600);
}

const newFile = path.join(actualDir, "nested", "new.pas");
const newWrite = await h.tools.write.execute({
    path: path.join(linkedDir, "nested", "new.pas"), encoding: "us-ascii", text: "unit New;\n",
}, context);
ok("write creates a new file under the resolved directory",
    fields(newWrite).roundtrip === "ok" && fs.readFileSync(newFile, "ascii") === "unit New;\n");
ok("write asserts edit on the resolved new path",
    h.assertions.at(-1).action === "edit" &&
    h.assertions.at(-1).resources[0] === `${path.basename(actualDir)}/nested/new.pas`);

// Compare the final bytes after BOM handling and newline conversion.
{
    const input = { path: inTmp("unchanged.txt"), encoding: "utf-8" };
    const empty = await h.tools.write.execute({ ...input, text: "" }, context);
    assert.equal(fields(empty).changed, "yes");
    assert.equal(fs.statSync(input.path).size, 0);
    const text = "one\ntwo\n";
    const initial = await h.tools.write.execute({ ...input, text, bom: "utf-8", newline: "crlf" }, context);
    assert.equal(fields(initial).changed, "yes");
    const spy = mock.method(fs, "writeFileSync");
    try {
        const same = await h.tools.write.execute({ ...input, text }, context);
        assert.equal(fields(same).changed, "no");
        const edit = await h.tools.edit.execute({
            ...input, oldString: "one\ntwo", newString: "one\r\ntwo",
        }, context);
        assert.equal(fields(edit).changed, "no");
        assert.equal(fields(edit).replacements, "0");
        assert.equal(spy.mock.callCount(), 0);
    } finally {
        spy.mock.restore();
    }
    const drop = await h.tools.write.execute({ ...input, text, bom: "none" }, context);
    assert.equal(fields(drop).changed, "yes");
    assert.equal(fs.readFileSync(input.path, "utf8"), "one\r\ntwo\r\n");
    const edit = await h.tools.edit.execute({ ...input, oldString: "one", newString: "first" }, context);
    assert.equal(fields(edit).changed, "yes");
    assert.equal(fields(edit).replacements, "1");
}

const stressFile = inTmp("stress.pas");
let stressOk = true;
for (let i = 0; i < 25; i++) {
    const r = await h.tools.write.execute({ path: stressFile, encoding: "us-ascii", text: `line ${i}\n` }, context);
    if (fields(r).error) { stressOk = false; break; }
}
ok("repeated writes leave the last contents", stressOk && fs.readFileSync(stressFile, "ascii") === "line 24\n");

const hardLink = inTmp("linked.pas");
fs.linkSync(stressFile, hardLink);
const direct = { path: stressFile, encoding: "us-ascii" };
const written = await h.tools.write.execute({ ...direct, text: "old\n", newline: "crlf" }, context);
ok("write updates hard links and truncates old content",
    fields(written).roundtrip === "ok" && fs.readFileSync(hardLink, "ascii") === "old\r\n");
const edited = await h.tools.edit.execute({ ...direct, oldString: "old", newString: "new" }, context);
ok("edit updates hard links",
    fields(edited).replacements === "1" && fs.readFileSync(hardLink, "ascii") === "new\r\n");
const normalized = await h.tools.fix_newlines.execute({ path: stressFile, to: "lf" }, context);
ok("fix_newlines updates hard links",
    fields(normalized).changed === "yes" && fs.readFileSync(hardLink, "ascii") === "new\n");

const failedWrite = mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
});
try {
    const result = await h.tools.write.execute({ ...direct, text: "replacement" }, context);
    ok("write reports the original I/O error", fields(result).error === "io-error" && fields(result).code === "ENOSPC");
} finally {
    failedWrite.mock.restore();
}

const fx = await h.tools.fix_newlines.execute({ path: target, to: "lf" }, context);
ok("fix_newlines asserts edit", h.assertions.at(-1).action === "edit" && h.assertions.at(-1).resources[0] === "plain.pas");
ok("fix_newlines changed the file", fields(fx).changed === "yes");

// 5. paths outside the Location also assert external_directory
const outside = `${tmp}-outside.pas`;
fs.writeFileSync(outside, Buffer.from("unit Out;\n", "ascii"));
await h.tools.detect.execute({ path: outside }, context);
const slash = (file) => file.split(path.sep).join("/");
const [directoryCheck, fileCheck] = h.assertions.slice(-2);
assert.equal(directoryCheck.action, "external_directory");
assert.deepEqual(directoryCheck.resources, [slash(path.join(path.dirname(outside), "*"))]);
assert.deepEqual(directoryCheck.save, directoryCheck.resources);
assert.equal(fileCheck.action, "read");
assert.deepEqual(fileCheck.resources, [slash(outside)]);
assert.deepEqual(fileCheck.save, [slash(outside)]);
fs.unlinkSync(outside);

// Stop at the permission boundary. This target does not exist and no I/O is authorized.
const separateProject = fs.mkdtempSync(inTmp("project-"));
fs.symlinkSync(actualDir, path.join(separateProject, "linked"), "junction");
const blocked = await setup(separateProject);
const denied = new Error("permission denied by test");
blocked.ctx.permission.assert = async (request) => {
    blocked.assertions.push(request);
    throw denied;
};
const blockedFile = path.join(actualDir, "blocked.pas");
await assert.rejects(blocked.tools.write.execute({
    path: path.join("linked", "blocked.pas"), encoding: "us-ascii", text: "unit Blocked;\n",
}, context), (error) => error === denied);
const [externalAssertion] = blocked.assertions;
ok("external_directory checks the resolved path before edit",
    blocked.assertions.length === 1 && externalAssertion.action === "external_directory"
    && externalAssertion.resources[0] === slash(path.join(actualDir, "*")) && !fs.existsSync(blockedFile));

// Simulate OpenCode remembering only the patterns offered for "Always allow".
const external = await setup(separateProject);
const prompts = [];
const saved = [];
const fileChecks = [];
external.ctx.permission.assert = async ({ action, resources, save }) => {
    const [resource] = resources;
    if (action !== "external_directory") {
        assert.deepEqual(save, [resource]);
        fileChecks.push([action, resource]);
        return;
    }
    if (saved.some((pattern) => resource.startsWith(pattern.slice(0, -1)))) return;
    prompts.push(resource);
    if (prompts.length === 2) saved.push(...save); // First reply is once, second is always.
};
const parentPattern = slash(path.join(actualDir, "*"));
await external.tools.detect.execute({ path: "linked/example.pas" }, context);
await external.tools.detect.execute({ path: "linked/example.pas" }, context);
assert.deepEqual(prompts, [parentPattern, parentPattern]);
assert.deepEqual(saved, [parentPattern]);
const secondFile = path.join(actualDir, "second.pas");
await external.tools.write.execute({ path: secondFile, encoding: "us-ascii", text: "second" }, context);
await external.tools.detect.execute({ path: newFile }, context);
assert.equal(prompts.length, 2);
assert.deepEqual(fileChecks.slice(-2), [["edit", slash(secondFile)], ["read", slash(newFile)]]);
const sibling = fs.mkdtempSync(inTmp("sibling-"));
fs.writeFileSync(path.join(sibling, "other.pas"), "other");
await external.tools.detect.execute({ path: path.join(sibling, "other.pas") }, context);
assert.deepEqual(prompts, [parentPattern, parentPattern, slash(path.join(sibling, "*"))]);

// A sibling inside the project is internal, even when reached through a link.
const nested = await setup(separateProject);
nested.ctx.location.project = { directory: tmp };
await nested.tools.detect.execute({ path: "linked/example.pas" }, context);
assert.equal(nested.assertions.length, 1);
assert.equal(nested.assertions[0].action, "read");
assert.deepEqual(nested.assertions[0].resources, [`../${path.basename(actualDir)}/example.pas`]);
for (const directory of [separateProject, path.parse(tmp).root]) {
    nested.ctx.location.project = { directory };
    await nested.tools.detect.execute({ path: "linked/example.pas" }, context);
    assert.equal(nested.assertions.at(-2).action, "external_directory");
    assert.deepEqual(nested.assertions.at(-1).resources, [slash(linkedFile)]);
}

// A missed deny would allow the request. A missed allow would require a prompt.
const policy = await setup(tmp);
for (const dir of ["secrets", "protected"]) {
    fs.mkdirSync(inTmp(dir));
    fs.writeFileSync(inTmp(`${dir}/file.txt`), "before\r\n");
}
fs.symlinkSync(inTmp("secrets"), inTmp("alias"), "junction");
policy.ctx.permission.assert = async ({ action, resources, save }) => {
    assert.deepEqual(save, resources);
    assert.equal(resources.length, 1);
    const [resource] = resources;
    if (action === "read" && resource.startsWith("secrets/")) throw denied;
    if (action === "edit" && resource.startsWith("protected/")) throw denied;
};
const protectedPath = inTmp("protected/file.txt");
const reads = mock.method(fs, "readFileSync");
const writes = mock.method(fs, "writeFileSync");
try {
    for (const [tool, input] of [
        ["detect", { path: "alias/file.txt" }],
        ["read", { path: "secrets/file.txt", encoding: "us-ascii" }],
        ["write", { path: "protected/new.txt", encoding: "us-ascii", text: "new" }],
        ["edit", { path: protectedPath, encoding: "us-ascii", oldString: "before", newString: "after" }],
        ["fix_newlines", { path: protectedPath, to: "lf" }],
    ]) {
        await assert.rejects(policy.tools[tool].execute(input, context), (error) => error === denied);
    }
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(writes.mock.callCount(), 0);
} finally {
    reads.mock.restore();
    writes.mock.restore();
}
assert.equal(fs.readFileSync(protectedPath, "ascii"), "before\r\n");
assert.equal(fs.existsSync(inTmp("protected/new.txt")), false);
policy.ctx.permission.assert = async ({ action, resources, save }) => {
    if (!resources[0].startsWith("src/")) throw new Error("unexpected permission prompt");
    assert.deepEqual(resources, ["src/allowed.txt"]);
    assert.deepEqual(save, ["src/allowed.txt"]);
    policy.assertions.push(action);
};
const allowed = { path: inTmp("src/allowed.txt"), encoding: "us-ascii" };
await policy.tools.write.execute({ ...allowed, text: "allowed" }, context);
assert.equal(textOf(await policy.tools.read.execute(allowed, context)), "allowed");
assert.deepEqual(policy.assertions, ["edit", "read"]);

// 6. fs failures are reported, not thrown
for (const code of ["EIO", "EACCES"]) {
    const original = fs.readFileSync(target);
    const stat = mock.method(fs, "statSync", () => { throw Object.assign(new Error(code), { code }); });
    const write = mock.method(fs, "writeFileSync");
    try {
        const result = await h.tools.write.execute({ path: target, encoding: "us-ascii", text: "replacement" }, context);
        assert.equal(fields(result).error, "io-error");
        assert.equal(fields(result).code, code);
        assert.equal(write.mock.callCount(), 0);
    } finally {
        stat.mock.restore();
        write.mock.restore();
    }
    assert.deepEqual(fs.readFileSync(target), original);
}
const missing = await h.tools.read.execute({ path: inTmp("nope.pas"), encoding: "windows-1251" }, context);
ok("missing file -> missing-file", fields(missing).error === "missing-file");
const asDir = await h.tools.detect.execute({ path: tmp }, context);
assert.deepEqual(h.assertions.at(-1).resources, ["."]);
ok("directory -> missing-file", fields(asDir).error === "missing-file");
// Simulate the file type without opening an actual special file.
mock.method(fs, "statSync", () => ({ isDirectory: () => false, isFile: () => false, size: 0 }));
const readMock = mock.method(fs, "readFileSync", () => Buffer.alloc(0));
try {
    const special = fields(await h.tools.detect.execute({ path: target }, context));
    ok("special file is rejected before reading",
        special.error === "not-regular-file" && special.path === target &&
        Boolean(special.hint) && readMock.mock.callCount() === 0,
        JSON.stringify(special));
} finally {
    mock.restoreAll();
}
const badEnc = await h.tools.read.execute({ path: target, encoding: "koi8-fake" }, context);
ok("unknown encoding -> unknown-encoding", fields(badEnc).error === "unknown-encoding");

// The final size includes the BOM and any expansion from line endings or edits.
{
    const limit = 16 * 1024 * 1024;
    const file = inTmp("expanded.txt");
    const base = { path: file, encoding: "utf-16le", bom: "utf-16le" };
    const text = "x".repeat(limit / 2);
    const large = fields(await h.tools.write.execute({ ...base, text }, context));
    assert.equal(large.error, "file-too-large");
    assert.equal(large.bytes, String(limit + 2));
    assert.equal(fs.existsSync(file), false);
    const exact = fields(await h.tools.write.execute({ ...base, text: text.slice(1) }, context));
    assert.equal(exact.bytes, String(limit));
    fs.writeFileSync(file, "X");
    const expanded = await h.tools.edit.execute({
        path: file, encoding: "utf-8", oldString: "X", newString: text + text + "x",
    }, context);
    assert.equal(fields(expanded).error, "file-too-large");
    assert.equal(fs.readFileSync(file, "ascii"), "X");
    const breaks = Buffer.alloc(limit / 2 + 1, 10);
    fs.writeFileSync(file, breaks);
    const fixed = await h.tools.fix_newlines.execute({ path: file, to: "crlf" }, context);
    assert.equal(fields(fixed).error, "file-too-large");
    assert.deepEqual(fs.readFileSync(file), breaks);
}

// 7. control characters in a path cannot inject a fake header line
const weird = inTmp("weird\nerror=injected.pas");
const weirdResult = await h.tools.detect.execute({ path: weird }, context);
ok("path newline cannot inject a fake header", fields(weirdResult).error === "missing-file" && !fields(weirdResult).injected, JSON.stringify(fields(weirdResult)));
ok("path newline is escaped in output", weirdResult.content.includes("\\u000a"));

// 8. BOM detection, endianness validation and preservation
const bomFile = inTmp("bom.pas");
const bomUtf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("unit Bom;\r\n", "utf-8")]);
fs.writeFileSync(bomFile, bomUtf8);
const detBom = await h.tools.detect.execute({ path: bomFile }, context);
ok("detect reports the BOM", fields(detBom).bom === "utf-8" && fields(detBom).encoding === "utf-8-bom");

const rdBom = await h.tools.read.execute({ path: bomFile, encoding: "utf-8" }, context);
ok("read reports bom=utf-8", fields(rdBom).bom === "utf-8");
ok("read strips the BOM from text", !textOf(rdBom).startsWith("\ufeff"), JSON.stringify(textOf(rdBom)));

const latin1File = inTmp("latin1-bom-prefix.txt");
const latin1Text = "\u00ef\u00bb\u00bfunit Bom;";
const latin1Write = await h.tools.write.execute({ path: latin1File, encoding: "iso-8859-1", text: latin1Text, force: true }, context);
const latin1Read = await h.tools.read.execute({ path: latin1File, encoding: "iso-8859-1", force: true }, context);
ok("forced Latin-1 read preserves bytes that look like a UTF-8 BOM",
    fields(latin1Write).roundtrip === "ok" && textOf(latin1Read) === latin1Text,
    JSON.stringify({ write: fields(latin1Write).roundtrip, text: textOf(latin1Read) }));
const latin1EditBlocked = await h.tools.edit.execute({
    path: latin1File, encoding: "iso-8859-1", oldString: "Bom", newString: "Edit",
}, context);
ok("unforced Latin-1 edit rejects mismatched BOM prefix",
    fields(latin1EditBlocked).error === "bom-conflict", JSON.stringify(fields(latin1EditBlocked)));
const latin1EditForced = await h.tools.edit.execute({
    path: latin1File, encoding: "iso-8859-1", oldString: "Bom", newString: "Edit", force: true,
}, context);
ok("forced Latin-1 edit preserves mismatched BOM bytes as data",
    fields(latin1EditForced).replacements === "1" &&
    fs.readFileSync(latin1File).equals(Buffer.from("\u00ef\u00bb\u00bfunit Edit;", "latin1")),
    JSON.stringify(fields(latin1EditForced)));

for (const encoding of ["utf-8", "utf-16le", "utf-16be"]) {
    const input = { path: inTmp(encoding + "-prefix.txt"), encoding, text: "\ufeffhi" };
    const refused = await h.tools.write.execute({ ...input, bom: "none", force: true }, context);
    assert.equal(fields(refused).error, "bom-conflict");
    assert.equal(fs.existsSync(input.path), false);
    const explicit = await h.tools.write.execute({ ...input, bom: encoding }, context);
    assert.equal(fields(explicit).bom, encoding);
    assert.equal(textOf(await h.tools.read.execute({ path: input.path, encoding }, context)), input.text);
}
const prefixInput = { path: inTmp("prefix.pas"), encoding: "windows-1251" };
const prefixText = "\u044f\u044e test"; // FF FE in CP1251
const prefixWrite = await h.tools.write.execute({ ...prefixInput, text: prefixText }, context);
assert.equal(fields(prefixWrite).error, "bom-conflict");
assert.equal(fs.existsSync(prefixInput.path), false);
fs.writeFileSync(prefixInput.path, "start");
const prefixEdit = await h.tools.edit.execute({ ...prefixInput, oldString: "start", newString: prefixText }, context);
assert.equal(fields(prefixEdit).error, "bom-conflict");
assert.equal(fs.readFileSync(prefixInput.path, "ascii"), "start");

const wrBom = await h.tools.write.execute({ path: bomFile, encoding: "utf-8", text: textOf(rdBom), newline: "crlf" }, context);
ok("write preserves the BOM by default", fields(wrBom).bom === "utf-8", JSON.stringify(fields(wrBom)));
ok("BOM bytes are still on disk", fs.readFileSync(bomFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

const wrNoBom = await h.tools.write.execute({ path: bomFile, encoding: "utf-8", text: "unit Bom;\n", bom: "none" }, context);
ok("bom=none drops the BOM", fields(wrNoBom).bom === "none" && !fs.readFileSync(bomFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

const beFile = inTmp("be.txt");
fs.writeFileSync(beFile, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from([0x00, 0x48, 0x00, 0x69])]));
const rdBad = await h.tools.read.execute({ path: beFile, encoding: "utf-16le" }, context);
ok("BE BOM + LE label -> bom-conflict", fields(rdBad).error === "bom-conflict", JSON.stringify(fields(rdBad)));
const rdGood = await h.tools.read.execute({ path: beFile, encoding: "utf-16be" }, context);
ok("BE BOM + BE label reads correctly", textOf(rdGood) === "Hi", JSON.stringify(fields(rdGood)));
const ambiguous = await h.tools.read.execute({ path: beFile, encoding: "utf-16" }, context);
ok("ambiguous utf-16 label is refused", fields(ambiguous).error === "ambiguous-encoding");

const wrBe = await h.tools.write.execute({ path: beFile, encoding: "utf-16be", text: "Hi", bom: "keep" }, context);
ok("write keeps the BE BOM", fields(wrBe).bom === "utf-16be" && fs.readFileSync(beFile).subarray(0, 2).equals(Buffer.from([0xfe, 0xff])));
const wrLe = await h.tools.write.execute({ path: beFile, encoding: "utf-16le", text: "Hi", bom: "keep" }, context);
ok("BOM mismatch on write -> bom-conflict", fields(wrLe).error === "bom-conflict", JSON.stringify(fields(wrLe)));

// 9. round-trip abort, mixed newlines, line windows
const mismatchPath = inTmp("mismatch.pas");
const mismatch = await h.tools.write.execute({ path: mismatchPath, encoding: "utf-8", text: "\ud800" }, context);
ok("round-trip mismatch is an error", fields(mismatch).error === "roundtrip-mismatch", JSON.stringify(fields(mismatch)));
ok("round-trip mismatch wrote nothing", !fs.existsSync(mismatchPath));


const mixedFile = inTmp("mixed.pas");
fs.writeFileSync(mixedFile, Buffer.from("a\r\nb\nc\r\n", "ascii"));
const mixedWr = await h.tools.write.execute({ path: mixedFile, encoding: "windows-1251", text: "a\nb\nc\n" }, context);
ok("mixed newlines are refused, not collapsed", fields(mixedWr).error === "mixed-newlines", JSON.stringify(fields(mixedWr)));
ok("mixed newline file is untouched", fs.readFileSync(mixedFile).equals(Buffer.from("a\r\nb\nc\r\n", "ascii")));

const linesFile = inTmp("lines.pas");
fs.writeFileSync(linesFile, Buffer.from("a\nb\nc\n", "ascii"));
const rdLines = await h.tools.read.execute({ path: linesFile, encoding: "us-ascii" }, context);
ok("no phantom trailing line", fields(rdLines).lines === "3", JSON.stringify(fields(rdLines)));
ok("read reports lf newlines", fields(rdLines).newlines === "lf");
ok("read preserves the trailing newline in text", textOf(rdLines) === "a\nb\nc\n", JSON.stringify(textOf(rdLines)));
const past = await h.tools.read.execute({ path: linesFile, encoding: "us-ascii", offset: 99 }, context);
ok("offset past end reports truncation", fields(past).truncated === "yes", JSON.stringify(fields(past)));
const capped = await h.tools.read.execute({ path: linesFile, encoding: "us-ascii", limit: 999999 }, context);
ok("limit is capped", fields(capped).truncated === "no");

const conversionFile = inTmp("convert.txt");
const conversion = { path: conversionFile, encoding: "utf-16le", bom: "utf-16le", text: "A\nB\n" };
const sourceCRLF = "A\r\nB\r\n";
for (const source of [Buffer.from(sourceCRLF), Buffer.from("\ufeff" + sourceCRLF, "utf16le").swap16()]) {
    fs.writeFileSync(conversionFile, source);
    const result = await h.tools.write.execute(conversion, context);
    assert.equal(fields(result).newlines, "crlf");
    assert.deepEqual(fs.readFileSync(conversionFile), Buffer.from("\ufeff" + sourceCRLF, "utf16le"));
}
const bareUTF16 = Buffer.from(sourceCRLF, "utf16le");
fs.writeFileSync(conversionFile, bareUTF16);
assert.equal(fields(await h.tools.write.execute(conversion, context)).error, "unknown-newlines");
assert.deepEqual(fs.readFileSync(conversionFile), bareUTF16);
assert.equal(fields(await h.tools.write.execute({ ...conversion, newline: "crlf" }, context)).newlines, "crlf");

const u16File = inTmp("u16.pas");
fs.writeFileSync(u16File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Hi\r\nThere\r\n", "utf16le")]));
const u16Wr = await h.tools.write.execute({ path: u16File, encoding: "utf-16le", text: "Hi\nThere\n", newline: "keep" }, context);
ok("utf-16 CRLF is not misread as mixed", fields(u16Wr).newlines === "crlf", JSON.stringify(fields(u16Wr)));
ok("utf-16 keeps its BOM after write", fs.readFileSync(u16File).subarray(0, 2).equals(Buffer.from([0xff, 0xfe])));
ok("utf-16 write produced CRLF code units", fs.readFileSync(u16File).includes(Buffer.from([0x0d, 0x00, 0x0a, 0x00])));

const detU16 = await h.tools.detect.execute({ path: u16File }, context);
ok("detect reports crlf for utf-16", fields(detU16).newlines === "crlf", JSON.stringify(fields(detU16)));

for (const bytes of [bareUTF16, Buffer.from(bareUTF16).swap16(), Buffer.from([0xff, 0xfe, 10])]) {
    fs.writeFileSync(conversionFile, bytes);
    const detected = fields(await h.tools.detect.execute({ path: conversionFile }, context));
    assert.equal(detected.encoding, "utf-16");
    assert.equal(detected.newlines, "unknown");
}

// 10. fix_newlines refuses UTF-16 and binary data, keeps BOMs and text
const u16NoBom = inTmp("u16-nobom.bin");
const u16Raw = Buffer.from("\u010a\u010a", "utf16le"); // 0A 01 0A 01, no NUL byte
fs.writeFileSync(u16NoBom, u16Raw);
const fxU16 = await h.tools.fix_newlines.execute({ path: u16NoBom, to: "crlf" }, context);
ok("bom-less utf16 without NUL refused", fields(fxU16).error === "unsafe-encoding", JSON.stringify(fields(fxU16)));
ok("refused utf16 file is unchanged", fs.readFileSync(u16NoBom).equals(u16Raw));

for (const [kind, bytes] of [
    ["ASCII or UTF-16", Buffer.from("A\nBC", "ascii")],
    ["UTF-16LE only", Buffer.from([0x0a, 0x41, 0xd8, 0x41])],
    ["UTF-16BE only", Buffer.from([0x41, 0x0a, 0x41, 0xd8])],
]) {
    const ambiguous = inTmp("ambiguous.txt");
    fs.writeFileSync(ambiguous, bytes);
    const fxAmbiguous = await h.tools.fix_newlines.execute({ path: ambiguous, to: "crlf" }, context);
    ok(`ambiguous ${kind} refused without writing`,
        fields(fxAmbiguous).error === "unsafe-encoding" && fs.readFileSync(ambiguous).equals(bytes),
        JSON.stringify(fields(fxAmbiguous)));
}

const u16BomFile = inTmp("u16-bom.bin");
const u16BomBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Hi\r\n", "utf16le")]);
fs.writeFileSync(u16BomFile, u16BomBytes);
const fxU16Bom = await h.tools.fix_newlines.execute({ path: u16BomFile, to: "lf" }, context);
ok("utf16 BOM refused", fields(fxU16Bom).error === "unsafe-encoding");
ok("utf16 BOM file unchanged", fs.readFileSync(u16BomFile).equals(u16BomBytes));

const nulFile = inTmp("nul.bin");
fs.writeFileSync(nulFile, Buffer.from([0x41, 0x00, 0x42, 0x0a]));
const fxNul = await h.tools.fix_newlines.execute({ path: nulFile, to: "crlf" }, context);
ok("NUL-containing file refused", fields(fxNul).error === "unsafe-encoding");

const utf8TextFile = inTmp("utf8text.pas");
fs.writeFileSync(utf8TextFile, Buffer.from("unit A;\r\n// \u041f\u0440\u0438\u0432\u0435\u0442\nend.", "utf-8"));
const fxUtf8 = await h.tools.fix_newlines.execute({ path: utf8TextFile, to: "crlf" }, context);
ok("non-ascii UTF-8 text still fixable", fields(fxUtf8).changed === "yes", JSON.stringify(fields(fxUtf8)));
ok("UTF-8 bytes survive the fix", fs.readFileSync(utf8TextFile).includes(Buffer.from("\u041f\u0440\u0438\u0432\u0435\u0442", "utf-8")));

const cpFixFile = inTmp("cp-fix.pas");
fs.writeFileSync(cpFixFile, Buffer.from([0x41, 0x0a, 0xd8, 0xd8]));
const fxCp = await h.tools.fix_newlines.execute({ path: cpFixFile, to: "crlf" }, context);
ok("even-length CP1251 still fixable when neither UTF-16 order is valid",
    fields(fxCp).changed === "yes" && fs.readFileSync(cpFixFile).equals(Buffer.from([0x41, 0x0d, 0x0a, 0xd8, 0xd8])),
    JSON.stringify(fields(fxCp)));

const bomFixFile = inTmp("bomfix.txt");
fs.writeFileSync(bomFixFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("\u043f\u0440\u0438\u0432\u0435\u0442\n\u043c\u0438\u0440\n", "utf-8")]));
const fxBom = await h.tools.fix_newlines.execute({ path: bomFixFile, to: "crlf" }, context);
ok("utf-8 BOM survives byte-level fix", fs.readFileSync(bomFixFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
ok("utf-8 BOM file converted to crlf", fields(fxBom).changed === "yes" && fields(fxBom).newlines_after === "crlf");
const fxBomAgain = await h.tools.fix_newlines.execute({ path: bomFixFile, to: "crlf" }, context);
ok("fix_newlines is idempotent", fields(fxBomAgain).changed === "no");

// A known encoding resolves only the ambiguity with BOM-less UTF-16.
const newlineTool = h.tools.fix_newlines;
assert.equal(newlineTool.input.properties.encoding.type, "string");
assert.deepEqual(newlineTool.input.required, ["path", "to"]);
const sampleFile = inTmp("newlines.txt");
const convert = async (options = {}) =>
    fields(await newlineTool.execute({ path: sampleFile, to: "crlf", ...options }, context));
const evenAscii = Buffer.from("abc\ndef\n");
fs.writeFileSync(sampleFile, evenAscii);
assert.equal((await convert()).error, "unsafe-encoding");
assert.equal((await convert({ to: "lf" })).changed, "no");
assert.deepEqual(fs.readFileSync(sampleFile), evenAscii);
fs.writeFileSync(sampleFile, "abc\ndefg\n");
assert.equal((await convert()).changed, "yes");
assert.equal(fs.readFileSync(sampleFile, "ascii"), "abc\r\ndefg\r\n");

for (const [encoding, original, expected] of [
    ["us-ascii", evenAscii, Buffer.from("abc\r\ndef\r\n")],
    ["ascii", Buffer.from("abc\ndefg\n"), Buffer.from("abc\r\ndefg\r\n")],
    ["cp1251", Buffer.from([0xcf, 0xf0, 0xe8, 10]), Buffer.from([0xcf, 0xf0, 0xe8, 13, 10])],
    ["latin1", Buffer.from([0x80, 13]), Buffer.from([0x80, 13, 10])],
    ["utf-8", Buffer.from("A\u0431\n"), Buffer.from("A\u0431\r\n")],
    ["utf-8", Buffer.from("\ufeffa\rb\nc\r\n"), Buffer.from("\ufeffa\r\nb\r\nc\r\n")],
]) {
    fs.writeFileSync(sampleFile, original);
    const result = await convert({ encoding });
    assert.equal(result.changed, "yes", JSON.stringify(result));
    assert.deepEqual(fs.readFileSync(sampleFile), expected);
    if (encoding === "cp1251") {
        assert.equal(result.encoding, "windows-1251");
        assert.equal(result.requested, encoding);
    }
    const spy = mock.method(fs, "writeFileSync");
    try {
        assert.equal((await convert({ encoding })).changed, "no");
        assert.equal(spy.mock.callCount(), 0);
    } finally {
        spy.mock.restore();
    }
}

for (const [encoding, original, error] of [
    ["", evenAscii, "unknown-encoding"],
    ["unknown-codepage", evenAscii, "unknown-encoding"],
    ["utf-16", evenAscii, "ambiguous-encoding"],
    ["utf-16le", evenAscii, "not-supported"],
    ["utf-16be", evenAscii, "not-supported"],
    ["shift_jis", evenAscii, "not-supported"],
    ["windows-1251", Buffer.from("\ufeffa\n"), "bom-conflict"],
    ["utf-8", Buffer.from([0xc3, 10]), "decode-failed"],
    ["us-ascii", Buffer.from([0x80, 13, 10]), "decode-failed"], // Already CRLF.
    ["latin1", Buffer.from([0xff, 0xfe, 65, 10]), "unsafe-encoding"],
    ["windows-1251", Buffer.from([0, 10]), "unsafe-encoding"],
    ["utf-8", Buffer.from([1, 10]), "unsafe-encoding"],
]) {
    fs.writeFileSync(sampleFile, original);
    assert.equal((await convert({ encoding })).error, error, encoding);
    assert.deepEqual(fs.readFileSync(sampleFile), original);
}

// 11. encoding_edit: byte-faithful targeted replacement
ok("edit tool registered", !!h.tools.edit);

const cpEditFile = inTmp("edit.pas");
const cpOriginal = Buffer.concat([
    Buffer.from("unit Foo;\r\n// "),
    Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), // "Привет" in cp1251
    Buffer.from("\r\nend.\r\n"),
]);
fs.writeFileSync(cpEditFile, cpOriginal);
const ed = await h.tools.edit.execute({
    path: cpEditFile, encoding: "windows-1251",
    oldString: "\u041f\u0440\u0438\u0432\u0435\u0442", newString: "\u041c\u0438\u0440",
}, context);
ok("edit replaced Cyrillic text", fields(ed).replacements === "1" && fields(ed).byte_fidelity === "ok", JSON.stringify(fields(ed)));
const edExpected = Buffer.concat([
    Buffer.from("unit Foo;\r\n// "),
    Buffer.from([0xcc, 0xe8, 0xf0]), // "Мир" in cp1251
    Buffer.from("\r\nend.\r\n"),
]);
ok("edit is byte-exact outside the replacement", fs.readFileSync(cpEditFile).equals(edExpected));
ok("edit asserts edit permission", h.assertions.at(-1).action === "edit" && h.assertions.at(-1).resources[0] === "edit.pas");

// Win32 may collapse trailing spaces, so use a leading space there.
const spacedName = process.platform === "win32" ? " note.txt" : "note.txt ";
fs.writeFileSync(inTmp("note.txt"), "before");
fs.writeFileSync(inTmp(spacedName), "before", { flag: "wx" });
await h.tools.edit.execute({
    path: spacedName, encoding: "us-ascii", oldString: "before", newString: "after",
}, context);
const spacedText = fs.readFileSync(inTmp(spacedName), "utf8");
const neighborText = fs.readFileSync(inTmp("note.txt"), "utf8");
ok("edit preserves significant spaces in the filename",
    spacedText === "after" && neighborText === "before", JSON.stringify({ spacedText, neighborText }));

const edNo = await h.tools.edit.execute({ path: cpEditFile, encoding: "windows-1251", oldString: "NOT THERE", newString: "X" }, context);
ok("no-match writes nothing", fields(edNo).error === "no-match" && fs.readFileSync(cpEditFile).equals(edExpected));
const edBad = await h.tools.edit.execute({ path: cpEditFile, encoding: "windows-1251", oldString: "\u041c\u0438\u0440", newString: "\u{1F600}" }, context);
ok("unencodable newString aborts", fields(edBad).error === "unencodable" && fs.readFileSync(cpEditFile).equals(edExpected), JSON.stringify(fields(edBad)));
const edMissing = await h.tools.edit.execute({ path: inTmp("nope2.pas"), encoding: "windows-1251", oldString: "a", newString: "b" }, context);
ok("edit on missing file -> missing-file", fields(edMissing).error === "missing-file");

const crlfFile = inTmp("crlf.pas");
fs.writeFileSync(crlfFile, Buffer.from("line1\r\nline2\r\n", "ascii"));
const edAuto = await h.tools.edit.execute({ path: crlfFile, encoding: "us-ascii", oldString: "line1\nline2", newString: "A\nB" }, context);
ok("auto newline converts LF to CRLF", fields(edAuto).replacements === "1" && fs.readFileSync(crlfFile).equals(Buffer.from("A\r\nB\r\n", "ascii")), JSON.stringify(fields(edAuto)));
const edExact = await h.tools.edit.execute({ path: crlfFile, encoding: "us-ascii", oldString: "A\nB", newString: "C\nD", newline: "exact" }, context);
ok("newline=exact requires exact match", fields(edExact).error === "no-match");

const multiFile = inTmp("multi.pas");
fs.writeFileSync(multiFile, Buffer.from("X and X\n", "ascii"));
const edMulti = await h.tools.edit.execute({ path: multiFile, encoding: "us-ascii", oldString: "X", newString: "Y" }, context);
ok("multiple-matches refused", fields(edMulti).error === "multiple-matches" && fs.readFileSync(multiFile).equals(Buffer.from("X and X\n", "ascii")));
const edAll = await h.tools.edit.execute({ path: multiFile, encoding: "us-ascii", oldString: "X", newString: "Y", replaceAll: true }, context);
ok("replaceAll works", fields(edAll).replacements === "2" && fs.readFileSync(multiFile).equals(Buffer.from("Y and Y\n", "ascii")));

const bomEditFile = inTmp("bomedit.pas");
fs.writeFileSync(bomEditFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello\n", "utf-8")]));
const edBom = await h.tools.edit.execute({ path: bomEditFile, encoding: "utf-8", oldString: "hello", newString: "world" }, context);
ok("edit preserves BOM", fields(edBom).bom === "utf-8" && fs.readFileSync(bomEditFile).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), JSON.stringify(fields(edBom)));

const mixedEditFile = inTmp("mixededit.pas");
fs.writeFileSync(mixedEditFile, Buffer.from("a\r\nb\nc\r\n", "ascii"));
const edMixed = await h.tools.edit.execute({ path: mixedEditFile, encoding: "us-ascii", oldString: "b\nc", newString: "B\nC" }, context);
ok("edit works on mixed-newline files", fields(edMixed).replacements === "1", JSON.stringify(fields(edMixed)));
ok("mixed newlines preserved elsewhere", fs.readFileSync(mixedEditFile).equals(Buffer.from("a\r\nB\nC\r\n", "ascii")));

const u16EditFile = inTmp("u16edit.txt");
fs.writeFileSync(u16EditFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Hi\r\n", "utf16le")]));
const edU16 = await h.tools.edit.execute({ path: u16EditFile, encoding: "utf-16le", oldString: "Hi", newString: "Yo" }, context);
ok("utf-16 edit works", fields(edU16).replacements === "1", JSON.stringify(fields(edU16)));
ok("utf-16 BOM and CRLF preserved", fs.readFileSync(u16EditFile).equals(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Yo\r\n", "utf16le")])));

const parallelFile = inTmp("parallel-edit.txt");
fs.writeFileSync(parallelFile, "\ufefffirst\r\nsecond\r\n");
const parallelEdits = await Promise.all([
    h.tools.edit.execute({ path: parallelFile, encoding: "utf-8", oldString: "first", newString: "FIRST" }, context),
    h.tools.edit.execute({ path: parallelFile, encoding: "utf-8", oldString: "second", newString: "SECOND" }, context),
]);
const parallelBytes = fs.readFileSync(parallelFile);
ok("parallel edits both succeed and preserve both changes on disk",
    parallelEdits.every((result) => fields(result).replacements === "1") &&
        parallelBytes.equals(Buffer.from("\ufeffFIRST\r\nSECOND\r\n")),
    JSON.stringify({ results: parallelEdits.map(fields), text: parallelBytes.toString("utf8") }));

const conflictFile = inTmp("conflict.pas");
fs.writeFileSync(conflictFile, Buffer.from("\u041f\u0440\u0438\u0432\u0435\u0442", "utf-8"));
const edConflict = await h.tools.edit.execute({ path: conflictFile, encoding: "windows-1251", oldString: "x", newString: "y" }, context);
ok("edit honors encoding-conflict", fields(edConflict).error === "encoding-conflict");

console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
