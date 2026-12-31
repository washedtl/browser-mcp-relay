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
const { setTimeout: delay } = require("node:timers/promises");
const v8 = require("node:v8");
const vm = require("node:vm");
const fingerprintLog = require("../src/own-tools/fingerprint-log.js");
const scriptsSave = require("../src/own-tools/scripts-save.js");
const { scriptNobodyWants } = require("../src/broker/cdp-proxy.js");
const { withScripts, LIMITS } = require("../src/script-recorder.js");

/** A page with one session, which answers with what `answers` has for the method. */
function fakePage(answers = {}) {
  const session = new EventEmitter();
  session.sent = [];
  session.send = async (method, params) => {
    session.sent.push(method);
    return answers[method] ? answers[method](params, session) : {};
  };
  const manager = { _sessions: new Map([[session, { session, isMain: true }]]), addSession: async () => {}, _page: { mainFrame: () => ({ _id: "main" }) } };
  const page = Object.assign(new EventEmitter(), { url: () => "http://shop/", _connection: { toImpl: () => ({ delegate: { _networkManager: manager }, mainFrame: () => ({ _id: "main", _currentDocument: {} }) }) } });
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

test("of a page with too many scripts, the broker drops the messages about more of them; those for other sessions go on", async () => {
  const { page, session } = fakePage({});
  session._sessionId = "A1";
  const message = (sessionId, more) => JSON.stringify({ method: "Debugger.scriptParsed", params: { ...parsed("1", 'http://a/"1.js'), ...more }, sessionId });
  const dropped = [];
  await assert.rejects(withScripts(page, session, () => {
    for (let i = 0; i < LIMITS.MAX_LISTED + 2; i++) if (scriptNobodyWants(message("A1", { stackTrace: { callFrames: [{ url: '"sessionId":"B2"' }] } }))) dropped.push(i);
    assert.strictEqual(scriptNobodyWants(message("B2")), false);
    assert.strictEqual(scriptNobodyWants(JSON.stringify({ method: "Runtime.consoleAPICalled", params: { text: message("A1") }, sessionId: "A1" })), false);
    return new Promise(() => {});
  }), /too many scripts/);
  assert.deepStrictEqual(dropped, [LIMITS.MAX_LISTED, LIMITS.MAX_LISTED + 1]);
});

test("scripts_save: a script that is gone is left out; a page that gives no answer is an error", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-gone-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const two = (_, session) => { for (const id of ["1", "2"]) session.emit("Debugger.scriptParsed", parsed(id, `http://a/${id}.js`, id === "2" && { stackTrace: { callFrames: [{ scriptId: "1" }] } })); return {}; };
  const gone = fakePage({ "Debugger.enable": two, "Debugger.getScriptSource": ({ scriptId }) => { if (scriptId === "1") throw new Error("No script for id"); return { scriptSource: "" }; } });
  const r = await run(scriptsSave, { outputDir: path.join(tmp, "a") }, { page: gone.page });
  assert.deepStrictEqual([r.files, fs.readdirSync(r.folder)], [1, ["002-2.js", "index.json"]], "an empty script is a script");
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(r.folder, "index.json"), "utf8"))[0].madeBy, undefined, "no file by that name");
  const stuck = fakePage({ "Debugger.enable": () => new Promise(() => {}) });
  assert.match((await run(scriptsSave, { outputDir: path.join(tmp, "b") }, { page: stuck.page, waitMs: 50 })).error, /nothing saved: no answer within/);
});

test("scripts_save: a frame or worker that gives no answer is told of; the others are saved", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-part-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { page, session } = fakePage({ "Debugger.enable": (_, s) => { s.emit("Debugger.scriptParsed", parsed("1", "http://a/1.js")); return {}; }, "Debugger.getScriptSource": () => ({ scriptSource: "x" }) });
  const { session: stuck } = fakePage({ "Debugger.enable": () => new Promise(() => {}) });
  page._connection.toImpl().delegate._networkManager._sessions.set(stuck, { session: stuck, isMain: false });
  const r = await run(scriptsSave, { outputDir: path.join(tmp, "out") }, { page, waitMs: 1000 });
  assert.strictEqual(r.files, 1);
  assert.match(r.note, /1 of 2 frames and workers gave no answer/);
  assert.ok(session.sent.includes("Debugger.disable"));
});

test("scripts_save: when a file can't be written it writes no more, says why, and the index has what was saved", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-full-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const outputDir = path.join(tmp, "out");
  const { page } = fakePage({
    "Debugger.enable": (_, session) => { for (let i = 0; i < 400; i++) session.emit("Debugger.scriptParsed", parsed(String(i), `http://a/${i}.js`)); return {}; },
    "Debugger.getScriptSource": () => new Promise((r) => { setTimeout(r, 5, { scriptSource: "x" }); }),
  });
  const { writeFile } = fs.promises;
  t.mock.method(fs.promises, "writeFile", async (file, ...rest) => {
    if (file.endsWith("051-50.js")) throw new Error("ENOSPC: no space left on device");
    return writeFile(file, ...rest);
  });
  const r = await run(scriptsSave, { outputDir }, { page });
  assert.match(r.note, /1 of 1 frames and workers gave no answer, or not all: ENOSPC/);
  const files = () => fs.readdirSync(outputDir).filter((f) => f !== "index.json").sort();
  const saved = files();
  assert.ok(saved.length >= 20 && saved.length < 100, `${saved.length} files`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(outputDir, "index.json"), "utf8")).map((e) => e.file).sort(), saved);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepStrictEqual(files(), saved);
});

test("scripts_save: when the time is up it writes no more, and the index has what was saved", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-late-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { page } = fakePage({
    "Debugger.enable": (_, session) => { for (let i = 0; i < 2000; i++) session.emit("Debugger.scriptParsed", parsed(String(i), `http://a/${i}.js`)); return {}; },
    "Debugger.getScriptSource": () => new Promise((r) => { setTimeout(r, 50, { scriptSource: "x" }); }),
  });
  const outputDir = path.join(tmp, "late");
  const r = await run(scriptsSave, { outputDir }, { page, waitMs: 3000 });
  assert.match(r.note, /1 of 1 frames and workers gave no answer, or not all: \d+ scripts left/);
  await new Promise((r) => setTimeout(r, 200));
  const files = fs.readdirSync(outputDir).filter((f) => f !== "index.json");
  assert.ok(files.length > 0 && files.length < 2000);
  assert.strictEqual(r.files, files.length);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(outputDir, "index.json"), "utf8")).map((e) => e.file).sort(), files.sort());
});

test("scripts_save: a script that Brave says made itself, as of the relay's own in a worker, and 20,000 that each made the next", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-chain-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const madeBy = (id, by) => parsed(String(id), id === 1 ? "http://a/1.js" : "", { hash: "same", stackTrace: { callFrames: [{ scriptId: String(by) }] } });
  const { page } = fakePage({
    "Debugger.enable": (_, session) => { for (let id = 1; id <= 20_000; id++) session.emit("Debugger.scriptParsed", madeBy(id, id - 1)); session.emit("Debugger.scriptParsed", madeBy(20_001, 20_001)); return {}; },
    "Debugger.getScriptSource": () => ({ scriptSource: "1" }),
  });
  const began = Date.now();
  const r = await run(scriptsSave, { outputDir: path.join(tmp, "out") }, { page });
  assert.ok(Date.now() - began < 2000, `it took ${Date.now() - began} ms, in which no session gets an answer`);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(r.folder, "index.json"), "utf8")).map((e) => [e.file, e.madeBy, e.copies]), [["001-1.js", undefined, undefined], ["002-generated.js", "001-1.js", 20_000]]);
});

test("fingerprint_log: a page that gives no answer is an error at once, and nothing is recorded there", async () => {
  const { page } = fakePage({ "Debugger.enable": () => new Promise(() => {}) });
  const started = Date.now();
  assert.match((await run(fingerprintLog, { action: "start" }, { page, waitMs: 50 })).error, /not started: no answer within/);
  assert.ok(Date.now() - started < 2000);
  assert.strictEqual((await run(fingerprintLog, {}, { page })).recording, false);
});

test("fingerprint_log: a tab that crashed says so", async () => {
  const { page } = fakePage({ "Debugger.enable": () => { throw new Error(""); } }); // as Playwright does then
  assert.match((await run(fingerprintLog, { action: "start" }, { page })).error, /not started: the tab has crashed or closed.*open another page/);
});

/** A recorded page that opens: our script at its start runs and stops it. `notes` is what its notebook then has. */
async function openRecorded(notes, answers, functions = ["Navigator.webdriver"]) {
  let start;
  let source;
  let told = false;
  const all = {
    "Page.addScriptToEvaluateOnNewDocument": (script) => { ({ source } = script); start = source.match(/sourceURL=(.*)/)[1]; return { identifier: "1" }; },
    "Runtime.evaluate": ({ expression }) => {
      if (expression.includes(".watched()")) return { result: { value: [true, "http://shop/"] } };
      if (!expression.includes(".next()")) return { result: { objectId: "o", value: "{}" } };
      if (told) return new Promise(() => {});
      told = true;
      return { result: { value: JSON.stringify(notes) } };
    },
    "Runtime.getProperties": () => ({ result: [...functions, ""].map((name) => ({ name, value: { type: "function", objectId: name } })) }),
    ...answers,
  };
  const { page, session } = fakePage(all);
  await run(fingerprintLog, { action: "start" }, { page });
  const opens = (s) => s.emit("Debugger.scriptParsed", parsed("start", start));
  const stops = (s) => s.emit("Debugger.paused", { callFrames: [{ location: { scriptId: "start" } }] });
  opens(session);
  /** An iframe of another site opens in it, and stops. */
  const iframe = () => {
    const manager = page._connection.toImpl().delegate._networkManager;
    const { session: s } = fakePage(all);
    manager._page.delegate = { _sessions: new Map([["main", { _client: s }]]) };
    manager.addSession(s, undefined, false);
    opens(s);
    stops(s);
    return s;
  };
  return { page, session, source, stop: () => stops(session), iframe };
}

test("fingerprint_log: a Brave that lets no function be watched is told of, not an empty log", async () => {
  const { page, session, stop } = await openRecorded({}, { "Debugger.setBreakpointOnFunctionCall": () => { throw new Error("'Debugger.setBreakpointOnFunctionCall' wasn't found"); } });
  stop();
  await new Promise((r) => setTimeout(r, 20));
  assert.match((await run(fingerprintLog, {}, { page })).pages[0].notWatched, /wasn't found/);
  assert.ok(session.sent.includes("Debugger.resume"), "and the page goes on");
});

test("fingerprint_log: a page that is busy, or behind a dialog, is read as far as it is known", async () => {
  const { page, session } = await openRecorded({ "Navigator.webdriver\nh1": 1 });
  session.emit("Debugger.scriptParsed", parsed("1", "http://a/1.js"));
  await new Promise((r) => setTimeout(r, 20));
  session.send = () => new Promise(() => {});
  const started = Date.now();
  assert.deepStrictEqual((await run(fingerprintLog, {}, { page })).pages[0].scripts, [{ script: "http://a/1.js", checks: { "Navigator.webdriver": 1 } }]);
  assert.ok(Date.now() - started < 5000);
  assert.match((await run(fingerprintLog, {}, { page })).note, /1 of the page's documents and workers gave no answer.*dialog/);
});

test("fingerprint_log: a page whose breakpoints take long starts after three seconds, and the rest is said to be watched late", async () => {
  const functions = Array.from({ length: 50 }, (_, i) => `Screen.x${i}`);
  const slow = () => new Promise((r) => { setTimeout(r, 1600, { breakpointId: "b" }); });
  const { page, session, stop } = await openRecorded({}, { "Debugger.setBreakpointOnFunctionCall": slow }, functions);
  stop();
  for (let i = 0; i < 60 && !session.sent.includes("Debugger.resume"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(session.sent.includes("Debugger.resume"));
  const report = await run(fingerprintLog, {}, { page });
  assert.deepStrictEqual(report.pages[0].watchedLate, functions.slice(40));
  assert.match(report.note, /new tab/);
  await run(fingerprintLog, { action: "stop" }, { page });
});

test("fingerprint_log: memory is freed before a page or an iframe is watched, as Brave may still hold those before, which slows it down", async () => {
  const { session, stop, iframe } = await openRecorded({});
  stop();
  for (const s of [session, iframe()]) {
    await delay(20);
    const [freed, watched] = ["Runtime.queryObjects", "Debugger.setBreakpointOnFunctionCall"].map((m) => s.sent.indexOf(m));
    assert.ok(watched > 0 && freed > 0 && freed < watched, s.sent.join(" "));
  }
});

test("fingerprint_log: the name of the notebook can't be told from that of its script, which a page may get to see", async () => {
  const { source } = await openRecorded({});
  const [, notes] = source.match(/^const _(\w{32}) = /);
  const [, script] = source.match(/sourceURL=([\w-]{36})\/start\/\d+$/);
  assert.notStrictEqual(notes, script.replaceAll("-", ""));
});

test("fingerprint_log: checks by 20,000 different scripts are sorted out at once", async () => {
  const { page, session } = await openRecorded(Object.fromEntries(Array.from({ length: 19_000 }, (_, i) => [`Screen.width\nh${i}`, 1])));
  for (let i = 0; i < 19_000; i++) session.emit("Debugger.scriptParsed", parsed(String(i), ""));
  const began = Date.now();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(Date.now() - began < 1500, `${Date.now() - began} ms`);
  assert.strictEqual((await run(fingerprintLog, {}, { page })).pages[0].scripts[0].checks["Screen.width"], 19_000);
});

test("fingerprint_log: a page that stops while the recording ends goes on", async () => {
  const { page, session } = fakePage({ "Debugger.disable": (_, s) => { s.emit("Debugger.paused", { callFrames: [{ location: { scriptId: "1" } }] }); return {}; } });
  await run(fingerprintLog, { action: "start" }, { page });
  await run(fingerprintLog, { action: "stop" }, { page });
  assert.ok(session.sent.includes("Debugger.resume"));
  assert.strictEqual(session.listenerCount("Debugger.paused"), 0);
});

test("fingerprint_log: nothing is kept of a tab that is closed", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const closed = await (async () => {
    const { page } = fakePage();
    await run(fingerprintLog, { action: "start" }, { page });
    page.emit("close");
    return new WeakRef(page);
  })();
  for (let i = 0; i < 40 && closed.deref(); i++) {
    await delay(25);
    gc();
  }
  assert.strictEqual(closed.deref(), undefined);
});

/** The broker's registry, as far as the tool uses it: each tab it opens is a fake page. */
function fakeRegistry(answers) {
  const registry = {
    scope: "connection",
    opened: [],
    closed: [],
    async getCtx(connId, tabId) { const { page, session } = fakePage(answers); registry.opened.push({ connId, tabId, page, session }); return { page }; },
    async closeTab(connId, tabId) { registry.closed.push(`${connId}:${tabId}`); },
  };
  return registry;
}

test("fingerprint_log: with the broker, start records in a tab it opens for that, and once more in the same one when called there", async () => {
  const { page, session } = fakePage();
  const registry = fakeRegistry();
  const started = await run(fingerprintLog, { action: "start" }, { page, registry, connId: "c1" });
  assert.match(started.tabId, /^rec\d+$/);
  assert.match(started.note, new RegExp(`${started.tabId}.*not logged in`, "s"));
  assert.deepStrictEqual(session.sent, [], "the tab it was called in is left alone");
  assert.deepStrictEqual(registry.opened.map((o) => [o.connId, o.tabId]), [["c1", started.tabId]]);
  const [own] = registry.opened;
  assert.ok(own.session.sent.includes("Debugger.enable"));
  const again = await run(fingerprintLog, { action: "start", tabId: started.tabId }, { page: own.page, registry, connId: "c1" });
  assert.strictEqual(again.tabId, started.tabId);
  assert.strictEqual(registry.opened.length, 1);
  assert.match((await run(fingerprintLog, {}, { page, registry, connId: "c1" })).error, /nothing was recorded in this tab.*tabId/s);
  assert.notStrictEqual((await run(fingerprintLog, { action: "start" }, { page, registry, connId: "c1" })).tabId, started.tabId);
});

test("fingerprint_log: in legacy mode start records in the tab it is called in, and doesn't say that it isn't logged in", async () => {
  const { page, session } = fakePage();
  const started = await run(fingerprintLog, { action: "start", tabId: "t5" }, { page, registry: { scope: "context" }, connId: "legacy" });
  assert.ok(session.sent.includes("Debugger.enable"));
  assert.match(started.note, /^Recording starts with the next page/);
});

test("fingerprint_log: in legacy mode it says to open a page first, as that opens in another tab", async () => {
  const { page, session } = fakePage();
  page.url = () => "about:blank";
  const r = await run(fingerprintLog, { action: "start" }, { page, registry: { scope: "context" }, connId: "legacy" });
  assert.match(r.error, /open the page first/);
  assert.deepStrictEqual(session.sent, []);
});

test("fingerprint_log: a tab it opened and can't record in is closed again", async () => {
  const registry = fakeRegistry({ "Debugger.enable": () => new Promise(() => {}) });
  assert.match((await run(fingerprintLog, { action: "start" }, { page: fakePage().page, registry, connId: "c1", waitMs: 50 })).error, /not started: no answer within/);
  assert.deepStrictEqual(registry.closed, [`c1:${registry.opened[0].tabId}`]);
});

test("fingerprint_log: a report over 30,000 characters keeps the newest page and the scripts that check the most", async () => {
  const notes = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`Screen.width\nh${i}`, 1]));
  const { page, session } = await openRecorded({ ...notes, "Navigator.webdriver\nh400": 1 });
  for (let i = 0; i < 500; i++) session.emit("Debugger.scriptParsed", parsed(String(i), `http://a/${i}/${"x".repeat(1000)}.js`));
  await new Promise((r) => setTimeout(r, 20));
  const text = (await fingerprintLog.handler({}, { page })).content[0].text;
  assert.ok(text.length < 32_000, `${text.length} characters`);
  const [{ scripts, notShown }] = JSON.parse(text).pages;
  assert.ok(scripts[0].script.startsWith("http://a/400/"));
  assert.strictEqual(notShown, `${500 - scripts.length} of 500 scripts, as the report would get too long`);
});
