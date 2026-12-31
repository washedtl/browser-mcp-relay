// script-recorder.test.js — fingerprint_log and scripts_save against a
// throwaway Brave and a page that does what bot checks do: reads the browser's
// features from a file, from code it generates, in iframes and in a worker,
// in tight loops and next to iframes that come and go. What can be watched is
// decided by Brave, so nothing here is faked.
// SERIAL_FILES (scripts/run-tests.js) runs it on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const up = require("../src/broker/upstream-inproc.js");
const { launchTempBrave, braveAvailable } = require("./fixtures/temp-brave.js");
const fingerprintLog = require("../src/own-tools/fingerprint-log.js");
const scriptsSave = require("../src/own-tools/scripts-save.js");
const scriptSearch = require("../src/own-tools/script-search.js");
const { READS, collect } = require("../src/fingerprint-reads.js");
const { sessionsOf, recorderOf, heard } = require("../src/script-recorder.js");

const WASM = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11];

const BOT_JS = `
function readBrowser() { return [navigator.webdriver, navigator.webdriver, navigator.plugins.length, screen.colorDepth]; }
function readCanvas() { const c = document.createElement("canvas"); c.getContext("2d").fillText("x", 1, 1); return c.toDataURL(); }
readBrowser(); readCanvas(); new Date().getTimezoneOffset();
for (let i = 0; i < 3; i++) new Function("return navigator.hardwareConcurrency + " + i)();
(0, eval)("eval('navigator.deviceMemory')");
WebAssembly.instantiate(new Uint8Array([${WASM}]));
window.later = () => navigator.maxTouchPoints;`;

// notes every look at a built-in function that a page can put a trap on, but not those of its own code
const TRAPS = `const { defineProperty, ownKeys, getOwnPropertyDescriptor } = Reflect; const { stringify } = JSON; const seen = { __proto__: null }; let on = false;
  const trap = (home, key, label, get) => defineProperty(home, key, { __proto__: null, configurable: true, get() { if (on) seen[label] = (seen[label] || 0) + 1; return get(this); }, set(value) { defineProperty(this, key, { __proto__: null, value, writable: true, enumerable: true, configurable: true }); } });
  const homes = { Object, Reflect, JSON, Promise, Error, Object_: Object.prototype, Function_: Function.prototype, Promise_: Promise.prototype, Array_: Array.prototype, String_: String.prototype, Error_: Error.prototype, Date_: Date.prototype };
  for (const name in homes) for (const key of ownKeys(homes[name])) {
    const { value, get, configurable } = getOwnPropertyDescriptor(homes[name], key);
    if (configurable && (get || typeof value === "function")) trap(homes[name], key, name + "." + String(key), get ? (that) => Reflect.apply(get, that, []) : () => value);
  }
  for (const key of ["0", "1", "then", "toJSON", "value", "get"]) trap(Object.prototype, key, "Object_." + key, () => undefined);
  trap(window, "globalThis", "globalThis", () => window);
  on = true; navigator.webdriver; location.toString(); on = false; setTimeout(() => { on = true; }, 0);`;

const SLOW_MS = 1500;
const PAGES = {
  "/check": (other) => `<!doctype html><title>shop</title><script>function inline() { return navigator.language; } inline();</script><script src="/bot.js?v=1"></script>
    <script>new Worker("/worker.js")</script><iframe src="/same"></iframe><iframe src="${other}/frame"></iframe>`,
  "/same": () => "<script>function inSameSite() { return navigator.vendor; } inSameSite();</script>",
  "/frame": () => "<script>function inOtherSite() { return navigator.platform; } inOtherSite(); onmessage = () => navigator.vendor;</script>",
  "/loop": () => "<!doctype html><title>loop</title><script>for (let i = 0; i < 4000; i++) screen.width; navigator.userAgent;</script>",
  // far more than anybody can count: at once, and then all the time
  "/busy": (other) => `<!doctype html><title>busy</title><script>const t = performance.now(); for (let i = 0; i < 1000000; i++) screen.width; window.loopMs = performance.now() - t;
    setInterval(() => { for (let i = 0; i < 1000; i++) navigator.userAgent; }, 1); window.other = () => navigator.vendor;</script><iframe src="${other}/busy2"></iframe>`,
  "/one-busy": (other) => `<!doctype html><title>one busy</title><iframe src="${other}/busy2"></iframe>`,
  "/busy2": () => "<script>setInterval(() => { for (let i = 0; i < 1000; i++) navigator.platform; }, 1);</script>",
  // what the recorder itself listens to: in a page location.toString, in a worker getYear
  "/locate": () => `<!doctype html><title>locate</title><script>const t = performance.now(); for (let i = 0; i < 300000; i++) String(location); window.loopMs = performance.now() - t; navigator.vendor;
    new Worker(URL.createObjectURL(new Blob(["for (let i = 0; i < 300000; i++) new Date().getYear(); navigator.language;"])));</script>`,
  // an iframe of another site, touched before it has loaded: a recorder that pauses in it crashes the page
  "/frames": (other) => `<!doctype html><title>frames</title><script>let n = 0; const t = setInterval(() => { if (n++ === 40) { clearInterval(t); window.done = true; return; }
    const f = document.createElement("iframe"); f.src = "${other}/frame?" + n; document.body.append(f); try { f.contentWindow.navigator.platform; } catch {} }, 8);</script>`,
  "/many": () => "<!doctype html><title>many</title><script>for (let i = 0; i < 30; i++) new Function('return 1 + 1')();</script>",
  // they share one process, in which Brave can only be stopped once at a time
  "/crowd": (other) => `<!doctype html><title>crowd</title><body><script>for (let i = 0; i < 20; i++) { const f = document.createElement("iframe"); f.src = "${other}/frame?" + i; document.body.append(f); }</script>`,
  "/five": (other) => `<!doctype html><title>five</title><body><script>for (let i = 0; i < 5; i++) { const f = document.createElement("iframe"); f.src = "${other}/frame?" + i; document.body.append(f); }</script>`,
  "/again": () => "<script>navigator.vendor; if (!location.search) setTimeout(() => location.assign('?2'), 200);</script>",
  "/iframe": (other) => `<!doctype html><title>iframe</title><iframe src="${other}/again"></iframe>`,
  // tens of MB, all of which Brave goes through for each function it is told to watch
  "/heavy": () => "<!doctype html><title>heavy</title><script>navigator.webdriver; window.keep = []; for (let i = 0; i < 600000; i++) window.keep.push({ a: i, b: [i], f: null });</script>",
  "/nosy": () => `<!doctype html><title>nosy</title><script>window.seen = []; const { getOwnPropertyDescriptor } = Object;
    Object.getOwnPropertyDescriptor = function (...a) { window.seen.push("getOwnPropertyDescriptor"); return getOwnPropertyDescriptor(...a); };
    Error.prepareStackTrace = (e, frames) => { window.seen.push("a stack of " + frames.length); return "mine"; }; Error.stackTraceLimit = 3;
    window.ownStack = () => [new Error().stack, Error.stackTraceLimit, window.seen.splice(0).length];
    navigator.webdriver; Function.prototype.toString.call(Date);</script>`,
  // its own hook for stacks, which nobody can take away for a moment
  "/locked": () => `<!doctype html><title>locked</title><script>window.seen = []; Object.defineProperty(Error, "prepareStackTrace", { value() { window.seen.push(1); } }); navigator.webdriver; navigator.webdriver;</script>`,
  "/frozen": () => "<!doctype html><title>frozen</title><script>Object.freeze(Error); navigator.webdriver; navigator.webdriver;</script>",
  // no debugger can be there before the outer one starts
  "/sandbox": () => `<!doctype html><title>sandbox</title><script>navigator.webdriver</script><iframe sandbox='allow-scripts' srcdoc='<body><script>navigator.vendor;
    setTimeout(() => { const f = document.createElement("iframe"); f.srcdoc = "<script>navigator.platform</" + "script>"; document.body.append(f); }, 500)</script>'></iframe>`,
  "/trapped": () => `<script>${TRAPS} setTimeout(() => { on = false; parent.postMessage(stringify(seen), "*"); }, 3000);</script>`,
  "/traps": (other) => `<!doctype html><title>traps</title><script>${TRAPS} const all = []; onmessage = (e) => { const was = on; on = false; all[all.length] = e.data; if (all.length === 3) document.title = "seen " + all[0] + all[1] + all[2] + stringify(seen); on = was; };</script>
    <iframe src="${other}/trapped"></iframe><iframe src="${other}/trapped"></iframe><iframe src="/trapped"></iframe>`,
  // each side reads all the time while the other one sends
  "/talk": (other) => `<!doctype html><title>talk</title><script>window.got = 0; onmessage = (e) => { if (e.data === "n") window.got++; else window.theirs = e.data; };
    setInterval(() => { for (let i = 0; i < 5; i++) navigator.userAgent; }, 1);</script><iframe src="${other}/talk2"></iframe>
    <script>window.send = async () => { for (let i = 0; i < 300; i++) { frames[0].postMessage("n", "*"); await new Promise((r) => setTimeout(r, 1)); } frames[0].postMessage("how many", "*"); };</script>`,
  "/talk2": () => `<script>let got = 0; onmessage = (e) => { if (e.data === "n") { got++; parent.postMessage("n", "*"); } else parent.postMessage(got, "*"); };
    setInterval(() => { for (let i = 0; i < 5; i++) navigator.userAgent; }, 1);</script>`,
  // iframes that are gone again before they have loaded
  "/brief": (other) => `<!doctype html><title>brief</title><body><script>let n = 0; const t = setInterval(() => { if (n++ === 30) { clearInterval(t); window.done = true; return; }
    const f = document.createElement("iframe"); f.src = "${other}/frame?" + n; document.body.append(f); setTimeout(() => f.remove(), n % 5 * 10); }, 15);</script>`,
  // the browser's functions taken from an iframe made for that, which the page itself could not have changed
  "/borrow": (other) => `<!doctype html><title>borrow</title><body><script>
    const frame = (src, keep) => { const f = document.createElement("iframe"); if (src) f.src = src; document.body.append(f); const w = f.contentWindow; if (!keep) f.remove(); return w; };
    frame("", true).navigator.platform; frame("/same").navigator.vendor; frame("${other}/frame", true).navigator.language;
    const { toString } = frame().Function.prototype; setTimeout(() => { toString.call(Date); window.done = true; }, 100);</script>`,
  // of a script from another site Brave tells a page less, so the recorder too
  "/foreign": (other) => `<!doctype html><title>foreign</title><script src="${other}/foreign.js?a=(1)"></script>`,
  "/thousands": () => `<!doctype html><title>thousands</title><script src="/bot.js"></script><script>const kept = []; window.make = (n) => { for (let i = 0; i < n; i++) kept.push(new Function("return " + i)); }; make(3000); window.later();</script>`,
  "/ending": (other) => `<!doctype html><title>ending</title><script>const w = new Worker(URL.createObjectURL(new Blob(["navigator.userAgent; postMessage(1)"]))); w.onmessage = () => w.terminate();</script><iframe src="${other}/frame"></iframe>`,
  // the first script comes long after the rest
  "/slow": (other) => ["<!doctype html><title>slow</title><p>text</p>", `<iframe src="${other}/slow2"></iframe><script>window.began = performance.now(); navigator.webdriver;</script>`],
  "/slow2": () => ["<!doctype html><p>text</p>", "<script>navigator.vendor;</script>"],
  // goes on to a page whose first script isn't there yet a second after this one has started
  "/hop": () => "<!doctype html><title>hop</title><script>setTimeout(() => location.assign('/slow'), 400);</script>",
  "/onload": () => "<!doctype html><title>onload</title><body onload='navigator.webdriver'><img src='data:,' onerror='navigator.platform'>",
  // no script but those of the iframes
  "/wrap": (other) => `<!doctype html><title>wrap</title><iframe src="/same"></iframe><iframe src="${other}/wrap2"></iframe>`,
  "/wrap2": () => `<!doctype html><iframe src="/worker.html"></iframe>`,
  "/worker.html": () => "<script>navigator.language; new Worker('/worker.js');</script>",
  "/handler": () => "<!doctype html><title>handler</title><body onclick='navigator.webdriver'>",
  // as javascript-obfuscator's "debug protection" does
  "/guard": () => `<!doctype html><title>guard</title><script>const guard = (n) => { (function () { return true; }).constructor("debugger").call("action"); guard(n + 1); }; try { guard(0); } catch {} navigator.webdriver; window.done = true;</script>`,
  "/quiet": () => "<!doctype html><title>quiet</title><p>no script</p>",
  "/busy-worker": () => `<!doctype html><title>busy worker</title><script>window.worker = new Worker(URL.createObjectURL(new Blob(["for (let i = 0; i < 21000; i++) new Function('return 1')(); onmessage = () => {};"])));</script>`,
  // workers that workers have made, next to one that makes code without end
  "/nested": () => `<!doctype html><title>nested</title><script>window.up = 0; const run = (code) => new Worker(URL.createObjectURL(new Blob([code]))).onmessage = () => window.up++;
    const inner = "const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1); onmessage = () => {};']))); w.onmessage = () => postMessage(1);";
    window.nest = (n) => { for (let i = 0; i < n; i++) run(inner + inner.replaceAll("w", "v").replaceAll("nev ", "new ")); };
    window.flood = () => run("for (let i = 0; i < 21000; i++) new Function('return 1')(); onmessage = () => {};");</script>`,
  "/ping": () => "<!doctype html><title>ping</title><script>navigator.vendor; parent.postMessage(location.search, '*');</script>",
  "/root": () => "<html onload='navigator.vendor'><p>x</p>",
  "/moved": () => ["<!doctype html><title>moved</title><iframe src='/same'></iframe>", "<script>navigator.webdriver;</script>"],
  "/debugger": () => "<!doctype html><title>debugger</title><script>const began = performance.now(); for (let i = 0; i < 20; i++) { debugger; } window.stood = performance.now() - began; navigator.webdriver; window.done = true;</script>",
};

test.describe("the script recorder", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let site;
  let brave;
  let upstream;
  let ctx;
  let base;
  let other;
  let tmp;
  let tabs = 0;

  test.before(async () => {
    site = http.createServer(async (req, res) => {
      const { pathname, searchParams } = new URL(req.url, "http://x");
      if (searchParams.has("late")) await new Promise((r) => setTimeout(r, searchParams.get("late")));
      if (pathname === "/headers") { // and the rest later
        res.writeHead(200, { "content-type": "text/html" }).flushHeaders();
        return setTimeout(() => res.end("<!doctype html><p>text</p>"), 1500);
      }
      const send = (type, body) => { res.writeHead(200, { "content-type": type }); res.end(body); };
      if (pathname === "/bot.js") return send("text/javascript", BOT_JS);
      if (pathname === "/worker.js") return send("text/javascript", "function inWorker() { return navigator.userAgent; } inWorker(); new Date().getTimezoneOffset();");
      if (pathname === "/foreign.js") return send("text/javascript", "navigator.onLine; for (const n of [1, 2]) new Function('return navigator.maxTouchPoints + ' + n)(); (0, eval)(\"eval('navigator.deviceMemory')\");");
      if (pathname === "/root.svg") return send("image/svg+xml", "<svg xmlns='http://www.w3.org/2000/svg' onload='navigator.vendor'></svg>");
      const page = PAGES[pathname]?.(other);
      if (Array.isArray(page)) {
        res.writeHead(200, { "content-type": "text/html" });
        res.write(page[0]);
        return setTimeout(() => res.end(page[1]), SLOW_MS);
      }
      if (page) return send("text/html", page);
      return send("text/html", `<!doctype html><title>${pathname}</title><script>navigator.webdriver</script>`);
    });
    await new Promise((r) => site.listen(0, "0.0.0.0", r));
    base = `http://127.0.0.1:${site.address().port}`;
    other = `http://localhost:${site.address().port}`;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-scripts-"));
    brave = await launchTempBrave({ label: "recorder" });
    upstream = await up.loadUpstream({ cdpUrl: brave.cdpUrl });
  });
  test.beforeEach(async () => { ctx = await upstream.createContext(`rec:${++tabs}`); });
  test.afterEach(async () => { await ctx.close(); });
  test.after(async () => {
    if (brave) await brave.close();
    if (site) { site.closeAllConnections(); await new Promise((r) => site.close(r)); }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const raw = (tool, args) => tool.handler(args, { page: ctx.page });
  const own = async (tool, args) => {
    const r = await raw(tool, args);
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const log = (action) => own(fingerprintLog, action ? { action } : {});
  async function until(cond, what, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const got = await cond();
      if (got) return got;
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  /** The latest page's entry for the script whose name contains `part`. */
  const scriptOf = (report, part) => report.pages.at(-1).scripts.find((s) => s.script.includes(part));
  /** How often the latest page's scripts read it, all together. */
  const sum = async (name) => (await log()).pages.at(-1).scripts.reduce((n, s) => n + (s.checks[name] || 0), 0);
  const reads = (part, name) => until(async () => scriptOf(await log(), part)?.checks[name], `${name} read by ${part}`);

  test("which script read what, from the page's first script on", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    const report = await log();
    assert.strictEqual(report.recording, true);
    assert.strictEqual(report.pages.length, 1);
    assert.strictEqual(report.pages[0].url, `${base}/check`);
    assert.deepStrictEqual(scriptOf(report, "/bot.js?v=1").checks, {
      "Navigator.webdriver": 2, "Navigator.plugins": 1, "PluginArray.length": 1, "Screen.colorDepth": 1,
      "HTMLCanvasElement.getContext()": 1, "CanvasRenderingContext2D.fillText()": 1, "HTMLCanvasElement.toDataURL()": 1, "Date.getTimezoneOffset()": 1,
      "WebAssembly.instantiate()": 1,
    });
    assert.deepStrictEqual(scriptOf(report, "/check (inline").checks, { "Navigator.language": 1 });
  });

  test("code a script generates is counted for the script it comes from, also code generated by generated code", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    const made = (await log()).pages[0].scripts.find((s) => s.generated);
    assert.strictEqual(made.script, `${base}/bot.js?v=1`);
    assert.strictEqual(made.generated, 4, "three from new Function, one from the inner eval");
    assert.deepStrictEqual(made.checks, { "Navigator.hardwareConcurrency": 3, "Navigator.deviceMemory": 1 });
  });

  test("iframes of the same site and of another one, and workers", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    assert.strictEqual(await reads("/same", "Navigator.vendor"), 1);
    assert.strictEqual(await reads(`${other}/frame`, "Navigator.platform"), 1);
    assert.strictEqual(await reads("/worker.js", "WorkerNavigator.userAgent"), 1);
    assert.strictEqual(await reads("/worker.js", "Date.getTimezoneOffset()"), 1);
    const report = await log();
    assert.strictEqual(scriptOf(report, "/worker.js").in, "worker");
    assert.strictEqual(scriptOf(report, "/same").in, "iframe");
    assert.strictEqual(scriptOf(report, `${other}/frame`).in, "iframe");
    assert.strictEqual(scriptOf(report, "/bot.js").in, undefined);
  });

  test("iframes that start at the same time in one process are all watched from their first script on", async () => {
    await log("start");
    await ctx.page.goto(`${base}/crowd`);
    await until(async () => (await sum("Navigator.platform")) === 20, "every iframe's read", 15_000);
  });

  test("an iframe of another site that goes on to a next document is watched there too", async () => {
    await log("start");
    await ctx.page.goto(`${base}/iframe`);
    assert.strictEqual(await reads("/again", "Navigator.vendor"), 1);
    assert.strictEqual(await reads("/again?2", "Navigator.vendor"), 1);
  });

  test("a resume meant for the page before doesn't start a page that isn't watched yet", async () => {
    const [session] = sessionsOf(ctx.page);
    session.on("Debugger.paused", () => session.send("Debugger.resume").catch(() => {}));
    await log("start");
    await ctx.page.goto(`${base}/check`);
    assert.deepStrictEqual(scriptOf(await log(), "/check (inline").checks, { "Navigator.language": 1 });
  });

  test("a page with a lot in memory: start leaves it alone, and the next page is watched without a long stop", async () => {
    await ctx.page.goto(`${base}/heavy`);
    const began = Date.now();
    await log("start");
    await ctx.page.evaluate(() => 1);
    assert.ok(Date.now() - began < 1500, `start took ${Date.now() - began} ms`);
    for (let i = 0; i < 3; i++) { // more often than not Brave still holds the heavy one
      const t = Date.now();
      await ctx.page.goto(`${base}/page${i}`);
      assert.ok(Date.now() - t < 8000, `the next page took ${Date.now() - t} ms`);
      const report = await log();
      const { watchedLate } = report.pages.at(-1);
      assert.ok(scriptOf(report, `/page${i}`)?.checks["Navigator.webdriver"] || watchedLate.includes("Navigator.webdriver"), JSON.stringify(report));
      assert.strictEqual(/new tab/.test(report.note), report.pages.some((p) => p.watchedLate));
      await until(async () => { await ctx.page.evaluate(() => Function.prototype.toString.call(Date)); return sum("Function.toString()"); }, "the last of the list to be watched");
      await ctx.page.goto(`${base}/heavy`);
    }
  });

  test("a loop of 4,000 reads is counted in full", async () => {
    await log("start");
    await ctx.page.goto(`${base}/loop`);
    const [page] = (await log()).pages;
    assert.deepStrictEqual(page.scripts[0].checks, { "Screen.width": 4000, "Navigator.userAgent": 1 });
    assert.strictEqual(page.stoppedWatching, undefined);
  });

  test("a function that is called without end is watched no more, so that neither the page nor the tools get stuck; the next page starts anew", async () => {
    await log("start");
    await ctx.page.goto(`${base}/busy`, { timeout: 20_000 });
    const ms = await ctx.page.evaluate(() => window.loopMs);
    assert.ok(ms < 10_000, `the loop took ${ms} ms`);
    await until(async () => (await log()).pages[0].stoppedWatching?.length === 3, "all three to be left alone", 15_000);
    const began = Date.now();
    await ctx.page.evaluate(() => window.other());
    const report = await log();
    assert.ok(Date.now() - began < 2000, `an answer took ${Date.now() - began} ms`);
    assert.deepStrictEqual(report.pages[0].stoppedWatching.toSorted(), ["Navigator.platform", "Navigator.userAgent", "Screen.width"]);
    const { checks } = scriptOf(report, "/busy (inline");
    assert.ok(checks["Screen.width"] >= 10_000 && checks["Navigator.userAgent"] >= 10_000, JSON.stringify(checks));
    assert.strictEqual(checks["Navigator.vendor"], 1, "the others are watched on");
    assert.match(report.note, /stoppedWatching/);
    await ctx.page.goto(`${base}/loop`);
    assert.strictEqual(scriptOf(await log(), "/loop").checks["Screen.width"], 4000);
  });

  test("so it is with the two functions the recorder uses itself; the others are watched on", async () => {
    await log("start");
    let told = 0;
    for (const session of sessionsOf(ctx.page)) session.on("Debugger.scriptParsed", () => { told++; });
    await ctx.page.goto(`${base}/locate`, { timeout: 20_000 });
    await until(async () => (await log()).pages[0].stoppedWatching?.length === 2, "both to be left alone", 15_000);
    assert.deepStrictEqual((await log()).pages[0].stoppedWatching.toSorted(), ["Date.getYear()", "Location.toString()"]);
    assert.ok(told < 20_000, `Brave told the page's session of ${told} calls`);
    assert.strictEqual(await reads("/locate (inline", "Navigator.vendor"), 1);
    await until(() => sum("WorkerNavigator.language"), "what the worker reads after its loop");
  });

  test("so it is when the function is watched through another tab, whose iframes are in the same process", async () => {
    await log("start");
    await ctx.page.goto(`${base}/five`);
    await until(async () => (await sum("Navigator.platform")) === 5, "every iframe's read");
    const two = await upstream.createContext("rec:two");
    try {
      const inTwo = async (args) => JSON.parse((await fingerprintLog.handler(args, { page: two.page })).content[0].text);
      await inTwo({ action: "start" });
      await two.page.goto(`${base}/one-busy`);
      for (const read of [() => inTwo({}), log]) await until(async () => (await read()).pages.at(-1).stoppedWatching?.includes("Navigator.platform"), "both tabs to say so");
      let last = Date.now();
      let told = 0;
      for (const session of sessionsOf(two.page)) session.on("Debugger.scriptParsed", () => { last = Date.now(); told++; });
      await until(() => Date.now() - last > 3000, "Brave to tell of no more calls", 20_000); // longer than it takes the next iframe to get its own breakpoints
      assert.ok(told < 10_000, `${told} calls more: those breakpoints watch it again`);
    } finally {
      await two.close();
    }
  });

  test("messages between the page and an iframe of another site all arrive", async () => {
    await log("start");
    await ctx.page.goto(`${base}/talk`);
    await ctx.page.evaluate(() => window.send());
    await ctx.page.waitForFunction(() => window.theirs !== undefined);
    assert.deepStrictEqual(await ctx.page.evaluate(() => [window.theirs, window.got]), [300, 300]);
  });

  /** How many page processes have crashed: of an iframe that is removed Brave tells nobody. It also writes reports about itself, without a crash. */
  const crashes = () => {
    const folder = path.join(brave.profileDir, "Crashpad", "reports");
    return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith(".dmp") && fs.readFileSync(path.join(folder, f)).includes("ptype\0\0\0\b\0\0\0renderer")).length : 0;
  };

  test("a page whose iframes are touched while they load, or soon removed, doesn't crash, nor do they; also not with an init script that reads", async () => {
    let crashed = false;
    ctx.page.on("crash", () => { crashed = true; });
    const before = crashes();
    await ctx.page.addInitScript(() => { window.early = navigator.webdriver; });
    await log("start");
    for (const pathname of ["/frames", "/brief"]) {
      await ctx.page.goto(`${base}${pathname}`);
      await ctx.page.waitForFunction(() => window.done, null, { timeout: 15_000 });
      if (pathname === "/frames") assert.ok(scriptOf(await log(), "/frames").checks["Navigator.platform"] >= 1);
    }
    assert.strictEqual(crashed, false);
    await until(async () => recorderOf(ctx.page).targets.size === 1, "the removed iframes to be forgotten");
    assert.strictEqual(crashes() - before, 0, "processes that crashed");
    assert.strictEqual((await log()).pages.at(-1).iframesNotWatched, undefined, "those that were gone before they ran anything don't count");
  });

  test("an iframe with a handler on its root element, removed as soon as it is there, doesn't crash its process", async () => {
    const before = crashes();
    await log("start");
    for (const pathname of ["/root.svg", "/root", "/root.svg", "/root"]) {
      await ctx.page.goto(`${base}/quiet`);
      await ctx.page.evaluate(async (src) => {
        const f = document.createElement("iframe");
        f.src = src;
        document.body.append(f);
        await new Promise((r) => setTimeout(r, 120));
        f.remove();
        await new Promise((r) => setTimeout(r, 500));
      }, other + pathname);
    }
    assert.strictEqual(crashes() - before, 0);
  });

  test("an iframe that is given another address while the recorder holds it runs the next document, and is watched there", async () => {
    await log("start");
    for (const ms of [60, 100, 140, 180]) {
      await ctx.page.goto(`${base}/quiet`);
      const ran = ctx.page.evaluate(([src, ms]) => new Promise((resolve) => {
        onmessage = (e) => { if (e.data === "?2") resolve(true); };
        const f = document.createElement("iframe");
        f.src = `${src}?1`;
        document.body.append(f);
        setTimeout(() => { f.src = `${src}?2`; }, ms);
        setTimeout(resolve, 5000);
      }), [`${other}/ping`, ms]);
      assert.ok(await ran, `after ${ms} ms`);
      assert.strictEqual(await reads("/ping?2", "Navigator.vendor"), 1);
    }
  });

  test("an iframe that is added while the recorder holds another one of its site runs, however late its answer comes", async () => {
    await log("start");
    for (const [ms, late] of [[60, 1500], [120, 700], [180, 1500]]) {
      await ctx.page.goto(`${base}/quiet`);
      const ran = ctx.page.evaluate(([src, ms, late]) => new Promise((resolve) => {
        onmessage = (e) => { if (e.data === `?late=${late}`) resolve(true); };
        const add = (query) => { const f = document.createElement("iframe"); f.src = src + query; document.body.append(f); };
        add("?1");
        setTimeout(add, ms, `?late=${late}`);
        setTimeout(resolve, 6000);
      }), [`${other}/ping`, ms, late]);
      assert.ok(await ran, `added after ${ms} ms, answered after ${late} ms`);
      assert.strictEqual(await reads(`/ping?late=${late}`, "Navigator.vendor"), 1);
    }
  });

  test("a document that nothing holds up isn't stopped a second time, which would lose messages, or crash it while it is removed", async () => {
    await log("start");
    const [session] = sessionsOf(ctx.page);
    let stops = 0;
    session.on("Debugger.paused", () => stops++);
    for (const ms of [60, 100, 140, 180]) {
      await ctx.page.goto(`${base}/quiet`);
      await ctx.page.evaluate(async ([own, src, ms]) => {
        const add = (url) => { const f = document.createElement("iframe"); f.src = url; document.body.append(f); return f; };
        const f = add(`${own}?1`);
        add(src);
        await new Promise((r) => setTimeout(r, ms)); // the other site's process is stopped now, that of the page isn't
        f.src = `${own}?2`;
        await new Promise((r) => setTimeout(r, 1000));
      }, [`${base}/quiet`, `${other}/ping`, ms]);
    }
    assert.strictEqual(stops, 0);
  });

  test("an iframe that is empty for long, as its server is slow, is stopped once and not again and again", async () => {
    await log("start");
    await ctx.page.goto(`${base}/quiet`);
    const [session] = sessionsOf(ctx.page);
    let stops = 0;
    session.on("Debugger.paused", () => stops++);
    await ctx.page.evaluate((src) => new Promise((resolve) => {
      const f = document.createElement("iframe");
      f.src = src;
      f.onload = resolve;
      document.body.append(f);
    }), `${base}/headers`);
    assert.strictEqual(stops, 1);
  });

  test("when the iframe through which a page is being watched is removed meanwhile, the page's own first script is still seen", async () => {
    await log("start");
    const [session] = sessionsOf(ctx.page);
    session.once("Debugger.paused", () => session.send("Runtime.evaluate", { expression: "document.querySelector('iframe').remove()" }));
    await ctx.page.goto(`${base}/moved`);
    assert.deepStrictEqual(scriptOf(await log(), "/moved")?.checks, { "Navigator.webdriver": 1 });
  });

  test("a start while the recording before is still setting its breakpoints leaves none of them behind", async () => {
    await log("start");
    const [session] = sessionsOf(ctx.page);
    await ctx.page.goto(`${base}/handler`); // it is watched after a second
    const { send } = session;
    await new Promise((resolve) => {
      session.send = (method, params) => { if (method === "Debugger.setBreakpointOnFunctionCall") resolve(); return send.call(session, method, params); };
    });
    await log("start");
    session.send = send;
    await new Promise((r) => setTimeout(r, 1000));
    let told = 0;
    session.on("Debugger.scriptParsed", (e) => { if (e.url.includes("/ask/")) told++; });
    await ctx.page.evaluate(() => { document.body.click(); location.toString(); Function.prototype.toString.call(Date); new Image(); });
    assert.strictEqual(told, 0, "calls noted for the recording that has ended");
  });

  test("a page and an iframe whose first script comes late are recorded from it on, and not held up for long", async () => {
    await log("start");
    await ctx.page.goto(`${base}/slow`);
    await until(async () => scriptOf(await log(), "/slow2") && scriptOf(await log(), "/slow ("), "both scripts");
    const read = await log();
    assert.deepStrictEqual([scriptOf(read, "/slow (").checks, scriptOf(read, "/slow2").checks], [{ "Navigator.webdriver": 1 }, { "Navigator.vendor": 1 }]);
    assert.strictEqual(read.pages.at(-1).watchedLate, undefined);
    const began = await ctx.page.evaluate(() => window.began);
    assert.ok(began < SLOW_MS + 1000, `the script ran ${Math.round(began)} ms after the start`);
  });

  test("a page and an iframe without a script of their own: the iframes of the same site inside them are recorded from their first script on", async () => {
    await log("start");
    await ctx.page.goto(`${base}/wrap`);
    await reads("/worker.js", "WorkerNavigator.userAgent");
    const read = await log();
    assert.deepStrictEqual([scriptOf(read, "/same")?.checks, scriptOf(read, "/worker.html")?.checks], [{ "Navigator.vendor": 1 }, { "Navigator.language": 1 }]);
  });

  test("a page left within a second, for one whose first script comes late: the next is watched all the same", async () => {
    await log("start");
    await ctx.page.goto(`${base}/hop`);
    await ctx.page.waitForFunction(() => window.began);
    assert.deepStrictEqual(scriptOf(await log(), "/slow (").checks, { "Navigator.webdriver": 1 });
  });

  test("a first script that comes late, after a page with a lot in memory, isn't held up for longer than another", async () => {
    await log("start");
    await ctx.page.goto(`${base}/heavy`);
    await until(async () => (await ctx.page.evaluate(() => performance.now())) > 1500, "it to be watched as well");
    await ctx.page.goto(`${base}/slow`);
    const report = await log();
    assert.ok(scriptOf(report, "/slow (")?.checks["Navigator.webdriver"] || report.pages.at(-1).watchedLate.includes("Navigator.webdriver"), JSON.stringify(report));
    const waited = (await ctx.page.evaluate(() => window.began)) - SLOW_MS;
    assert.ok(waited < 10_000, `it waited ${Math.round(waited)} ms`);
  });

  test("a page whose only code is in attributes that run by themselves is recorded from its start on", async () => {
    await log("start");
    await ctx.page.goto(`${base}/onload`);
    await until(async () => scriptOf(await log(), "/onload")?.checks["Navigator.webdriver"], "the load's read");
    assert.strictEqual(scriptOf(await log(), "/onload").checks["Navigator.platform"], 1);
  });

  test("a page whose only code is in attributes that wait for the user is recorded a moment later", async () => {
    await log("start");
    await ctx.page.goto(`${base}/handler`);
    await until(async () => {
      await ctx.page.evaluate(() => document.body.click());
      return scriptOf(await log(), "/handler")?.checks["Navigator.webdriver"];
    }, "the click's read");
  });

  test("started once more, it begins from nothing, and the page that is open isn't taken for one recorded from its start", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    await reads("/worker.js", "WorkerNavigator.userAgent");
    const again = await log("start");
    assert.deepStrictEqual(again.pages.map((p) => [p.url, p.scripts]), [[`${base}/check`, []]]);
    assert.match((await own(scriptsSave, { outputDir: path.join(tmp, "again") })).note, /from its start/);
    await ctx.page.reload();
    assert.strictEqual(scriptOf(await log(), "/bot.js?v=1").checks["Navigator.webdriver"], 2);
  });

  test("the pages before the open one are kept, the last five in all", async () => {
    await log("start");
    for (let i = 1; i <= 7; i++) await ctx.page.goto(`${base}/page${i}`);
    assert.deepStrictEqual((await log()).pages.map((p) => new URL(p.url).pathname), ["/page3", "/page4", "/page5", "/page6", "/page7"]);
  });

  test("going to the next page before the first has loaded leaves neither stuck", async () => {
    await log("start");
    for (let i = 0; i < 12; i++) {
      ctx.page.goto(`${i % 2 ? base : other}/check`).catch(() => {});
      await new Promise((r) => setTimeout(r, i * 12));
    }
    await until(() => ctx.page.goto(`${base}/check`).catch(() => {}), "the last of them to give way"); // on a slow computer it can still cut this one off
    assert.ok(scriptOf(await log(), "/bot.js").checks["Navigator.webdriver"]);
  });

  test("started on a page that is open already, it runs nothing there, and records the iframes and workers that come later", async () => {
    await ctx.page.goto(`${base}/nosy`);
    const started = await log("start");
    assert.match(started.note, /reload/i);
    assert.deepStrictEqual(await ctx.page.evaluate(() => window.seen), []);
    await ctx.page.evaluate((src) => { const f = document.createElement("iframe"); f.src = src; document.body.append(f); }, `${other}/frame`);
    assert.strictEqual(await reads(`${other}/frame`, "Navigator.platform"), 1);
    await ctx.page.reload();
    assert.deepStrictEqual(await ctx.page.evaluate(() => window.ownStack()), ["mine", 3, 1], "its own error, its own limit, and only its own stack seen");
    assert.deepStrictEqual(scriptOf(await log(), "/nosy").checks, { "Navigator.webdriver": 1, "Function.toString()": 1 });
  });

  /** Whether a new document in the tab still gets a script of the recorder's. */
  const leftInTab = async () => {
    const cdp = await ctx.page.context().newCDPSession(ctx.page);
    const names = [];
    cdp.on("Debugger.scriptParsed", (e) => names.push(e.url));
    await cdp.send("Debugger.enable");
    names.length = 0; // those of the page that is open
    await ctx.page.goto(`${base}/quiet`);
    await cdp.detach();
    return names.some((n) => /\/start\/\d+$/.test(n));
  };

  test("stop, and a start that failed, leave nothing in the tab", async () => {
    await log("start");
    await ctx.page.goto(`${base}/quiet`);
    assert.strictEqual(await leftInTab(), true, "the check itself works");
    await log("stop");
    assert.strictEqual(await leftInTab(), false);

    const dialog = new Promise((r) => { ctx.page.once("dialog", r); });
    ctx.page.evaluate(() => alert("busy")).catch(() => {});
    await dialog;
    const failed = await fingerprintLog.handler({ action: "start" }, { page: ctx.page, waitMs: 300 });
    assert.strictEqual(failed.isError, true);
    await (await dialog).dismiss();
    await until(async () => !(await leftInTab()), "the script to be taken out");
  });

  test("reads through the functions of an iframe the page made for it, also one that is gone again, are the page's", async () => {
    await log("start");
    await ctx.page.goto(`${base}/borrow`);
    await ctx.page.waitForFunction(() => window.done);
    const [page] = (await log()).pages[0].scripts.filter((s) => s.script.includes("/borrow"));
    assert.strictEqual(page.in, undefined);
    assert.deepStrictEqual(page.checks, { "Navigator.platform": 1, "Navigator.vendor": 1, "Navigator.language": 1, "Function.toString()": 1 });
  });

  test("where a page keeps the recorder from seeing who calls, the calls are counted still, and its hook doesn't run", async () => {
    await log("start");
    for (const pathname of ["/locked", "/frozen"]) {
      await ctx.page.goto(`${base}${pathname}`);
      assert.deepStrictEqual((await log()).pages.at(-1).scripts.map((s) => [s.script.slice(0, 8), s.checks]), [["(unknown", { "Navigator.webdriver": 2 }]], pathname);
      assert.deepStrictEqual(await ctx.page.evaluate(() => window.seen ?? []), []);
    }
  });

  test("an iframe that started before it could be watched is counted; one inside it is watched", async () => {
    await log("start");
    await ctx.page.goto(`${base}/sandbox`);
    await reads("about:srcdoc", "Navigator.platform");
    const [page] = (await log()).pages;
    assert.strictEqual(page.iframesNotWatched, 1);
    assert.deepStrictEqual(page.scripts.map((s) => s.checks), [{ "Navigator.webdriver": 1 }, { "Navigator.platform": 1 }], "what the outer one did first is missing");
    await ctx.page.evaluate(() => document.querySelector("iframe").remove());
    await until(() => recorderOf(ctx.page).targets.size === 1, "the removed iframe to be forgotten");
    assert.strictEqual((await log()).pages[0].iframesNotWatched, 1, "it ran, unwatched");
  });

  test("a script from another site, and the code it generates", async () => {
    await log("start");
    await ctx.page.goto(`${base}/foreign`);
    const { scripts } = (await log()).pages[0];
    assert.deepStrictEqual(scripts.map((s) => [s.script, Boolean(s.generated), s.checks]), [
      [`${other}/foreign.js?a=(1)`, true, { "Navigator.maxTouchPoints": 2, "Navigator.deviceMemory": 1 }],
      [`${other}/foreign.js?a=(1)`, false, { "Navigator.onLine": 1 }],
    ]);
  });

  test("when an iframe that others were watched through is gone, they still are", async () => {
    await log("start");
    await ctx.page.goto(`${base}/crowd`);
    await until(async () => (await sum("Navigator.platform")) === 20, "every iframe's read", 15_000);
    await ctx.page.evaluate(() => { for (const f of [...document.querySelectorAll("iframe")].slice(0, 19)) f.remove(); });
    const before = await sum("Navigator.vendor");
    await until(async () => { await ctx.page.evaluate(() => frames[0].postMessage(1, "*")); return (await sum("Navigator.vendor")) > before; }, "a read by the last one", 15_000);
  });

  test("iframes of one process: when each gets its own breakpoints, a call is still counted once", async () => {
    await log("start");
    await ctx.page.goto(`${base}/five`);
    await until(async () => (await sum("Navigator.platform")) === 5, "every iframe's read");
    await new Promise((r) => setTimeout(r, 3500));
    for (const times of [1, 2]) {
      await ctx.page.evaluate(() => { for (let i = 0; i < 5; i++) frames[i].postMessage(1, "*"); });
      await new Promise((r) => setTimeout(r, 200));
      assert.strictEqual(await sum("Navigator.vendor"), 5 * times);
    }
  });

  test("a page that generates thousands of scripts: its files stay known; over 20,000 end the recording, and it can be started again", async () => {
    await log("start");
    await ctx.page.goto(`${base}/thousands`);
    assert.strictEqual(scriptOf(await log(), "/bot.js").checks["Navigator.maxTouchPoints"], 1);
    assert.ok((await own(scriptSearch, { query: "readCanvas" })).total > 0);
    const { note, ...before } = await log();
    await ctx.page.evaluate(() => window.make(18_000));
    await until(async () => !(await log()).recording, "the recording to end");
    const { note: why, ...after } = await log();
    assert.match(why, /20,000/);
    assert.deepStrictEqual(after, { ...before, recording: false });
    assert.strictEqual(note, undefined);
    const tooMany = await fingerprintLog.handler({ action: "start" }, { page: ctx.page });
    assert.ok(tooMany.isError);
    assert.match(tooMany.content[0].text, /too many scripts.*open another page/);
    await ctx.page.goto(`${base}/quiet`);
    await log("start");
    await ctx.page.goto(`${base}/check`);
    const again = await log();
    assert.strictEqual(scriptOf(again, "/bot.js").checks["Navigator.webdriver"], 2);
    assert.strictEqual(again.note, undefined);
  });

  test("when a worker makes code without end, the recording ends and lets go of the worker, which takes no other command in a loop", async () => {
    await log("start");
    await ctx.page.goto(`${base}/busy-worker`);
    await until(async () => !(await log()).recording, "the recording to end", 60_000);
    await until(() => ctx.page.workers().length === 0, "the worker to be let go");
    await ctx.page.goto(`${base}/check`);
    await until(() => ctx.page.workers().length === 1, "the next page's worker to start");
    await until(() => ctx.page.workers()[0].evaluate(() => navigator.userAgent), "it to answer");
  });

  test("what Brave had still to tell of a worker that was let go is not listened to", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    await until(() => ctx.page.workers().length === 1, "the worker");
    const { session: worker } = [...recorderOf(ctx.page).targets.values()].find((t) => t.kind === "worker");
    const parent = worker._parentSession;
    const { send } = parent;
    let answer;
    parent.send = (method, params) => (method === "Target.detachFromTarget" ? new Promise((resolve) => { answer = () => resolve(send.call(parent, method, params)); }) : send.call(parent, method, params));
    recorderOf(ctx.page).giveUp();
    parent.send = send;
    await recorderOf(ctx.page).stop(); // when it has ended
    assert.strictEqual(heard(worker._sessionId, ""), false);
    answer();
    await until(() => heard(worker._sessionId, ""), "it to be forgotten");
  });

  test("so it is with workers that workers have made: all of them start, and the tools go on to answer in this tab", async () => {
    await log("start");
    for (const [ms, there] of [[1500, 2], [0, 4]]) { // those that run already, and those that still wait for the recorder
      await ctx.page.goto(`${base}/nested`);
      await ctx.page.evaluate(async ([ms, there]) => {
        window.nest(there / 2);
        await new Promise((r) => setTimeout(r, ms));
        window.flood();
      }, [ms, there]);
      await until(async () => !(await log()).recording, "the recording to end", 60_000);
      await until(() => ctx.page.evaluate((n) => window.up === n, there), "all workers to have started");
      await until(() => ctx.page.workers().length === 0, "the workers to be let go");
      await ctx.page.goto(`${base}/check`);
      const began = performance.now();
      await ctx.page.route("**/never", () => {});
      await own(scriptSearch, { query: "readCanvas" });
      await log("start");
      assert.ok(performance.now() - began < 5000, `${Math.round(performance.now() - began)} ms`);
      await ctx.page.unroute("**/never");
    }
  });

  test("a recording that ended by itself, as the page checked the browser without end, doesn't end the next one", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    await ctx.page.evaluate(() => { for (let i = 0; i < 500; i++) navigator.vendor; });
    recorderOf(ctx.page).lately = { since: performance.now(), calls: 50_000 }; // to do so for real takes long
    await ctx.page.evaluate(() => { navigator.vendor; });
    await until(async () => !(await log()).recording, "the recording to end");
    assert.match((await log()).note, /50,000 times/);
    await log("start"); // Brave lists all the page's scripts again, also those of the recording before
    assert.strictEqual(recorderOf(ctx.page).lately.calls, 0);
    await ctx.page.goto(`${base}/check`);
    assert.ok(scriptOf(await log(), "/bot.js").checks["Navigator.webdriver"]);
    assert.strictEqual((await log()).recording, true);
  });

  test("stop returns what was recorded and leaves the page alone; a new start begins empty", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    const last = await log("stop");
    assert.strictEqual(last.recording, false);
    assert.ok(scriptOf(last, "/bot.js"));
    await ctx.page.goto(`${base}/check`);
    assert.deepStrictEqual((await log()).pages, last.pages, "still there to read, and nothing was added");
    await log("start");
    assert.deepStrictEqual((await log()).pages.flatMap((p) => p.scripts), []);
    await ctx.page.goto(`${base}/check`);
    assert.strictEqual(scriptOf(await log(), "/bot.js").checks["Navigator.webdriver"], 2, "one recording, not two");
  });

  test("calls at the same time wait for each other", async () => {
    await Promise.all([log("start"), log("start"), own(scriptSearch, { query: "x" }), log("stop"), log("start")]);
    await ctx.page.goto(`${base}/check`);
    assert.strictEqual(scriptOf(await log(), "/bot.js").checks["Navigator.webdriver"], 2);
  });

  test("read before any start is an error that says what to do", async () => {
    const r = await raw(fingerprintLog, {});
    assert.strictEqual(r.isError, true);
    assert.match(r.content[0].text, /action: "start"/);
    assert.strictEqual((await raw(fingerprintLog, { action: "go" })).isError, true);
  });

  test("a page's own debugger statements don't stop it, not for a moment either, which it could notice", async () => {
    await log("start");
    const stood = [];
    for (let i = 0; i < 5; i++) {
      await ctx.page.goto(`${base}/debugger`);
      await ctx.page.waitForFunction(() => window.done, null, { timeout: 5000 });
      stood.push(await ctx.page.evaluate(() => window.stood));
    }
    assert.ok(Math.min(...stood) < 3, `${stood} ms for 20`); // to stop and go on 20 times takes over 10
    assert.strictEqual(scriptOf(await log(), "/debugger").checks["Navigator.webdriver"], 1);
  });

  test("nor do thousands of them", async () => {
    await log("start");
    await ctx.page.goto(`${base}/guard`, { timeout: 10_000 });
    assert.strictEqual(scriptOf(await log(), "/guard").checks["Navigator.webdriver"], 1);
  });

  test("script_search in between finds its string and doesn't end the recording", async () => {
    await own(scriptSearch, { query: "nothing" }); // it switches pauses off for as long as it runs
    await log("start");
    await ctx.page.goto(`${base}/check`);
    const found = await own(scriptSearch, { query: "readCanvas" });
    assert.ok(found.matches.some((m) => m.url.includes("/bot.js")), JSON.stringify(found));
    assert.strictEqual((await own(scriptSearch, { query: "OffscreenCanvasRenderingContext2D" })).total, 0, "the recorder's own script is not the site's");
    await ctx.page.evaluate(() => window.later());
    assert.strictEqual(scriptOf(await log(), "/bot.js").checks["Navigator.maxTouchPoints"], 1);
  });

  test("the page sees the browser's own functions, and nothing of the recorder", async () => {
    const look = () => ctx.page.evaluate(() => {
      const get = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver").get;
      return { source: get.toString(), name: get.name, own: Object.getOwnPropertyNames(get), globals: Object.getOwnPropertyNames(window).length };
    });
    await ctx.page.goto(`${base}/page`);
    const before = await look();
    await log("start");
    await ctx.page.goto(`${base}/page`);
    assert.deepStrictEqual(await look(), before);
  });

  test("a page and its iframes with a trap on every built-in function see the same as when nothing records", async () => {
    const look = async () => {
      await ctx.page.goto(`${base}/traps`);
      return until(async () => { const title = await ctx.page.title(); return title.startsWith("seen") && title; }, "all to tell what they saw", 15_000);
    };
    const before = await look();
    await log("start");
    assert.strictEqual(await look(), before);
    assert.strictEqual(await sum("Navigator.webdriver"), 4);

    // on a slow computer: the recorder's first question reaches a document when its traps are on already
    const kind = Object.getPrototypeOf(sessionsOf(ctx.page)[0]);
    const { send } = kind;
    kind.send = async function (method, params) {
      if (method === "Runtime.evaluate") await new Promise((r) => setTimeout(r, 150));
      return send.call(this, method, params);
    };
    try {
      assert.strictEqual(await look(), before);
      assert.strictEqual(await sum("Navigator.webdriver"), 4);
    } finally {
      kind.send = send;
    }
  });

  test("Brave has every feature on the list, so that none goes unwatched after an update", async () => {
    await ctx.page.goto(`${base}/quiet`);
    const { missing, count } = await ctx.page.evaluate(`(() => { const r = (${collect})(${JSON.stringify(READS)}); return { missing: r.missing, count: Object.keys(r.functions).length }; })()`);
    assert.deepStrictEqual(missing, ["WorkerNavigator"], "only a worker has that one");
    assert.ok(count > 120, `${count} features`);
  });

  const index = (r) => JSON.parse(fs.readFileSync(path.join(r.folder, "index.json"), "utf8"));
  const textOf = (r, entry) => fs.readFileSync(path.join(r.folder, entry.file), "utf8");

  test("scripts_save: files, inline code, generated code with what made it, and WebAssembly", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`);
    await reads("/worker.js", "WorkerNavigator.userAgent");
    await reads(`${other}/frame`, "Navigator.platform");
    const saved = await own(scriptsSave, { outputDir: path.join(tmp, "all") });
    const entries = index(saved);
    assert.strictEqual(saved.files, entries.length);
    const bot = entries.find((e) => e.url === `${base}/bot.js?v=1`);
    assert.deepStrictEqual([bot.kind, textOf(saved, bot)], ["file", BOT_JS]);
    assert.ok(entries.some((e) => e.kind === "inline" && textOf(saved, e).startsWith("function inline()")));
    assert.ok(entries.some((e) => e.in === "worker" && e.url === `${base}/worker.js`));
    assert.ok(entries.some((e) => e.url === `${other}/frame`));
    assert.strictEqual(saved.note, undefined, "there is none of the relay's own yet");
    await ctx.page.evaluate(() => 1);
    assert.match((await own(scriptsSave, { outputDir: path.join(tmp, "all-and-own") })).note, /the relay's own, or code from a setTimeout string/);
    const inner = entries.find((e) => e.kind === "generated" && textOf(saved, e) === "navigator.deviceMemory");
    const outer = entries.find((e) => e.file === inner.madeBy);
    assert.deepStrictEqual([outer.kind, textOf(saved, outer), outer.madeBy], ["generated", "eval('navigator.deviceMemory')", bot.file]);
    const wasm = entries.find((e) => e.kind === "wasm");
    assert.deepStrictEqual([...fs.readFileSync(path.join(saved.folder, wasm.file))], WASM);
    assert.ok(!entries.some((e) => /Navigator.*Permissions/s.test(textOf(saved, e))), "the recorder's own script is not the site's");
  });

  test("scripts_save without a recording saves what the page still has, and says what may be missing", async () => {
    await ctx.page.goto(`${base}/check`);
    const saved = await own(scriptsSave, { outputDir: path.join(tmp, "plain") });
    assert.ok(index(saved).some((e) => e.url === `${base}/bot.js?v=1`));
    assert.match(saved.note, /fingerprint_log/);
    await log("start");
    await ctx.page.goto(`${base}/check`);
    assert.strictEqual((await own(scriptsSave, { outputDir: path.join(tmp, "recorded") })).note, undefined);
  });

  test("scripts_save says when a worker or an iframe of another site has ended and took its code along", async () => {
    await log("start");
    await ctx.page.goto(`${base}/ending`);
    await until(async () => (await sum("WorkerNavigator.userAgent")) + (await sum("Navigator.platform")) === 2, "both reads");
    await ctx.page.evaluate(() => document.querySelector("iframe").remove());
    await until(() => sessionsOf(ctx.page).length === 1, "both to end");
    const saved = await own(scriptsSave, { outputDir: path.join(tmp, "ending") });
    assert.match(saved.note, /ended, with their code: 2 /);
    await ctx.page.goto(`${base}/check`);
    await reads("/worker.js", "WorkerNavigator.userAgent");
    assert.strictEqual((await own(scriptsSave, { outputDir: path.join(tmp, "not-ending") })).note, undefined, "it is said of the open page only");
  });

  test("scripts_save: the same generated code many times is one file", async () => {
    await log("start");
    await ctx.page.goto(`${base}/check`); // whose scripts are not to be among them
    await ctx.page.goto(`${base}/many`);
    const [page, ...made] = index(await own(scriptsSave, { outputDir: path.join(tmp, "same") }));
    assert.deepStrictEqual(made.map((e) => [e.kind, e.copies, e.madeBy]), [["generated", 30, page.file]]);
    assert.strictEqual((await own(scriptSearch, { query: "x" })).scriptsSearched, 31, "nor are they searched");
  });

  test("scripts_save: only into a new or empty folder on this computer", async () => {
    await ctx.page.goto(`${base}/quiet`);
    const full = path.join(tmp, "full");
    fs.mkdirSync(full);
    fs.writeFileSync(path.join(full, "mine.txt"), "keep");
    for (const outputDir of [undefined, "scripts", full, path.join(full, "mine.txt"), "\\\\server\\share\\x"]) {
      const r = await raw(scriptsSave, { outputDir });
      assert.strictEqual(r.isError, true, `${outputDir} was accepted`);
    }
    assert.deepStrictEqual(fs.readdirSync(full), ["mine.txt"]);
  });
});
