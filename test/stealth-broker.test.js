// stealth-broker.test.js — BROWSER_RELAY_STEALTH and stealth_apply through the
// whole broker, on a real Brave: stealth is on by default, and one of the two
// sessions turns it off. What a page can tell about a quiet tab is
// stealth.test.js's job; this file checks that the setting and the switch
// reach the right tabs and that the relay's tools still work in them.
// SERIAL_FILES (scripts/run-tests.js) runs this file on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");

const { braveAvailable, headfulRequested, makeProfileDir, removeProfile } = require("./fixtures/temp-brave.js");
const { SocketClientTransport, testPipe, until } = require("./fixtures/broker-fakes.js");
const { startBroker } = require("../src/broker/main.js");
const { goFirst } = require("../src/process-shim.js");
const { CdpProxy } = require("../src/broker/cdp-proxy.js");
const { keyFileFor, loadOrCreateKey } = require("../src/broker/pipe-server.js");

const PROBE = fs.readFileSync(path.join(__dirname, "fixtures", "stealth-probe.js"));
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const PAGE = `<!doctype html><title>shop</title><script src="/probe.js"></script><script src="/app.js"></script>
<style>body{margin:0;height:9000px;font:16px sans-serif}#list{height:300px;width:60%;overflow:auto}#list p{height:900px}</style>
<div id="list"><p>inner list</p></div><button onclick="document.title='bought'">Buy</button>
<label>Name <input id="name"></label><script>console.log("hello from the page"); fetch("/api/stock"); new Worker("/worker.js");</script>`;
// its iframe of another site answers every message
const TALK = (other) => `<!doctype html><title>talk</title><iframe src="${other}/answers"></iframe><script>let sent = 0, got = 0, gap = 0, last, on = true;
onmessage = (e) => { if (e.data !== "ready") return got++; last = performance.now(); setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; if (on) { sent++; frames[0].postMessage(1, "*"); } }, 4); };</script>`;
const ANSWERS = "<script>onmessage = (e) => parent.postMessage(e.data, '*'); parent.postMessage('ready', '*');</script>";
// iframes of that same site, most of which are gone again before they have loaded, as those of ads
const ADS = (other) => `<!doctype html><title>ads</title><body><script>let n = 0; const t = setInterval(() => { if (n === 16) return clearInterval(t);
const f = document.createElement("iframe"); f.src = "${other}/ad?" + n++; document.body.append(f); if (n % 6) setTimeout(() => f.remove(), n % 6 * 25); }, 60);</script>`;
const AD = "<script>function ad() { for (let i = 0; i < 50; i++) screen.width; return navigator.platform; } ad();</script>";

// make code nearly without a break, which Brave tells the Debugger of piece by piece; the rest calls what is watched in it, or goes on in ever new workers
const LOOP = (code) => `setInterval(() => { const end = performance.now() + 40; while (performance.now() < end) new Function(${code})(); }, 50);`;
const flood = (script) => `<!doctype html><title>flood</title><script>navigator.webdriver; window.kept = () => 1; ${script}</script>`; // what is kept keeps the script in memory
const FLOODS = {
  "/flood": flood(LOOP("'return 1'")),
  "/flood-workers": flood("for (let i = 0; i < 4; i++) new Worker('/flood.js');"),
  "/flood-new-workers": flood("setInterval(() => new Worker('/burst.js'), 200);"),
  "/flood-busy-workers": flood("for (let i = 0; i < 4; i++) new Worker('/busy.js');"),
  "/flood-reading-workers": flood("setInterval(() => new Worker('/reads.js'), 200);"),
  "/flood-calls": flood(`let i = 0; ${LOOP("'screen.width; innerWidth; //' + i++")}`),
};
const WORKERS = { "/worker.js": "onmessage = () => {};", "/flood.js": LOOP("'return 1'"), "/burst.js": "for (let i = 0; i < 19000; i++) new Function('return 1')(); close();",
  "/busy.js": "const end = performance.now() + 6000; while (performance.now() < end) new Function('return 1')(); onmessage = () => {};", // without a pause
  "/reads.js": "const names = Object.keys(WorkerNavigator.prototype); for (let i = 0; i < 3000; i++) for (const n of names) navigator[n]; close();" };
/** Has much code of its own, all of it still in use, and goes on making some. */
const HONEST = `<!doctype html><title>app</title><script>navigator.webdriver; window.kept = Array.from({ length: 12000 }, (_, i) => new Function("return " + i)); setInterval(() => new Function("return 1")(), 50);</script>`;

test.describe("stealth_apply through the broker", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let site;
  let base;
  let other; // the same server as another site
  let home;
  let profileDir;
  let broker;
  let pipe;
  let key;
  const clients = [];
  const logs = [];
  let stealthed; // a session that never chose: the setting's stealth
  let plain; // a session that turned it off
  let callsParsed = 0; // messages of Brave's about watched calls that went on into the broker

  const session = (name, hello = {}) => {
    const client = new Client({ name, version: "0" });
    clients.push(client);
    const raw = (tool, args = {}) => client.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 });
    const text = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text);
    return {
      connect: () => client.connect(new SocketClientTransport(pipe, { hello: { key, ...hello } })),
      raw,
      text: async (tool, args) => text(await raw(tool, args)).join("\n"),
      /** The call's JSON result; a notice before it is left out. */
      call: async (tool, args) => {
        const r = await raw(tool, args);
        assert.ok(!r.isError, `${tool}: ${text(r).join("\n")}`);
        return JSON.parse(text(r).at(-1));
      },
      async inPage(code, args) {
        return (await this.call("execute", { code: `return await page.evaluate(() => (${code}));`, ...args })).result;
      },
    };
  };

  test.before(async () => {
    site = http.createServer((req, res) => {
      const send = (type, body) => { res.writeHead(200, { "content-type": type }); res.end(body); };
      const { pathname } = new URL(req.url, "http://x");
      if (pathname === "/probe.js") return send("text/javascript", PROBE);
      if (pathname === "/app.js") return send("text/javascript", "const header = 'x-shop-signature';");
      if (WORKERS[pathname]) return send("text/javascript", WORKERS[pathname]);
      const pages = { "/talk": TALK(other), "/answers": ANSWERS, "/ads": ADS(other), "/ad": AD, "/app": HONEST, ...FLOODS };
      if (pages[pathname]) return send("text/html", pages[pathname]);
      if (pathname.startsWith("/api/")) return send("application/json", "{\"stock\":3}");
      return send("text/html", PAGE);
    });
    await new Promise((r) => site.listen(0, "0.0.0.0", r));
    base = `http://127.0.0.1:${site.address().port}`;
    other = `http://localhost:${site.address().port}`;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-stealth-"));
    profileDir = makeProfileDir("stealth-broker");
    const env = { LOCALAPPDATA: home, XDG_STATE_HOME: home, BROWSER_HEADLESS_ENABLE: headfulRequested() ? "false" : "true", BROWSER_RELAY_STEALTH: "true" };
    const keyFile = keyFileFor(env);
    pipe = testPipe("stealth");
    const { _fromBrowser } = CdpProxy.prototype;
    CdpProxy.prototype._fromBrowser = function (m) {
      if (m.method === "Debugger.scriptParsed" && m.params.url.includes("/ask/")) callsParsed++;
      return _fromBrowser.call(this, m);
    };
    goFirst(process.pid); // as the broker's own process does
    broker = await startBroker({ pipe, profileDir, env, keyFile, log: (m) => logs.push(m), deps: { cookieBridge: () => ({ braveReady: async () => {}, status: () => ({}) }) } });
    key = loadOrCreateKey(keyFile);
    [stealthed, plain] = [session("stealthed"), session("plain")];
    await Promise.all([stealthed.connect(), plain.connect()]);
    await plain.call("stealth_apply", { off: true });
    await Promise.all([stealthed, plain].map((s) => s.call("navigation_go-to", { url: `${base}/`, includeSnapshot: false })));
  });

  test.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    if (broker) await broker.close("test done");
    if (site) { site.closeAllConnections(); site.close(); }
    if (profileDir) await removeProfile(profileDir).catch(() => {});
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  test("only the session that turned it off can be told from an ordinary Brave; navigator.webdriver is false for both", async () => {
    assert.deepStrictEqual(await stealthed.inPage("consoleLeaks()"), {});
    assert.notDeepStrictEqual(await plain.inPage("consoleLeaks()"), {});
    if (headfulRequested()) for (const s of [stealthed, plain]) assert.strictEqual(await s.inPage("navigator.webdriver"), false);
  });

  test("a tab opened later is quiet from its first page", async () => {
    const { tabId } = await stealthed.call("tabs_new", { url: `${base}/` });
    assert.deepStrictEqual(await stealthed.inPage("consoleLeaks()", { tabId }), {});
    await stealthed.call("tabs_close", { tabId });
  });

  test("the tools work: snapshot and click by ref, form_fill, screenshot, network_log, script_search, site_report, fingerprint_log, scripts_save, emulate_device", async () => {
    const tree = (await stealthed.call("a11y_take-aria-snapshot")).output;
    const ref = /button "Buy" \[ref=(e\d+)\]/.exec(tree)[1];
    await stealthed.call("interaction_click", { selector: ref });
    assert.strictEqual(await stealthed.inPage("document.title"), "bought");
    await stealthed.call("form_fill", { fields: [{ selector: "#name", value: "Ada" }] });
    assert.strictEqual(await stealthed.inPage("document.getElementById('name').value"), "Ada");
    assert.ok((await stealthed.raw("content_take-screenshot", { includeBase64: true })).content.length > 0);
    assert.strictEqual((await stealthed.call("network_log", { urlFilter: "/api/stock" })).requests.length, 1);
    assert.ok(JSON.stringify(await stealthed.call("script_search", { query: "x-shop-signature" })).includes("/app.js"));
    await stealthed.call("site_report");
    const { tabId } = await stealthed.call("fingerprint_log", { action: "start" });
    await stealthed.call("navigation_go-to", { tabId, url: `${base}/`, includeSnapshot: false });
    for (let i = 0; i < 6; i++) { // what Brave says of the relay's own script in the worker isn't the same each time
      await stealthed.call("navigation_reload", { tabId, includeSnapshot: false });
      const outputDir = path.join(home, `scripts${i}`);
      await until(async () => (await stealthed.call("scripts_save", { tabId, outputDir: `${outputDir}-${Date.now()}` })).kinds.file === 3, 10_000, "both files of the page and the worker's");
    }
    assert.deepStrictEqual(await stealthed.inPage("consoleLeaks()", { tabId }), {});
    const recorded = await stealthed.call("fingerprint_log", { tabId, action: "stop" });
    assert.strictEqual(recorded.pages.at(-1).url, `${base}/`);
    await stealthed.call("tabs_close", { tabId });
    await stealthed.call("emulate_device", { userAgent: IPHONE });
    await stealthed.call("navigation_reload", { includeSnapshot: false });
    assert.match(await stealthed.inPage("navigator.userAgent"), /iPhone/);
    assert.deepStrictEqual(await stealthed.inPage("consoleLeaks()"), {});
    await stealthed.call("emulate_device", { reset: true });
    await stealthed.call("navigation_reload", { includeSnapshot: false });
  });

  test("interaction_scroll turns the wheel, over the page and not over the inner list, and ends exactly where it was asked to", async () => {
    const scrolled = async (s, args) => {
      const r = await s.call("interaction_scroll", args);
      await until(async () => (await s.inPage("scrollY")) === r.after.y, 3000, `the page to be at ${r.after.y}`);
      await new Promise((ok) => setTimeout(ok, 300));
      return { mode: r.mode, before: r.before.y, after: r.after.y, still: await s.inPage("scrollY") };
    };
    const wheels = (s) => s.inPage("input.filter((e) => e.type === 'wheel').length");
    assert.deepStrictEqual(await scrolled(stealthed, { dy: 730 }), { mode: "by", before: 0, after: 730, still: 730 });
    assert.ok((await wheels(stealthed)) >= 3);
    assert.strictEqual(await stealthed.inPage("document.getElementById('list').scrollTop"), 0);
    assert.deepStrictEqual(await scrolled(stealthed, { mode: "to", y: 100 }), { mode: "to", before: 730, after: 100, still: 100 });
    const max = await stealthed.inPage("document.documentElement.scrollHeight - document.documentElement.clientHeight");
    assert.deepStrictEqual(await scrolled(stealthed, { mode: "bottom" }), { mode: "bottom", before: 100, after: max, still: max });
    const n = await wheels(stealthed);
    await stealthed.call("execute", { code: "await callTool('interaction_scroll', { mode: 'top' });" });
    assert.strictEqual(await stealthed.inPage("scrollY"), 0);
    assert.ok((await wheels(stealthed)) > n, "also from inside execute");
    await stealthed.call("interaction_scroll", { selector: "#list", dy: 50 });
    assert.strictEqual(await stealthed.inPage("document.getElementById('list').scrollTop"), 50);
    assert.match(await stealthed.text("interaction_scroll", { mode: "by" }), /requires dx and\/or dy/);

    assert.deepStrictEqual(await scrolled(plain, { dy: 730 }), { mode: "by", before: 0, after: 730, still: 730 });
    assert.strictEqual(await wheels(plain), 0, "without stealth it jumps, as before");
  });

  test("fingerprint_log: a page of another session goes on as before, also with an iframe of the site that the recorded page has iframes of", async () => {
    const theirs = session("theirs");
    await theirs.connect();
    await theirs.call("navigation_go-to", { url: `${base}/talk`, includeSnapshot: false });
    const { tabId } = await stealthed.call("fingerprint_log", { action: "start" });
    for (let i = 0; i < 3; i++) {
      await stealthed.call("navigation_go-to", { tabId, url: `${base}/ads?${i}`, includeSnapshot: false });
      await until(async () => (await stealthed.inPage("n", { tabId })) === 16, 10_000, "the ads to have been there");
    }
    await until(async () => (await stealthed.call("fingerprint_log", { tabId })).pages.at(-1).scripts.some((s) => s.script.startsWith(`${other}/ad`)), 5000, "the ads that stay to be recorded");
    await stealthed.call("fingerprint_log", { tabId, action: "stop" });
    await theirs.inPage("on = false");
    await until(async () => theirs.inPage("got > 0 && got === sent"), 5000, "each message to be answered");
    assert.ok((await theirs.inPage("gap")) < 2000, "and it never stood still");
    await stealthed.inPage("document.cookie = 'mine=1'", { tabId });
    assert.strictEqual(await theirs.inPage("document.cookie"), "");
    assert.ok(!(await stealthed.text("cookies_export", { names: ["mine"] })).includes(base), "nor do cookies_* touch them");
    await stealthed.call("tabs_close", { tabId });
  });

  /** Runs `use` while another session calls all the time, none of whose calls may take long. */
  async function besideOthers(t, use, limitMs = 10_000) {
    let slowest = 0;
    let done = false;
    const calls = (async () => {
      while (!done) {
        const began = Date.now();
        await plain.inPage("1");
        slowest = Math.max(slowest, Date.now() - began);
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    try {
      await use();
    } finally {
      done = true;
      await calls;
    }
    t.diagnostic(`the slowest call took ${slowest} ms`);
    assert.ok(slowest < limitMs, `${slowest} ms`); // without the limits 12 to 70 seconds; without goFirst() a minute and more on a small computer
  }
  const open = (tabId, page) => stealthed.call("navigation_go-to", { tabId, url: `${base}${page}`, includeSnapshot: false });
  const searchAndSave = async (tabId, page) => {
    const calls = [...Array(3).fill(["script_search", { query: "window.kept" }]), ["scripts_save", { outputDir: path.join(home, tabId) }]];
    for (const [tool, args] of calls) {
      const [answer] = (await stealthed.raw(tool, { tabId, ...args })).content;
      if (page.includes("workers")) assert.match(answer.text, /"(total|files)":[1-9]/); // the page itself makes none
      else assert.match(answer.text, /too many scripts|"(total|files)":/); // Brave doesn't always tell of all scripts of such a page
    }
  };

  for (const [page, tabs] of [["/flood", 1], ["/flood", 3], ["/flood-workers", 1], ["/flood-new-workers", 1], ["/flood-busy-workers", 1], ["/flood-reading-workers", 1], ["/flood-calls", 1]]) {
    test(`fingerprint_log: ${page} in ${tabs} tab(s), which makes code without end, is recorded no more, so that it doesn't hold up the other sessions`, (t) => besideOthers(t, async () => {
      const ids = [];
      for (let i = 0; i < tabs; i++) ids.push((await stealthed.call("fingerprint_log", { action: "start" })).tabId);
      await Promise.all(ids.map(async (tabId) => {
        await open(tabId, page);
        await until(async () => !(await stealthed.call("fingerprint_log", { tabId })).recording, 20_000, "the recording to end");
        const { pages, note } = await stealthed.call("fingerprint_log", { tabId });
        assert.strictEqual(pages.at(-1).scripts.find((s) => !s.generated && !s.in).checks["Navigator.webdriver"], 1);
        assert.match(note, /ended by itself/);
        if (tabs === 1) await searchAndSave(tabId, page);
        await stealthed.call("tabs_close", { tabId });
      }));
    }, tabs === 1 ? 10_000 : 20_000)); // GitHub's computer, with four processor threads, takes 9 for three at once
  }

  for (const page of ["/flood-workers", "/flood-calls"]) {
    test(`script_search and scripts_save: ${page}, which makes code without end, doesn't hold up the other sessions either`, (t) => besideOthers(t, async () => {
      const { tabId } = await stealthed.call("tabs_new");
      await open(tabId, page);
      await searchAndSave(tabId, page);
      await stealthed.call("tabs_close", { tabId });
    }));
  }

  test("a page with a lot of code of its own is searched in full, by two sessions at once, while a third records it", async () => {
    const { tabId } = await stealthed.call("fingerprint_log", { action: "start" });
    await open(tabId, "/app");
    const search = async (s) => {
      const { tabId: id } = await s.call("tabs_new");
      await s.call("navigation_go-to", { tabId: id, url: `${base}/app`, includeSnapshot: false });
      const found = await s.call("script_search", { tabId: id, query: "window.kept" });
      await s.call("tabs_close", { tabId: id });
      return found;
    };
    for (const { total, scriptsSearched } of await Promise.all([search(stealthed), search(plain)])) assert.ok(total === 1 && scriptsSearched > 12_000, `${total} in ${scriptsSearched}`);
    assert.strictEqual((await stealthed.call("script_search", { tabId, query: "window.kept" })).total, 1);
    const { recording, note } = await stealthed.call("fingerprint_log", { tabId });
    assert.ok(recording, note);
    await stealthed.call("tabs_close", { tabId });
  });

  test("lighthouse_audit runs", async () => {
    const { categories } = await stealthed.call("lighthouse_audit", { url: `${base}/` });
    for (const [name, score] of Object.entries(categories)) assert.ok(score > 0 || score.score > 0, `${name}: ${JSON.stringify(score)}`);
    assert.strictEqual(Object.keys(categories).length, 4);
  });

  test("console messages: the stealthed session is told why there are none, gets them back with off: true, and loses them again with stealth_apply", async () => {
    assert.match(await stealthed.text("o11y_get-console-messages"), /stealth_apply.*off/s);
    assert.ok(!/hello from the page/.test(await stealthed.text("o11y_get-console-messages")));
    const theirs = await plain.text("o11y_get-console-messages");
    assert.match(theirs, /hello from the page/);
    assert.ok(!/stealth_apply/.test(theirs));
    await stealthed.call("stealth_apply", { off: true });
    await stealthed.call("navigation_reload", { includeSnapshot: false });
    const back = await stealthed.text("o11y_get-console-messages");
    assert.match(back, /hello from the page/);
    assert.ok(!/stealth_apply/.test(back));
    assert.notDeepStrictEqual(await stealthed.inPage("consoleLeaks()"), {});
    assert.match((await stealthed.call("stealth_apply")).note, /^Reload what is open in main/);
    assert.deepStrictEqual(await stealthed.inPage("consoleLeaks()"), {});
  });

  test("a session that comes from a broker that restarted has the choice it made there, from its first page on", async () => {
    const back = session("back", { reconnect: true, stealth: false });
    await back.connect();
    await back.raw("navigation_go-to", { url: `${base}/`, includeSnapshot: false });
    assert.notDeepStrictEqual(await back.inPage("consoleLeaks()"), {}, "not the setting's, which is on");
  });

  test("Brave's messages look as the broker expects: those about watched calls were counted without being parsed", () => {
    assert.strictEqual(callsParsed, 0);
  });

  test("quiet mode never gave up", () => {
    assert.deepStrictEqual(logs.filter((l) => /quiet mode/.test(l)), []);
  });
});
