// network-tools.test.js — network_log, script_search and the networkMarker of
// interaction tools, against a throwaway Brave and a small site with a
// cross-site iframe, a worker, a WebSocket and an event stream. What the
// recorder sees is decided by Brave and Playwright, so nothing here is faked;
// test/network-recorder.test.js has the cases a real page can't produce on
// demand. SERIAL_FILES (scripts/run-tests.js) runs it on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createRequire } = require("node:module");
const { WebSocketServer } = require("ws");
const up = require("../src/broker/upstream-inproc.js");
const { launchTempBrave, braveAvailable } = require("./fixtures/temp-brave.js");
const networkLog = require("../src/own-tools/network-log.js");
const scriptSearch = require("../src/own-tools/script-search.js");
const { networkRecorder } = require("../src/network-recorder.js");

const z = createRequire(require.resolve("browser-devtools-mcp/package.json"))("zod");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const APP_JS = `
function signRequest(body) {
  return fetch("/api/signed", { method: "POST", body, headers: { "x-signature": "s1" } });
}
function buy() { return signRequest('{"sku":"B00TEST"}'); }
let socket;
function openSocket() {
  socket = new WebSocket("ws://" + location.host + "/ws");
  socket.onopen = () => socket.send("subscribe:prices");
}
openSocket();
new EventSource("/stream").addEventListener("tick", () => { window.ticks = (window.ticks || 0) + 1; });
eval("function fromEval() { return 'x-eval-header'; }");
new Worker("/worker.js");
`;

const SHOP = (framed) => `<!doctype html>
<script src="/app.js"></script><img src="/logo.png">
<button onclick="buy()">Buy</button><input id="q"><select id="s"><option>a</option></select>
<p>text</p> <script>const first = "x-inline-1";
const second = "x-inline-2";</script>
<iframe src="${framed}/frame"></iframe>`;

test.describe("network tools", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let site;
  let brave;
  let upstream;
  let ctx;
  let base;
  let framed; // the same server under another site's name

  test.before(async () => {
    site = http.createServer((req, res) => {
      const { pathname } = new URL(req.url, "http://x");
      const send = (type, body, headers = {}, status = 200) => { res.writeHead(status, { "content-type": type, ...headers }); res.end(body); };
      if (pathname === "/shop") return send("text/html", SHOP(framed), { "set-cookie": ["session=TOP-SECRET-VALUE; HttpOnly", "theme=dark"] });
      if (pathname === "/app.js") return send("text/javascript", APP_JS);
      if (pathname === "/worker.js") return send("text/javascript", "fetch('/api/from-worker'); const inWorker = 'x-worker-header';");
      if (pathname === "/frame") return send("text/html", `<p>FRAME-HTML</p><script src="/frame.js"></script>`);
      if (pathname === "/frame.js") return send("text/javascript", "function insideFrame() { fetch('/api/from-frame', { headers: { 'x-frame-header': '1' } }); } insideFrame();");
      if (pathname === "/api/signed") return send("application/json", JSON.stringify({ ok: true, price: "149.99-UNIQUE" }), { "x-served-by": "shop-7" });
      if (pathname === "/go") return send("text/html", "", { location: "/landed" }, 302);
      if (pathname === "/cors") return send("application/json", "{}", { "access-control-allow-origin": "*", "access-control-allow-headers": "x-cors" });
      if (pathname === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('event: tick\ndata: {"stock":3}\n\n');
        return undefined;
      }
      if (pathname === "/logo.png") return send("image/png", PNG);
      return send("application/json", "{}");
    });
    new WebSocketServer({ server: site }).on("connection", (s) => s.on("message", (m) => s.send(`ack:${m}`)));
    await new Promise((r) => site.listen(0, "0.0.0.0", r));
    base = `http://127.0.0.1:${site.address().port}`;
    framed = `http://localhost:${site.address().port}`;
    brave = await launchTempBrave({ label: "nettools" });
    upstream = await up.loadUpstream({ cdpUrl: brave.cdpUrl });
    ctx = await upstream.createContext("net:1");
    await ctx.page.goto(`${base}/shop`);
    await ctx.page.waitForFunction(() => window.ticks > 0);
    await until(async () => (await log({ text: "ack:" })).requests.length > 0, "the socket's answer");
    await until(async () => (await log({ urlFilter: "/api/from-" })).requests.filter((r) => r.status).length === 2, "the frame's and the worker's request");
  });
  test.after(async () => {
    if (ctx) await ctx.close();
    if (brave) await brave.close();
    if (site) {
      const closed = new Promise((r) => site.close(r));
      site.closeAllConnections();
      await Promise.race([closed, new Promise((r) => setTimeout(r, 2000).unref())]); // a socket ws upgraded is not the server's to close
    }
  });

  async function until(cond, what, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await cond())) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  const own = async (tool, args, options) => {
    const r = await tool.handler(args, { page: ctx.page, ...options });
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const log = (args = {}) => own(networkLog, args);
  const search = (args, options) => own(scriptSearch, args, options);
  const call = (name, args) => {
    const entry = upstream.tools.find((e) => e.name === name);
    return upstream.execute(ctx, entry.tool, z.object(entry.inputShape).parse(args));
  };
  const one = async (args) => {
    const { requests } = await log(args);
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    return requests[0];
  };
  const pathsOf = (r) => r.requests.map((e) => new URL(e.url).pathname);

  test("a click's networkMarker gives only what the click sent, and the function that sent it", async () => {
    const { networkMarker } = await call("interaction_click", { selector: "button" });
    assert.ok(Number.isInteger(networkMarker), `networkMarker is ${networkMarker}`);
    await until(async () => (await log({ since: networkMarker })).requests.some((r) => r.status), "the click's request");
    const after = await log({ since: networkMarker });
    assert.deepStrictEqual(pathsOf(after), ["/api/signed"]);
    const [r] = after.requests;
    assert.deepStrictEqual([r.method, r.type, r.status], ["POST", "fetch", 200]);
    assert.match(r.from, /^signRequest app\.js:3:\d+ < buy app\.js:5:\d+ < onclick /);
    assert.ok(after.marker > networkMarker);
    assert.deepStrictEqual((await log({ since: after.marker })).requests, []);
  });

  test("every interaction tool and execute give the marker too; reading tools don't", async () => {
    const args = {
      "click": { selector: "#q" }, "drag": { sourceSelector: "#q", targetSelector: "#s" }, "fill": { selector: "#q", value: "x" }, "hover": { selector: "#q" }, "press-key": { key: "Tab" },
      "resize-viewport": { width: 900, height: 700 }, "resize-window": { width: 1000, height: 800 }, "scroll": { mode: "top" }, "select": { selector: "#s", value: "a" },
    };
    const names = upstream.tools.map((e) => e.tool.name()).filter((n) => n.startsWith("interaction_"));
    assert.deepStrictEqual(names.sort(), Object.keys(args).map((n) => `interaction_${n}`));
    for (const name of names) assert.ok(Number.isInteger((await call(name, args[name.slice(12)])).networkMarker), name);
    const script = await call("execute", { code: "return 1;" });
    assert.strictEqual(Object.keys(script)[0], "networkMarker", "first, because the end of a long result is cut");
    assert.ok(!("networkMarker" in (await call("content_get-as-text", {}))));
  });

  test("one request in full: headers as sent, both bodies, the call stack, and cookies by name only", async () => {
    await ctx.page.click("button");
    await until(async () => (await log({ urlFilter: "/api/signed$" })).requests.every((r) => r.ms !== undefined), "the response");
    const { id } = (await log({ urlFilter: "/api/signed$" })).requests.at(-1);
    const result = await networkLog.handler({ id }, { page: ctx.page });
    const text = result.content[0].text;
    const r = JSON.parse(text);
    assert.strictEqual(r.requestHeaders["x-signature"], "s1");
    assert.ok(Object.keys(r.requestHeaders).some((h) => /^sec-fetch-mode$/i.test(h)), "headers Brave added are there");
    assert.strictEqual(r.requestBody, '{"sku":"B00TEST"}');
    assert.match(r.responseBody, /149\.99-UNIQUE/);
    assert.strictEqual(r.responseHeaders["x-served-by"], "shop-7");
    assert.deepStrictEqual(r.cookiesSent.sort(), ["session", "theme"]);
    assert.ok(r.stack.length >= 3 && r.stack[0].startsWith("signRequest "), JSON.stringify(r.stack));
    assert.doesNotMatch(text, /TOP-SECRET-VALUE/);
  });

  test("no cookie value anywhere: lists, details and searches", async () => {
    const everything = await log({ types: ["document", "script", "image", "fetch", "xhr", "websocket", "eventsource", "other"], limit: 500 });
    assert.ok(everything.requests.length > 6);
    assert.doesNotMatch(JSON.stringify(everything), /TOP-SECRET-VALUE/);
    for (const { id } of everything.requests) {
      const r = await networkLog.handler({ id }, { page: ctx.page });
      assert.doesNotMatch(r.content[0].text, /TOP-SECRET-VALUE/, `request ${id}`);
    }
    assert.deepStrictEqual((await log({ text: "TOP-SECRET-VALUE" })).requests, []);
    assert.ok((await log({ text: "theme" })).requests.some((r) => r.foundIn.includes("cookie name")));
  });

  test("text finds a value in a response body, a request body and a header", async () => {
    await ctx.page.click("button");
    await until(async () => (await log({ text: "149.99-unique" })).requests.length > 0, "the response body");
    assert.match((await log({ text: "149.99-unique" })).requests.at(-1).foundIn, /^response body: .*149\.99-UNIQUE/);
    assert.match((await log({ text: "B00TEST" })).requests.at(-1).foundIn, /^request body: /);
    assert.match((await log({ text: "shop-7" })).requests.at(-1).foundIn, /^response header x-served-by/);
    const { marker } = await log();
    await ctx.page.evaluate(() => fetch("/api/x", { headers: { "x-long": `${"a".repeat(1000)}DEEP-IN${"b".repeat(1000)}` } }));
    await until(async () => (await log({ since: marker, text: "deep-in" })).requests.length === 1, "the header");
    assert.match((await one({ since: marker, text: "deep-in" })).foundIn, /^request header x-long: …a+DEEP-INb+…$/);
  });

  test("a cross-site iframe's and a worker's requests are in the log", async () => {
    const r = await log({ urlFilter: "/api/from-" });
    assert.deepStrictEqual(pathsOf(r).sort(), ["/api/from-frame", "/api/from-worker"]);
    assert.match(r.requests.find((e) => /frame/.test(e.url)).from, /^insideFrame frame\.js:1:/);
  });

  test("WebSocket messages both ways, and event-stream messages", async () => {
    const ws = await one({ types: ["websocket"] });
    const socket = await log({ id: ws.id });
    assert.deepStrictEqual(socket.messages.map((m) => [m.direction, m.data]), [["sent", "subscribe:prices"], ["received", "ack:subscribe:prices"]]);
    assert.match(ws.from, /^openSocket app\.js:/);
    assert.deepStrictEqual(socket.cookiesSent.sort(), ["session", "theme"]);
    const stream = await one({ types: ["eventsource"] });
    const events = await log({ id: stream.id });
    assert.deepStrictEqual(events.messages.map((m) => [m.direction, m.event, m.data]), [["received", "tick", '{"stock":3}']]);
  });

  test("a socket's messages can be picked by `since` and `text`; what doesn't fit is counted", async () => {
    const { id } = await one({ types: ["websocket"] });
    const { marker } = await log();
    await ctx.page.evaluate(() => { for (let i = 0; i < 60; i++) socket.send(`fill-${i} ${"z".repeat(900)}`); });
    await until(async () => (await log({ id, since: marker, text: "ack:fill-59" })).messages?.length === 1, "the last answer");
    const all = await log({ id, since: marker });
    assert.strictEqual(all.messages.length + all.earlierMessages, 120);
    assert.ok(all.messages.every((m) => /fill-/.test(m.data)));
    assert.deepStrictEqual((await log({ id, since: marker, text: "FILL-3 " })).messages.map((m) => m.direction), ["sent", "received"]);
  });

  test("a message on a socket opened before the marker counts as new", async () => {
    const { networkMarker } = await call("execute", { code: "await page.evaluate(() => socket.send('unsubscribe'));" });
    await until(async () => (await log({ since: networkMarker, text: "ack:unsubscribe" })).requests.length === 1, "the answer");
    const r = await one({ since: networkMarker });
    assert.deepStrictEqual([r.type, r.newMessages], ["websocket", 2]);
  });

  test("a redirect is two requests, each with its own status", async () => {
    const { marker } = await log();
    await ctx.page.evaluate(() => fetch("/go"));
    await until(async () => (await log({ since: marker })).requests.length === 2, "both hops");
    await until(async () => (await log({ since: marker })).requests.every((r) => r.ms !== undefined), "both responses");
    const { requests } = await log({ since: marker });
    assert.deepStrictEqual(requests.map((r) => [new URL(r.url).pathname, r.status]), [["/go", 302], ["/landed", 200]]);
    assert.strictEqual((await log({ id: requests[0].id })).noResponseBody, "a redirect");
    assert.ok(!("bodiesNotRead" in (await log({ since: marker, text: "nowhere" }))));
  });

  test("the page of a cross-site iframe can be read and searched", async () => {
    const found = await one({ text: "FRAME-HTML" });
    assert.match(found.url, /\/frame$/);
    assert.match((await log({ id: found.id })).responseBody, /FRAME-HTML/);
  });

  test("a file that isn't text is named, not returned; a preflight has a type of its own", async () => {
    const image = await one({ types: ["image"] });
    assert.strictEqual((await log({ id: image.id })).noResponseBody, `not text: image/png, ${PNG.length} bytes`);
    const { marker } = await log();
    await ctx.page.evaluate((url) => fetch(url, { headers: { "x-cors": "1" } }), `${framed}/cors`);
    await until(async () => (await log({ since: marker, types: ["preflight"] })).requests.length === 1, "the preflight");
    assert.deepStrictEqual((await log({ since: marker })).leftOut, { preflight: 1 });
  });

  test("a request body the browser's event leaves out (a Blob, a file) is shown and searched, and named when it is gone", async () => {
    const other = await upstream.createContext("net:3");
    try {
      const ask = async (args) => JSON.parse((await networkLog.handler(args, { page: other.page })).content[0].text);
      await other.page.goto(`${base}/landed`);
      const { marker } = await ask({});
      await other.page.evaluate(async () => {
        const form = new FormData();
        form.append("file", new File(["IN-A-FILE"], "a.txt"));
        await fetch("/api/form", { method: "POST", body: form });
        await fetch("/api/blob", { method: "POST", body: new Blob(["IN-A-BLOB"]) });
        const upload = new FormData();
        upload.append("title", "BESIDE-A-PICTURE");
        upload.append("file", new File([new Uint8Array([0x89, 0x50, 0, 1, 2, 0xff, 0xfe])], "a.png"));
        await fetch("/api/upload", { method: "POST", body: upload });
      });
      for (const [text, path] of [["in-a-file", "/api/form"], ["in-a-blob", "/api/blob"], ["beside-a-picture", "/api/upload"]]) {
        const found = await ask({ since: marker, text });
        assert.deepStrictEqual(pathsOf(found), [path]);
        assert.match(found.requests[0].foundIn, /^request body: /);
        assert.ok((await ask({ id: found.requests[0].id })).requestBody.toLowerCase().includes(text));
      }
      const { id } = (await ask({ urlFilter: "/api/blob$" })).requests[0];
      await other.page.goto("about:blank");
      assert.ok((await ask({ id })).noRequestBody);
      assert.match((await ask({ since: marker, urlFilter: "/api/blob$", text: "in-a-blob" })).bodiesNotRead, /^1 /);
    } finally {
      await other.close();
    }
  });

  test("the list shows the latest when not all fit", async () => {
    const { marker } = await log();
    await ctx.page.evaluate(async () => {
      await Promise.all(Array.from({ length: 200 }, (_, i) => fetch(`/api/many?i=${i}&${"q".repeat(250)}`)));
    });
    await until(async () => (await log({ since: marker, limit: 1 })).matching === 200, "all requests");
    const r = await log({ since: marker, limit: 500 });
    assert.ok(r.requests.length < 200 && JSON.stringify(r).length < 31_000);
    assert.strictEqual(r.shown, `the latest ${r.requests.length}`);
    assert.ok(r.requests.at(-1).id > r.requests[0].id);
  });

  test("a request that failed says why", async () => {
    const { marker } = await log();
    await ctx.page.evaluate(() => fetch("http://127.0.0.1:1/").catch(() => {}));
    await until(async () => (await log({ since: marker })).requests[0]?.error, "the failure");
    assert.match((await one({ since: marker })).error, /ERR_/);
  });

  test("a response that is still arriving is named as such", async () => {
    const { marker } = await log();
    await ctx.page.evaluate(() => { fetch("/stream"); });
    await until(async () => (await log({ since: marker })).requests[0]?.status, "the headers");
    const { id } = await one({ since: marker });
    assert.strictEqual((await log({ id })).noResponseBody, "still loading");
    assert.match((await log({ since: marker, text: "nowhere" })).bodiesNotRead, /^1 /);
  });

  test("a body that went away with its worker is named and counted as such", async () => {
    const { marker } = await log();
    await ctx.page.evaluate(() => {
      window.extra = new Worker(URL.createObjectURL(new Blob([`fetch("${location.origin}/api/from-a-worker")`])));
    });
    await until(async () => (await log({ since: marker, urlFilter: "from-a-worker" })).requests[0]?.ms !== undefined, "the worker's request");
    const { id } = await one({ since: marker, urlFilter: "from-a-worker" });
    assert.ok((await log({ id })).responseBody);
    await ctx.page.evaluate(() => window.extra.terminate());
    await until(async () => !(await log({ id })).responseBody, "its end");
    assert.match((await log({ id })).noResponseBody, /worker/);
    assert.match((await log({ since: marker, urlFilter: "from-a-worker", text: "nowhere" })).bodiesNotRead, /^1 /);
  });

  test("script_search: a worker that ended is not counted as unsearched", async () => {
    const { page } = ctx;
    const sessions = networkRecorder(page).manager._sessions;
    const before = sessions.size;
    await page.evaluate(() => { window.extra = new Worker(URL.createObjectURL(new Blob(["'idle'"]))); });
    await until(() => sessions.size > before, "the worker");
    await page.evaluate(() => window.extra.terminate());
    await until(() => [...sessions.keys()].at(-1)._closed, "its end");
    assert.ok(!("notSearched" in (await search({ query: "x-signature" }))));
  });

  test("script_search: a frame stuck in a loop is given up on and counted, and found by a second try", async () => {
    const frame = ctx.page.frames().find((f) => f.url().endsWith("/frame"));
    await frame.evaluate(() => { window.many = Array.from({ length: 200 }, (_, i) => eval(`(function () { return "x-many-${i}"; })`)); });
    const many = await search({ query: "return \"x-many-\\d", regex: true });
    assert.ok(many.total >= 200, JSON.stringify(many.total));
    await frame.evaluate(() => { setTimeout(() => { for (const end = Date.now() + 1500; Date.now() < end;); }, 10); });
    await new Promise((r) => setTimeout(r, 100));
    const first = await search({ query: "x-signature|x-frame-header", regex: true, urlFilter: "(app|frame)\\.js$" }, { waitMs: 300 });
    assert.deepStrictEqual(first.matches.map((m) => new URL(m.url).pathname), ["/app.js"]);
    assert.match(first.notSearched, /^1 of /);
    const again = await search({ query: "return \"x-many-\\d", regex: true }); // the first search of the frame still has to end
    assert.deepStrictEqual([again.total, "notSearched" in again], [many.total, false]);
  });

  test("script_search: a page behind a dialog is named as such", async () => {
    let dialog;
    ctx.page.once("dialog", (d) => { dialog = d; });
    await ctx.page.evaluate(() => { setTimeout(() => alert("hi"), 10); });
    await until(() => dialog, "the dialog");
    try {
      const r = await search({ query: "x-signature" }, { waitMs: 300 });
      assert.match(r.notSearched, /dialog/);
    } finally {
      await dialog.accept();
    }
    assert.strictEqual((await search({ query: "x-signature" })).matches.length, 1);
  });

  test("script_search: two searches at once both find everything", async () => {
    const alone = (await search({ query: "function" })).total;
    for (const wait of [0, 2, 5, 10]) {
      const first = search({ query: "function" });
      await new Promise((r) => setTimeout(r, wait));
      assert.deepStrictEqual([(await search({ query: "function" })).total, (await first).total], [alone, alone], `${wait} ms apart`);
    }
  });

  test("script_search: where in the page an inline script's match is", async () => {
    const lines = SHOP(framed).split("\n");
    for (const name of ["x-inline-1", "x-inline-2"]) {
      const line = lines.findIndex((l) => l.includes(name));
      assert.deepStrictEqual((await search({ query: name })).matches.map((m) => m.at), [`${line + 1}:${lines[line].indexOf(name) + 1}`]);
    }
  });

  test("script_search: a world of its own, where extensions and Playwright run code, is not searched", async () => {
    const { page } = ctx;
    const [session] = networkRecorder(page).manager._sessions.keys();
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "other" });
    await session.send("Runtime.evaluate", { contextId: executionContextId, expression: "globalThis.kept = function () { return 'x-other-world'; }" });
    await page.evaluate("globalThis.kept = function () { return 'x-page-world'; }");
    assert.deepStrictEqual([(await search({ query: "x-page-world" })).total, (await search({ query: "x-other-world" })).total], [1, 0]);
  });

  test("script_search: a script's sixth match is only counted; an empty match is none", async () => {
    await ctx.page.addScriptTag({ content: "/* six six six six six six */" });
    const six = await search({ query: "six", caseSensitive: true });
    assert.deepStrictEqual([six.total, six.matches.length], [6, 5]);
    assert.match(six.shown, /^5 /);
    assert.strictEqual((await search({ query: "~*", regex: true, urlFilter: "app\\.js$" })).total, 0);
  });

  test("static files are left out unless asked for, and counted", async () => {
    const r = await log({ limit: 500 });
    assert.ok(!pathsOf(r).includes("/logo.png") && r.leftOut.image >= 1 && r.leftOut.script >= 1, JSON.stringify(r.leftOut));
    assert.ok(pathsOf(await log({ types: ["image"] })).includes("/logo.png"));
  });

  test("a page opened again in the same tab is recorded, and an old marker still works", async () => {
    const other = await upstream.createContext("net:2");
    try {
      const { marker } = await log();
      await other.page.close();
      const entry = upstream.tools.find((e) => e.name === "navigation_go-to");
      await upstream.execute(other, entry.tool, z.object(entry.inputShape).parse({ url: `${base}/landed`, includeSnapshot: false }));
      const r = JSON.parse((await networkLog.handler({ since: marker, types: ["document"] }, { page: other.page })).content[0].text);
      assert.deepStrictEqual(pathsOf(r), ["/landed"]);
    } finally {
      await other.close();
    }
  });

  test("script_search: a header name in the page's script, with where it is", async () => {
    const r = await search({ query: "X-Signature" });
    assert.strictEqual(r.matches.length, 1, JSON.stringify(r));
    assert.match(r.matches[0].url, /\/app\.js$/);
    assert.match(r.matches[0].at, /^3:\d+$/);
    assert.match(r.matches[0].text, /headers: \{ "x-signature": "s1" \}/);
  });

  test("script_search: code from eval, a cross-site iframe and a worker", async () => {
    assert.strictEqual((await search({ query: "x-eval-header" })).matches.length, 2, "the eval's own code and the string in app.js");
    assert.match((await search({ query: "x-frame-header" })).matches[0].url, /localhost:\d+\/frame\.js$/);
    assert.match((await search({ query: "x-worker-header" })).matches[0].url, /\/worker\.js$/);
  });

  test("script_search: regex, case, urlFilter; a miss says what it does not prove", async () => {
    assert.strictEqual((await search({ query: "x-\\w+-header", regex: true, urlFilter: "frame\\.js$" })).matches.length, 1);
    assert.strictEqual((await search({ query: "X-Signature", caseSensitive: true })).matches.length, 0);
    const miss = await search({ query: "no-such-thing-here" });
    assert.ok(miss.scriptsSearched >= 4, JSON.stringify(miss));
    assert.match(miss.note, /network_log/);
  });

  test("script_search: a page full of debugger statements is not stopped, and the debugger is off afterwards", async () => {
    const [session] = networkRecorder(ctx.page).manager._sessions.keys();
    const { send } = session;
    const sent = [];
    session.send = function (method, params) { sent.push(method); return send.call(this, method, params); };
    try {
      await ctx.page.evaluate(() => { window.trap = setInterval(() => { debugger; window.trapped = (window.trapped || 0) + 1; }, 1); }); // eslint-disable-line no-debugger
      await search({ query: "buy" });
    } finally {
      delete session.send;
      await ctx.page.evaluate(() => clearInterval(window.trap));
    }
    const debug = sent.filter((m) => /^Debugger\.(?!searchInContent|resume)/.test(m));
    assert.deepStrictEqual(debug, ["Debugger.enable", "Debugger.setSkipAllPauses", "Debugger.disable"]);
    assert.ok(await ctx.page.evaluate(() => window.trapped > 0));
  });
});
