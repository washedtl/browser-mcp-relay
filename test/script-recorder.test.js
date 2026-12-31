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

const WASM = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11];

const BOT_JS = `
function readBrowser() { return [navigator.webdriver, navigator.webdriver, navigator.plugins.length, screen.colorDepth]; }
function readCanvas() { const c = document.createElement("canvas"); c.getContext("2d").fillText("x", 1, 1); return c.toDataURL(); }
readBrowser(); readCanvas(); new Date().getTimezoneOffset();
for (let i = 0; i < 3; i++) new Function("return navigator.hardwareConcurrency + " + i)();
(0, eval)("eval('navigator.deviceMemory')");
WebAssembly.instantiate(new Uint8Array([${WASM}]));
window.later = () => navigator.maxTouchPoints;`;

const PAGES = {
  "/check": (other) => `<!doctype html><title>shop</title><script>function inline() { return navigator.language; } inline();</script><script src="/bot.js?v=1"></script>
    <script>new Worker("/worker.js")</script><iframe src="/same"></iframe><iframe src="${other}/frame"></iframe>`,
  "/same": () => "<script>function inSameSite() { return navigator.vendor; } inSameSite();</script>",
  "/frame": () => "<script>function inOtherSite() { return navigator.platform; } inOtherSite();</script>",
  "/loop": () => `<!doctype html><title>loop</title><script>const t = performance.now(); for (let i = 0; i < 20000; i++) screen.width; window.loopMs = performance.now() - t; navigator.userAgent; window.again = () => screen.width;</script>`,
  // an iframe of another site, touched before it has loaded: a recorder that pauses in it crashes the page
  "/frames": (other) => `<!doctype html><title>frames</title><script>let n = 0; const t = setInterval(() => { if (n++ === 40) { clearInterval(t); window.done = true; return; }
    const f = document.createElement("iframe"); f.src = "${other}/frame?" + n; document.body.append(f); try { f.contentWindow.navigator.platform; } catch {} }, 8);</script>`,
  "/many": () => "<!doctype html><title>many</title><script>for (let i = 0; i < 30; i++) new Function('return 1 + 1')();</script>",
  "/quiet": () => "<!doctype html><title>quiet</title><p>no script</p>",
  "/debugger": () => "<!doctype html><title>debugger</title><script>for (let i = 0; i < 20; i++) { debugger; } navigator.webdriver; window.done = true;</script>",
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
    site = http.createServer((req, res) => {
      const { pathname } = new URL(req.url, "http://x");
      const send = (type, body) => { res.writeHead(200, { "content-type": type }); res.end(body); };
      if (pathname === "/bot.js") return send("text/javascript", BOT_JS);
      if (pathname === "/worker.js") return send("text/javascript", "function inWorker() { return navigator.userAgent; } inWorker(); new Date().getTimezoneOffset();");
      if (PAGES[pathname]) return send("text/html", PAGES[pathname](other));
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

  test("a loop of 20,000 reads doesn't stop the page, and its count is marked as too low", async () => {
    await log("start");
    await ctx.page.goto(`${base}/loop`);
    const ms = await ctx.page.evaluate(() => window.loopMs);
    assert.ok(ms < 1500, `the loop took ${ms} ms`);
    const report = await log();
    assert.ok(scriptOf(report, "/loop").checks["Screen.width"] >= 1);
    assert.deepStrictEqual(report.countsTooLow, ["Screen.width"]);
    assert.strictEqual(scriptOf(report, "/loop").checks["Navigator.userAgent"], 1, "what comes after the loop is seen");
  });

  test("a function that was too busy is watched again a moment later", async () => {
    await log("start");
    await ctx.page.goto(`${base}/loop`);
    await new Promise((r) => setTimeout(r, 600));
    const before = scriptOf(await log(), "/loop").checks["Screen.width"];
    await ctx.page.evaluate(() => window.again());
    await until(async () => scriptOf(await log(), "/loop").checks["Screen.width"] > before, "the later read");
  });

  test("a page whose iframes are touched while they load doesn't crash", async () => {
    let crashed = false;
    ctx.page.on("crash", () => { crashed = true; });
    await log("start");
    await ctx.page.goto(`${base}/frames`);
    await ctx.page.waitForFunction(() => window.done, null, { timeout: 15_000 });
    assert.strictEqual(crashed, false);
    assert.ok(scriptOf(await log(), "/frames").checks["Navigator.platform"] >= 1);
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
    await ctx.page.goto(`${base}/check`);
    assert.ok(scriptOf(await log(), "/bot.js").checks["Navigator.webdriver"]);
  });

  test("started on a page that is open already, it records from there on", async () => {
    await ctx.page.goto(`${base}/check`);
    const started = await log("start");
    assert.match(started.note, /reload/i);
    await ctx.page.evaluate(() => window.later());
    assert.deepStrictEqual(scriptOf(await log(), "/bot.js").checks, { "Navigator.maxTouchPoints": 1 });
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

  test("a page's own debugger statements don't stop it", async () => {
    await log("start");
    await ctx.page.goto(`${base}/debugger`);
    await ctx.page.waitForFunction(() => window.done, null, { timeout: 5000 });
    assert.strictEqual(scriptOf(await log(), "/debugger").checks["Navigator.webdriver"], 1);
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

  test("scripts_save: the same generated code many times is one file", async () => {
    await log("start");
    await ctx.page.goto(`${base}/many`);
    const [page, ...made] = index(await own(scriptsSave, { outputDir: path.join(tmp, "same") }));
    assert.deepStrictEqual(made.map((e) => [e.kind, e.copies, e.madeBy]), [["generated", 30, page.file]]);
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
