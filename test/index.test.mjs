// Exercises the index.js tool layer with a mock OpenCode plugin context.
// index.js imports @opencode/plugin, which is not installed in this checkout,
// so the source is loaded with that one import rewritten to ./stub.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "encoding-test-"));
const inTmp = (name) => path.join(tmp, name);

// 1. registration
const h = await setup(tmp);
ok("all four tools registered", ["detect", "read", "write", "fix_newlines"].every((n) => h.tools[n]));

// 2. detect asserts read with a canonical absolute path
const target = inTmp("plain.pas");
fs.writeFileSync(target, Buffer.from("unit Foo;\r\nend.\r\n", "ascii"));
const det = await h.tools.detect.execute({ path: target }, context);
ok("detect reports byte count", fields(det).bytes === String(Buffer.byteLength("unit Foo;\r\nend.\r\n")), JSON.stringify(fields(det)));
ok("detect asserts read", h.assertions.some((a) => a.action === "read" && a.resources[0] === target));
ok("detect uses canonical absolute path", fields(det).path === target);

// 3. relative paths resolve against the Location
const rel = await h.tools.detect.execute({ path: "plain.pas" }, context);
ok("relative path resolved to Location", fields(rel).path === target);
ok("relative path asserts the resolved path", h.assertions.some((a) => a.resources[0] === target));

// 4. read asserts read; write and fix_newlines assert edit
const rd = await h.tools.read.execute({ path: target, encoding: "windows-1251" }, context);
ok("read asserts read", h.assertions.filter((a) => a.action === "read").length >= 3);
ok("read returns text", rd.content.includes("unit Foo;"));

const wr = await h.tools.write.execute({ path: inTmp("out.pas"), encoding: "windows-1251", text: "unit Bar;\nend.\n" }, context);
ok("write asserts edit", h.assertions.some((a) => a.action === "edit" && a.resources[0] === inTmp("out.pas")));
ok("write succeeded", fields(wr).roundtrip === "ok", JSON.stringify(fields(wr)));

const fx = await h.tools.fix_newlines.execute({ path: target, to: "lf" }, context);
ok("fix_newlines asserts edit", h.assertions.some((a) => a.action === "edit" && a.resources[0] === target));
ok("fix_newlines changed the file", fields(fx).changed === "yes");

// 5. paths outside the Location also assert external_directory
const outside = path.join(os.tmpdir(), "encoding-outside-test.pas");
fs.writeFileSync(outside, Buffer.from("unit Out;\n", "ascii"));
await h.tools.detect.execute({ path: outside }, context);
ok("outside path asserts external_directory", h.assertions.some((a) => a.action === "external_directory" && a.resources[0] === outside));
fs.unlinkSync(outside);

// 6. fs failures are reported, not thrown
const missing = await h.tools.read.execute({ path: inTmp("nope.pas"), encoding: "windows-1251" }, context);
ok("missing file -> missing-file", fields(missing).error === "missing-file");
const asDir = await h.tools.detect.execute({ path: tmp }, context);
ok("directory -> missing-file", fields(asDir).error === "missing-file");
const badEnc = await h.tools.read.execute({ path: target, encoding: "koi8-fake" }, context);
ok("unknown encoding -> unknown-encoding", fields(badEnc).error === "unknown-encoding");

// 7. control characters in a path cannot inject a fake header line
const weird = inTmp("weird\nerror=injected.pas");
const weirdResult = await h.tools.detect.execute({ path: weird }, context);
ok("path newline cannot inject a fake header", fields(weirdResult).error === "missing-file" && !fields(weirdResult).injected, JSON.stringify(fields(weirdResult)));
ok("path newline is escaped in output", weirdResult.content.includes("\\u000a"));

console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
