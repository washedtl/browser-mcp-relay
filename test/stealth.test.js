// stealth.test.js — what a page can tell about the browser, on a real Brave:
// a relay tab with stealth on (quiet-runtime.js, human-input.js), driven by
// Playwright through the broker's proxy, against an ordinary Brave that
// nothing is attached to. A Brave or Playwright update that gives the relay
// away, or that quiet mode can no longer follow, fails here.
//
// Both are headless with throwaway profiles under .tmp-profiles. Headless
// alone makes navigator.webdriver true, so the ordinary one gets the switch
// too: the relay's `false` is checked on its own.
// SERIAL_FILES (scripts/run-tests.js) runs this file on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright-core");

const { BRAVE_PATH, braveAvailable, makeProfileDir, removeProfile } = require("./fixtures/temp-brave.js");
const { BraveSupervisor } = require("../src/broker/brave-supervisor.js");
const { CdpProxy } = require("../src/broker/cdp-proxy.js");
const { startRecording, recorderOf } = require("../src/script-recorder.js");

const PROBE = fs.readFileSync(path.join(__dirname, "fixtures", "stealth-probe.js"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = (framed) => `<!doctype html><title>shop</title><script src="/probe.js"></script>
<style>body{height:6000px;font:16px sans-serif}button,input{display:block;margin:30px;padding:10px}</style>
<button id="buy" onclick="document.title='bought'">Buy</button><input id="name"><input id="long">
<a id="pop" href="/page?popup" target="_blank">open</a><button id="ask" onclick="this.textContent=confirm('sure?')">ask</button>
<iframe id="same" src="/frame"></iframe><iframe id="cross" src="${framed}/frame"></iframe><iframe id="empty"></iframe>
<iframe id="doc" srcdoc="<b>inline</b>"></iframe>`;

// counts every read of globalThis, in the page and in a frame of it
const WATCH = "window.reads = 0; const g = window; Object.defineProperty(window, 'globalThis', { configurable: true, get() { g.reads++; return g; } });";
const WATCHED = `<!doctype html><script>${WATCH}</script><iframe srcdoc="<script>${WATCH}</script>"></iframe>`;

/** The text of a trace's entries. */
async function traceText(file) {
  const { yauzl } = require(path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib", "zipBundle.js"));
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true }, (err, zip) => {
    if (err) { reject(err); return; }
    let text = "";
    zip.on("entry", (entry) => (entry.fileName.endsWith(".trace") ? zip.openReadStream(entry, (e, stream) => {
      stream.on("data", (d) => { text += d; });
      stream.on("end", () => zip.readEntry());
    }) : zip.readEntry()));
    zip.on("end", () => resolve(text));
    zip.readEntry();
  }));
}

test.describe("stealth on a real Brave", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let site;
  let base;
  let framed; // the same server under another site's name
  const reports = new Map(); // label → report
  let profileDir;
  let supervisor;
  let proxy;
  let browser;
  let context;
  const logs = [];

  const reportOf = async (label) => {
    for (let i = 0; i < 200 && !reports.has(label); i++) await sleep(100);
    assert.ok(reports.has(label), `no report from "${label}"`);
    assert.strictEqual(reports.get(label).failed, undefined);
    return reports.get(label);
  };
  const targetIdOf = async (page) => {
    const s = await context.newCDPSession(page);
    try { return (await s.send("Target.getTargetInfo")).targetInfo.targetId; } finally { await s.detach(); }
  };
  /** A new tab with stealth on, before it goes anywhere. */
  const stealthTab = async (url) => {
    const page = await context.newPage();
    await proxy.quiet.set(await targetIdOf(page), true);
    if (url) await page.goto(url);
    return page;
  };

  test.before(async () => {
    site = http.createServer((req, res) => {
      const { pathname, searchParams } = new URL(req.url, "http://x");
      const send = (type, body) => { res.writeHead(200, { "content-type": type }); res.end(body); };
      if (pathname === "/probe.js") return send("text/javascript", PROBE);
      if (pathname === "/frame") return send("text/html", "<script src='/probe.js'></script><button id=in onclick=\"this.textContent='pressed'\">inside</button>");
      if (pathname === "/tall") return send("text/html", "<!doctype html><script src='/probe.js'></script><body style='height:6000px'>");
      if (pathname === "/globalthis") return send("text/html", WATCHED);
      if (pathname === "/worker.js") return send("text/javascript", "self.inWorker = 41;");
      if (pathname === "/sw.js") return send("text/javascript", "self.inServiceWorker = 43;");
      if (pathname === "/report") {
        let body = "";
        req.on("data", (d) => { body += d; });
        req.on("end", () => { reports.set(searchParams.get("label"), JSON.parse(body)); res.end(); });
        return undefined;
      }
      return send("text/html", PAGE(framed));
    });
    await new Promise((r) => site.listen(0, "0.0.0.0", r));
    base = `http://127.0.0.1:${site.address().port}`;
    framed = `http://localhost:${site.address().port}`;

    profileDir = makeProfileDir("stealth");
    supervisor = new BraveSupervisor({ profileDir, headless: true, log: () => {} });
    proxy = new CdpProxy({ log: (m) => logs.push(m) });
    await proxy.listen();
    supervisor.on("pipe", (p) => proxy.setPipe(p));
    await supervisor.ensure();
    browser = await chromium.connectOverCDP(proxy.wsUrl);
    [context] = browser.contexts();
    context.setDefaultTimeout(20_000); // the machine may be busy; a hang takes longer
  });

  test.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (supervisor) await supervisor.closeGracefully().catch(() => {});
    if (proxy) await proxy.close();
    if (profileDir) await removeProfile(profileDir).catch(() => {});
    if (site) { site.closeAllConnections(); site.close(); }
  });

  test("a page reads the same things as in an ordinary Brave: no webdriver, no debugger in the page or its workers, also while fingerprint_log records", async () => {
    const dir = makeProfileDir("ordinary");
    const ordinary = spawn(BRAVE_PATH, [
      "--headless=new", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--do-not-de-elevate",
      "--disable-blink-features=AutomationControlled", `${base}/page?label=ordinary`,
    ], { stdio: "ignore" });
    try {
      const recorded = await stealthTab();
      await startRecording(recorded);
      const [expected] = await Promise.all([reportOf("ordinary"), stealthTab(`${base}/page?label=stealth`), recorded.goto(`${base}/page?label=recorded`)]);
      // Brave makes these up per browser session (its fingerprint protection)
      const comparable = (r) => {
        assert.strictEqual(r.cores, r.worker.cores, "page and worker agree");
        return { ...r, cores: 0, worker: { ...r.worker, cores: 0 }, plugins: [r.plugins[0], r.plugins.length], memory: 0 };
      };
      for (const label of ["stealth", "recorded"]) {
        const got = await reportOf(label);
        assert.deepStrictEqual(got.webdriver, [false, true, false], `${label}: value, native getter, value in a new frame`);
        assert.deepStrictEqual(got.leaks, {}, label);
        assert.deepStrictEqual(got.worker.leaks, {}, label);
        assert.deepStrictEqual(comparable(got), comparable(expected), label);
      }
      await recorderOf(recorded).readAll();
      const checks = recorderOf(recorded).report().pages[0].scripts.map((s) => [s.script.replace(/^blob:.*/, "blob:"), s.in, s.checks["Navigator.webdriver"] || s.checks["WorkerNavigator.userAgent"]]);
      assert.ok(checks.some(([script, where, n]) => script === `${base}/probe.js` && !where && n === 2), JSON.stringify(checks));
      assert.ok(checks.some(([script, where, n]) => script === "blob:" && where === "worker" && n === 1), JSON.stringify(checks));
      await recorded.close();
    } finally {
      ordinary.kill();
      await removeProfile(dir).catch(() => {});
    }
  });

  test("the probe does see an attached debugger: the same page in a tab without stealth", async () => {
    const page = await context.newPage();
    await page.goto(`${base}/page?label=plain`);
    const got = await reportOf("plain");
    assert.deepStrictEqual(got.webdriver, [false, true, false], "the launch switch covers every tab");
    assert.ok(Object.keys(got.leaks).length > 0, "Runtime.enable shows in the page");
    assert.ok(Object.keys(got.worker.leaks).length > 0, "and in its workers");
    await page.click("#buy");
    await page.evaluate(() => 1);
    assert.deepStrictEqual(await page.evaluate(() => window.lookedUp), [], "Playwright's own names are hidden in every tab");
    assert.deepStrictEqual(await page.evaluate(() => { void window["__pw" + "Clock"]; return window.lookedUp; }), ["__pwClock"], "and the probe would have seen one");
    await page.close();
  });

  test("Playwright works as usual in a quiet tab: snapshot, clicks, typing, frames, screenshot, reload, history", async () => {
    const page = await stealthTab(`${base}/page`);
    assert.match(await page.locator("body").ariaSnapshot(), /button "Buy"/);
    await page.click("#buy");
    assert.strictEqual(await page.title(), "bought");
    await page.fill("#name", "Ada Lovelace");
    assert.strictEqual(await page.inputValue("#name"), "Ada Lovelace");
    for (const id of ["#same", "#cross"]) {
      await page.frameLocator(id).locator("#in").click();
      assert.strictEqual(await page.frameLocator(id).locator("#in").textContent(), "pressed", id);
    }
    assert.strictEqual(await page.frameLocator("#doc").locator("b").textContent(), "inline");
    const empty = await (await page.$("#empty")).contentFrame();
    assert.strictEqual(await empty.evaluate(() => document.URL), "about:blank");
    assert.ok((await page.screenshot()).length > 1000);
    const handle = await page.evaluateHandle(() => ({ kept: 5 }));
    assert.strictEqual(await handle.evaluate((o) => o.kept), 5);
    await page.reload();
    assert.strictEqual(await page.evaluate(() => document.title), "shop");
    await page.goto(`${framed}/frame`); // another site: a new renderer
    assert.strictEqual(await page.evaluate(() => document.getElementById("in").textContent), "inside");
    await page.goBack();
    assert.strictEqual(await page.evaluate(() => document.title), "shop");
    await page.setContent("<p id=set>written</p>");
    assert.strictEqual(await page.locator("#set").textContent(), "written");
    await page.close();
  });

  test("none of it shows in the page: no Playwright names, no console serialization, in the page or its frames", async () => {
    const page = await stealthTab(`${base}/page`);
    await page.locator("body").ariaSnapshot();
    await page.click("#buy");
    await page.fill("#name", "x");
    const seen = () => ({ leaks: window.consoleLeaks(), lookedUp: window.lookedUp });
    await page.evaluate(() => 1); // Playwright's main-world script reads its names here
    assert.deepStrictEqual(await page.evaluate(seen), { leaks: {}, lookedUp: [] });
    for (const id of ["#same", "#cross"]) {
      const frame = await (await page.$(id)).contentFrame();
      assert.deepStrictEqual(await frame.evaluate(seen), { leaks: {}, lookedUp: [] }, id);
    }
    await page.close();
  });

  test("a page that watches the global object sees nobody read it while it loads", async () => {
    const page = await stealthTab();
    const cdp = await context.newCDPSession(page);
    await page.goto(`${base}/globalthis`);
    await sleep(300);
    const { result } = await cdp.send("Runtime.evaluate", { expression: "[window.reads, frames[0].reads]", returnByValue: true });
    assert.deepStrictEqual(result.value, [0, 0]);
    await page.close();
  });

  test("a second debugging session on the tab (newCDPSession: the accessibility snapshot tools) is quiet too", async () => {
    const page = await stealthTab(`${base}/page`);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Runtime.enable");
    assert.deepStrictEqual(await page.evaluate(() => window.consoleLeaks()), {});
    const { result } = await cdp.send("Runtime.evaluate", { expression: "document.title", returnByValue: true });
    assert.strictEqual(result.value, "shop");
    await cdp.detach();
    await page.close();
  });

  test("the page sees a hand: a path to the button, a held press, keys for a filled field, wheel notches", async () => {
    const page = await stealthTab(`${base}/page`);
    await page.click("#buy");
    await page.fill("#name", "Ada L");
    await page.fill("#long", "z".repeat(200));
    const seen = await page.evaluate(() => window.input);
    const of = (type) => seen.filter((e) => e.type === type);
    assert.ok(seen.every((e) => e.trusted));
    const [down, up] = [of("mousedown")[0], of("mouseup")[0]];
    const before = of("mousemove").filter((e) => e.at <= down.at);
    assert.ok(before.length >= 4, `${before.length} moves before the click`);
    assert.ok(new Set(before.map((e) => `${e.x},${e.y}`)).size >= 4, "at different places");
    assert.ok(up.at - down.at >= 40 && up.at - down.at < 400, `held ${up.at - down.at} ms`);
    assert.strictEqual(await page.title(), "bought");
    assert.strictEqual(await page.inputValue("#name"), "Ada L");
    assert.deepStrictEqual(of("keydown").map((e) => e.key), ["Shift", "A", "d", "a", " ", "Shift", "L"]);
    assert.deepStrictEqual(of("keydown").filter((e) => e.key.length === 1).map((e) => [e.code, e.shift]), [["KeyA", true], ["KeyD", false], ["KeyA", false], ["Space", false], ["KeyL", true]]);
    const typed = of("input").filter((e) => e.data && e.data.length === 1);
    assert.deepStrictEqual(typed.map((e) => [e.data, e.inputType]), [..."Ada L"].map((c) => [c, "insertText"]));
    assert.strictEqual(await page.inputValue("#long"), "z".repeat(200));

    await page.goto(`${base}/tall`); // no frames: one that scrolls under the pointer gets the wheel instead
    await page.mouse.move(300, 300);
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => window.input.reduce((n, e) => n + (e.dy || 0), 0) >= 500); // they reach the page a frame late
    const notches = await page.evaluate(() => window.input.filter((e) => e.type === "wheel").map((e) => e.dy));
    assert.ok(notches.length >= 3 && notches.every((dy) => dy % 100 === 0), String(notches)); // Brave may join two that arrive in one frame
    assert.strictEqual(await page.evaluate(() => Math.round(window.scrollY)), 500);
    await page.close();
  });

  test("hovering an element below the fold, under a fixed header, scrolls the page once, as without stealth", async () => {
    const hover = async (page) => {
      await page.goto(`${base}/page`);
      await page.setContent(`<style>body{margin:0;height:9000px}header{position:fixed;top:0;height:80px;width:100%;background:#ccc}#far{position:absolute;top:4000px;left:300px;width:200px;height:40px}#far:hover{color:red}</style>
        <header>shop</header><div id=far>far</div><script>window.scrolls=[];addEventListener('scroll',()=>scrolls.push(scrollY))</script>`);
      await page.hover("#far");
      return page.evaluate(() => [scrollY, new Set(scrolls).size, getComputedStyle(document.getElementById("far")).color]);
    };
    const [plain, quiet] = [await context.newPage(), await stealthTab()];
    assert.deepStrictEqual(await hover(quiet), await hover(plain));
    await Promise.all([plain.close(), quiet.close()]);
  });

  test("a script's own hooks work: exposed functions from before and after stealth, a mocked clock and WebSocket, init scripts", async () => {
    const page = await context.newPage();
    await page.goto(`${base}/frame`);
    await page.exposeFunction("before", (n) => n + 1);
    await proxy.quiet.set(await targetIdOf(page), true);
    await page.exposeFunction("after", (n) => n + 2);
    await page.addInitScript(() => { window.__pwaHook = "mine"; });
    await page.routeWebSocket(/\/live/, (ws) => ws.onMessage((m) => ws.send(`echo ${m}`)));
    const all = () => page.evaluate(async () => [await window.before(1), await window.after(1)]);
    assert.deepStrictEqual(await all(), [2, 3]);
    await page.reload();
    assert.deepStrictEqual(await all(), [2, 3], "after a reload");
    assert.strictEqual(await page.evaluate(() => window.__pwaHook), "mine");
    assert.strictEqual(await page.evaluate(() => new Promise((r) => { const ws = new WebSocket("ws://x.test/live"); ws.onopen = () => ws.send("hi"); ws.onmessage = (e) => r(e.data); })), "echo hi");
    await page.clock.install({ time: new Date("2020-01-02T00:00:00Z") });
    assert.strictEqual(await page.evaluate(() => new Date().getUTCFullYear()), 2020);
    assert.deepStrictEqual(await page.evaluate(() => window.lookedUp), []);
    await page.close();
  });

  test("other people's names stay as they are, with stealth or without: a site's own, and a trace's marks", async () => {
    for (const page of [await context.newPage(), await stealthTab()]) {
      await context.tracing.start({ snapshots: true });
      await page.addInitScript(() => { window.__playwright_test = "flag"; });
      await page.goto(`${base}/page`);
      await page.fill("#name", "traced");
      await page.click("#buy");
      assert.deepStrictEqual(await page.evaluate(() => [window["__play" + "wright_test"], "__playwright"]), ["flag", "__playwright"]);
      const file = path.join(profileDir, "trace.zip");
      await context.tracing.stop({ path: file });
      const names = await traceText(file);
      assert.match(names, /"__playwright_value_":"traced"/);
      assert.match(names, /"__playwright_target__"/);
      await page.close();
    }
  });

  test("hover, drag, double click, key presses, a select and a checkbox behave as they do without stealth", async () => {
    const page = await stealthTab(`${base}/page`);
    await page.setContent(`<style>*{font:16px sans-serif}#menu:hover #item{visibility:visible}#item{visibility:hidden}div{width:200px;height:60px;margin:20px;background:#ddd}</style>
      <div id=menu>menu<b id=item>item</b></div><div id=dbl ondblclick="this.textContent='twice'">once</div>
      <input id=box type=checkbox><select id=sel><option>a<option>b</select><input id=t>
      <div id=drop></div><div id=drag style="position:absolute;left:300px;top:20px;margin:0"></div>
      <script>drag.onmousedown=()=>{document.onmousemove=(e)=>{drag.style.left=e.clientX-100+'px';drag.style.top=e.clientY-30+'px'};document.onmouseup=()=>{document.onmousemove=null}}</script>`);
    await page.hover("#menu");
    assert.strictEqual(await page.locator("#item").isVisible(), true);
    await page.click("#item");
    await page.dblclick("#dbl");
    assert.strictEqual(await page.locator("#dbl").textContent(), "twice");
    await page.check("#box");
    assert.strictEqual(await page.isChecked("#box"), true);
    await page.selectOption("#sel", "b");
    assert.strictEqual(await page.inputValue("#sel"), "b");
    await page.click("#t");
    await page.keyboard.type("no");
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("yes");
    assert.strictEqual(await page.inputValue("#t"), "yes");
    const [a, b] = [await page.locator("#drag").boundingBox(), await page.locator("#drop").boundingBox()];
    await page.mouse.move(a.x + 100, a.y + 30);
    await page.mouse.down();
    await page.mouse.move(b.x + 100, b.y + 30);
    await page.mouse.up();
    const end = await page.locator("#drag").boundingBox();
    assert.ok(Math.abs(end.x - b.x) <= 1 && Math.abs(end.y - b.y) <= 1, JSON.stringify([end, b]));
    await page.close();
  });

  test("workers and service workers: quiet, and Playwright can still run code in them", async () => {
    const page = await stealthTab(`${base}/page`);
    const [worker] = await Promise.all([page.waitForEvent("worker"), page.evaluate(() => { window.w = new Worker("/worker.js"); })]);
    assert.strictEqual(await worker.evaluate(() => self.inWorker), 41);
    const [sw] = await Promise.all([
      context.waitForEvent("serviceworker"),
      page.evaluate(() => navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => null)),
    ]);
    assert.strictEqual(await sw.evaluate(() => self.inServiceWorker), 43);
    await page.close();
  });

  test("a popup is quiet from its first script", async () => {
    const page = await stealthTab(`${base}/page`);
    await page.evaluate(() => { document.getElementById("pop").href = "/page?label=popup"; });
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#pop")]);
    const got = await reportOf("popup");
    assert.deepStrictEqual([got.leaks, got.worker.leaks], [{}, {}]);
    assert.strictEqual(await popup.evaluate(() => document.title), "shop");
    await popup.close();
    await page.close();
  });

  test("turned on in the middle of a page, and off again: handles survive the first, console messages come back", async () => {
    const page = await context.newPage();
    const heard = [];
    page.on("console", (m) => heard.push(m.text()));
    await page.goto(`${base}/page`);
    const button = await page.$("#buy");
    const targetId = await targetIdOf(page);
    await proxy.quiet.set(targetId, true);
    assert.deepStrictEqual(await page.evaluate(() => window.consoleLeaks()), {});
    assert.strictEqual(await button.textContent(), "Buy", "a handle from before");
    heard.length = 0;
    await page.evaluate(() => console.log("while quiet"));
    await sleep(200);
    assert.deepStrictEqual(heard, []);
    await proxy.quiet.set(targetId, false);
    assert.strictEqual(await page.locator("#buy").textContent(), "Buy");
    await page.evaluate(() => console.log("after"));
    await sleep(200);
    assert.ok(heard.includes("after"), String(heard));
    await page.reload();
    assert.ok(Object.keys(await page.evaluate(() => window.consoleLeaks())).length > 0);
    await page.close();
  });

  test("a dialog in a quiet tab is reported and answered", async () => {
    const page = await stealthTab(`${base}/page`);
    page.once("dialog", (d) => d.accept());
    await page.click("#ask");
    assert.strictEqual(await page.locator("#ask").textContent(), "true");
    await page.close();
  });

  test("quiet mode still understands this Brave", () => {
    assert.strictEqual(proxy.quiet.problem, null);
    assert.deepStrictEqual(logs.filter((l) => /quiet/.test(l)), []);
  });
});
