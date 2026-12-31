// script-tools.test.js — fingerprint_log and scripts_save where a real page is
// no help: hostile script names, a page that gives no answer, a report that is
// too long. The rest runs on a real Brave (script-recorder.test.js).

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fingerprintLog = require("../src/own-tools/fingerprint-log.js");
const scriptsSave = require("../src/own-tools/scripts-save.js");

/** A page with one session, which answers with what `answers` has for the method. */
function fakePage(answers = {}) {
  const session = new EventEmitter();
  session.sent = [];
  session.send = async (method, params) => {
    session.sent.push(method);
    return answers[method] ? answers[method](params, session) : {};
  };
  const manager = { _sessions: new Map([[session, { session, isMain: true }]]), addSession: async () => {}, _page: { mainFrame: () => ({ _id: "main" }) } };
  const page = { url: () => "http://shop/", _connection: { toImpl: () => ({ delegate: { _networkManager: manager }, mainFrame: () => ({ _id: "main", _currentDocument: {} }) }) } };
  return { page, session };
}

const parsed = (scriptId, url, more) => ({ scriptId, url, embedderName: url, startLine: 0, startColumn: 0, hash: `h${scriptId}`, executionContextAuxData: { type: "default", frameId: "main" }, ...more });
const run = async (tool, args, ctx) => {
  const r = await tool.handler(args, ctx);
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

test("scripts_save: whatever a script's URL has in it, its file is in the folder and has a plain name", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-names-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const urls = ["http://a/..%2f..%2fevil.js", "http://a/x\\..\\..\\evil.js", "http://a/CON", "http://a/a:b*c?.js", "http://a/", "http://a/index.json", `http://a/${"long".repeat(200)}.js`, "data:text/javascript,1/../2", "http://user:secret@a/app.js", "http://a/..", "http://a/é日.js"];
  const { page } = fakePage({
    "Debugger.enable": (_, session) => { urls.forEach((url, i) => session.emit("Debugger.scriptParsed", parsed(String(i), url))); return {}; },
    "Debugger.getScriptSource": ({ scriptId }) => ({ scriptSource: `// ${scriptId}` }),
  });
  const r = await run(scriptsSave, { outputDir: path.join(tmp, "out") }, { page });
  assert.strictEqual(r.files, urls.length);
  assert.deepStrictEqual(fs.readdirSync(tmp), ["out"]);
  const files = fs.readdirSync(r.folder);
  assert.strictEqual(files.length, urls.length + 1);
  for (const f of files) assert.match(f, /^(\d{3}-[\w.-]{1,70}\.js|index\.json)$/);
  const index = JSON.parse(fs.readFileSync(path.join(r.folder, "index.json"), "utf8"));
  assert.deepStrictEqual(index.map((e) => fs.readFileSync(path.join(r.folder, e.file), "utf8")), urls.map((_, i) => `// ${i}`));
  assert.ok(!JSON.stringify(index).includes("secret"));
});

test("scripts_save: a script that is gone is left out; a page that gives no answer is an error", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-gone-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const two = (_, session) => { for (const id of ["1", "2"]) session.emit("Debugger.scriptParsed", parsed(id, `http://a/${id}.js`)); return {}; };
  const gone = fakePage({ "Debugger.enable": two, "Debugger.getScriptSource": ({ scriptId }) => { if (scriptId === "1") throw new Error("No script for id"); return { scriptSource: "" }; } });
  const r = await run(scriptsSave, { outputDir: path.join(tmp, "a") }, { page: gone.page });
  assert.deepStrictEqual([r.files, fs.readdirSync(r.folder)], [1, ["002-2.js", "index.json"]], "an empty script is a script");
  const stuck = fakePage({ "Debugger.enable": () => new Promise(() => {}) });
  assert.match((await run(scriptsSave, { outputDir: path.join(tmp, "b") }, { page: stuck.page, waitMs: 50 })).error, /nothing saved: no answer within/);
});

test("fingerprint_log: a page that gives no answer is an error at once, and nothing is recorded there", async () => {
  const { page } = fakePage({ "Runtime.evaluate": () => new Promise(() => {}) });
  const started = Date.now();
  assert.match((await run(fingerprintLog, { action: "start" }, { page, waitMs: 50 })).error, /not started: no answer within/);
  assert.ok(Date.now() - started < 2000);
  assert.strictEqual((await run(fingerprintLog, {}, { page })).recording, false);
});

const WATCHABLE = {
  "Runtime.evaluate": () => ({ result: { objectId: "list" } }),
  "Runtime.getProperties": () => ({ result: ["Navigator.webdriver", "Screen.width"].map((name) => ({ name, value: { type: "function", objectId: name } })) }),
  "Debugger.setBreakpointOnFunctionCall": ({ objectId }) => ({ breakpointId: `b:${objectId}` }),
};

test("fingerprint_log: a Brave that lets no function be watched is an error, not an empty log", async () => {
  const { page } = fakePage({ ...WATCHABLE, "Debugger.setBreakpointOnFunctionCall": () => { throw new Error("'Debugger.setBreakpointOnFunctionCall' wasn't found"); } });
  assert.match((await run(fingerprintLog, { action: "start" }, { page })).error, /not started: .*wasn't found/);
});

test("fingerprint_log: a page that stops at a call while the recording ends goes on, and the call is not counted", async () => {
  const atEnd = (_, session) => { session.emit("Debugger.paused", { callFrames: [{ location: { scriptId: "1" } }], hitBreakpoints: ["b:Screen.width"] }); return {}; };
  const { page, session } = fakePage({ ...WATCHABLE, "Debugger.disable": atEnd });
  await run(fingerprintLog, { action: "start" }, { page });
  session.emit("Debugger.scriptParsed", parsed("1", "http://a/1.js"));
  assert.deepStrictEqual((await run(fingerprintLog, { action: "stop" }, { page })).pages[0].scripts, []);
  assert.ok(session.sent.includes("Debugger.resume"));
  assert.strictEqual(session.listenerCount("Debugger.paused"), 0);
});

test("fingerprint_log: a report over 30,000 characters keeps the newest page and the scripts that check the most", async () => {
  const { page, session } = fakePage(WATCHABLE);
  await run(fingerprintLog, { action: "start" }, { page });
  const reads = (scriptId, ...names) => session.emit("Debugger.paused", { callFrames: [{ location: { scriptId } }], hitBreakpoints: names.map((n) => `b:${n}`) });
  for (let i = 0; i < 500; i++) {
    session.emit("Debugger.scriptParsed", parsed(String(i), `http://a/${i}/${"x".repeat(1000)}.js`));
    reads(String(i), "Screen.width", ...(i === 400 ? ["Navigator.webdriver"] : []));
  }
  const text = (await fingerprintLog.handler({}, { page })).content[0].text;
  assert.ok(text.length < 32_000, `${text.length} characters`);
  const [{ scripts, notShown }] = JSON.parse(text).pages;
  assert.ok(scripts[0].script.startsWith("http://a/400/"));
  assert.strictEqual(notShown, `${500 - scripts.length} scripts with fewer checks`);
  assert.strictEqual(session.sent.filter((m) => m === "Debugger.resume").length, 500, "the page goes on after each");
});
