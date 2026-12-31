// site-report.test.js — site_report: what a page's traffic proves, what it only
// suggests, and what it must not claim. The first part feeds events to the real
// recorder; the second asks a throwaway Brave for the parts only a browser
// decides (which request belongs to which page, what a script leaves on it).
// SERIAL_FILES (scripts/run-tests.js) runs it on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const siteReport = require("../src/own-tools/site-report.js");
const rules = require("../src/own-tools/_site-rules.js");
const { networkRecorder } = require("../src/network-recorder.js");
const { launchTempBrave, braveAvailable } = require("./fixtures/temp-brave.js");
const up = require("../src/broker/upstream-inproc.js");

const { routeOf, siteOf } = siteReport;

/** A tab with nothing in it yet: open() goes to a page, get() is a request of that page. */
function fakeTab({ cookies = [], seen = {}, evaluate } = {}) {
  const manager = { _sessions: new Map(), addSession() {} };
  const session = new EventEmitter();
  manager._sessions.set(session, {});
  let url = "about:blank";
  let documentId;
  let n = 0;
  const opened = [];
  const page = {
    url: () => url,
    evaluate: evaluate || (async () => ({ dom: [], globals: [], props: [], urls: [], ...seen })),
    context: () => ({ cookies: async (of) => (opened.includes(of) ? cookies.map((name) => ({ name, value: "COOKIE-SECRET" })) : assert.fail(`asked for the cookies of ${of}`)) }),
    _connection: { toImpl: () => ({ delegate: { _networkManager: manager }, mainFrame: () => ({ _id: "main", _currentDocument: { documentId }, url: () => url }) }) },
  };
  networkRecorder(page);
  const get = (to, { type = "Script", from = url, loader = documentId, frameId, status = 200, headers = {}, request = {}, mimeType = "application/json", error } = {}) => {
    const requestId = type === "Document" ? loader : `r${++n}`;
    session.emit("Network.requestWillBeSent", { requestId, loaderId: loader, frameId, type, documentURL: from, initiator: { type: "script" }, request: { url: to, method: "GET", headers: {}, ...request } });
    if (error) session.emit("Network.loadingFailed", { requestId, errorText: error });
    else session.emit("Network.responseReceived", { requestId, response: { status, mimeType, headers } });
  };
  const go = (to, loaderId) => {
    url = to;
    opened.push(to);
    documentId = loaderId;
    session.emit("Page.frameNavigated", { frame: { id: "main", loaderId, url: to } });
  };
  const open = (to, response = {}) => {
    const loader = `doc${++n}`;
    get(to, { type: "Document", loader, frameId: "main", from: to, ...response });
    go(to, loader);
  };
  const socket = (to, Origin) => {
    const requestId = `r${++n}`;
    session.emit("Network.webSocketCreated", { requestId, url: to });
    session.emit("Network.webSocketWillSendHandshakeRequest", { requestId, request: { headers: { Origin } } });
    session.emit("Network.webSocketHandshakeResponseReceived", { requestId, response: { status: 101, headers: {} } });
    return requestId;
  };
  const message = (requestId, payloadData) => session.emit("Network.webSocketFrameReceived", { requestId, response: { opcode: 1, payloadData } });
  return { page, get, open, go, socket, message, api: (to, more) => get(to, { type: "Fetch", ...more }) };
}
async function report(page, options) {
  const r = await siteReport.handler({}, { page, ...options });
  assert.ok(!r.isError, r.content[0].text);
  return JSON.parse(r.content[0].text);
}
const names = (findings) => findings.map((f) => f.name);
const finding = (r, section, name) => r[section].find((f) => f.name === name) || assert.fail(`no ${name} in ${JSON.stringify(r[section])}`);

test("a vendor's own file proves it; its cookie alone only suggests it", async () => {
  const loaded = fakeTab({ cookies: ["_px3", "_pxvid", "cart"] });
  loaded.open("https://www.shop.com/");
  loaded.get("https://client.px-cloud.net/PXabc12345/main.min.js?t=1");
  const sure = finding(await report(loaded.page), "botProtection", "PerimeterX (HUMAN)");
  assert.strictEqual(sure.certainty, "sure");
  assert.deepStrictEqual(sure.evidence, ["request: client.px-cloud.net/PXabc12345/main.min.js", "cookies: _px3, _pxvid"]);

  const left = fakeTab({ cookies: ["_px3"] }); // it may be from a visit months ago
  left.open("https://www.shop.com/");
  assert.deepStrictEqual(finding(await report(left.page), "botProtection", "PerimeterX (HUMAN)"), { name: "PerimeterX (HUMAN)", what: "bot blocking", certainty: "likely", evidence: ["cookie: _px3"] });
});

test("Akamai's sensor post is known by its body, because its address is random, and is no API of the site", async () => {
  const { page, open, api } = fakeTab();
  open("https://www.shop.com/");
  api("https://www.shop.com/9aKZwGk/YwpaL/PQ44", { request: { method: "POST", hasPostData: true, postData: '{"sensor_data":"3;0;1;SENSOR-SECRET"}' } });
  api("https://www.shop.com/api/cart");
  const r = await report(page);
  assert.strictEqual(finding(r, "botProtection", "Akamai Bot Manager").certainty, "sure");
  assert.deepStrictEqual(r.apis.map((a) => a.route), ["GET www.shop.com/api/cart"]);
  assert.doesNotMatch(JSON.stringify(r), /SENSOR-SECRET/);
});

test("Kasada's request headers are a sign, and the call that carries them stays in the API list", async () => {
  const { page, open, api } = fakeTab();
  open("https://www.shop.com/");
  api("https://api.shop.com/checkout", { request: { headers: { "x-kpsdk-ct": "TOKEN-SECRET" } } });
  const r = await report(page);
  assert.deepStrictEqual(finding(r, "botProtection", "Kasada").evidence, ["request header: x-kpsdk-ct"]);
  assert.deepStrictEqual(r.apis.map((a) => a.route), ["GET api.shop.com/checkout"]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

test("a page that was blocked says so: its status, and the challenge", async () => {
  const { page, open } = fakeTab();
  open("https://www.shop.com/", { status: 403, headers: { "Cf-Mitigated": "challenge", Server: "cloudflare" } });
  const r = await report(page);
  assert.strictEqual(r.status, 403);
  assert.deepStrictEqual(finding(r, "botProtection", "Cloudflare bot checks").evidence, ["response header of www.shop.com: cf-mitigated: challenge"]);
  assert.deepStrictEqual(names(r.hosting), ["Cloudflare"]);
  assert.match(r.notes.join(" "), /answered 403.*blocked/);
});

test("signs that name the wrong product: each is left out or only likely", async () => {
  const all = async (fill) => { const tab = fakeTab(); tab.open("https://www.shop.com/"); fill(tab); const r = await report(tab.page); return Object.keys(rules).flatMap((s) => r[s].map((f) => [f.name, f.certainty])); };
  const url = (u) => all((t) => t.get(`https://${u}`));
  const header = (headers) => all((t) => t.open("https://www.shop.com/", { headers }));
  assert.deepStrictEqual(await url("challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/x"), [], "Turnstile's own, on any site");
  assert.deepStrictEqual(await url("connect.facebook.net/en_US/sdk.js"), [], "Facebook Login");
  assert.deepStrictEqual(await url("www.shop.com/checkout/init.js"), [], "eight letters are no PerimeterX id");
  assert.deepStrictEqual(await header({ via: "1.1 varnish", "x-served-by": "cache-abc-1" }), [["Fastly", "sure"], ["Varnish", "likely"]]);
  assert.deepStrictEqual(await header({ server: "Apache-Coyote/1.1" }), [], "Tomcat");
  assert.deepStrictEqual(await header({ "x-amz-request-id": "1" }), [["Amazon Web Services", "likely"]], "MinIO and others send it too");
  assert.deepStrictEqual(await all((t) => t.api("https://www.shop.com/api", { request: { method: "POST", hasPostData: true, postData: '{"sensor_data":[1,2]}' } })), []);
});

test("the hosting is that of the site, not of the files it takes from others", async () => {
  const { page, open, get, api } = fakeTab();
  open("https://www.shop.com/", { headers: { "x-vercel-id": "iad1::abc" }, request: { headers: { Referer: "https://www.google.com/" } } });
  assert.deepStrictEqual((await report(page)).hosting, [{ name: "Vercel", what: "host", certainty: "sure", evidence: ["response header of www.shop.com: x-vercel-id"] }], "the site before this one does not embed it");
  get("https://cdnjs.cloudflare.com/lib.js", { headers: { "cf-ray": "1", server: "cloudflare" } });
  assert.deepStrictEqual(names((await report(page)).hosting), ["Vercel"]);
  api("https://api.shop.com/x", { headers: { "x-amzn-requestid": "1" } });
  assert.deepStrictEqual(finding(await report(page), "hosting", "Amazon Web Services").evidence, ["response header of api.shop.com/x: x-amzn-requestid"], "which part of the site it is");
  get("https://www.shop.com/blog", { type: "Document", from: "https://www.shop.com/blog", loader: "f", headers: { "x-powered-by": "WP Engine" }, request: { headers: { Referer: "https://www.shop.com/" } } });
  assert.deepStrictEqual(finding(await report(page), "hosting", "WP Engine").evidence, ["response header of www.shop.com/blog: x-powered-by: WP Engine"], "an iframe of the site, not the page");
});

test("a weak sign makes a finding likely, and is left out next to a sure one", async () => {
  const weak = fakeTab();
  weak.open("https://www.shop.com/", { headers: { "server-timing": "cdn-cache; desc=HIT" } });
  assert.deepStrictEqual(finding(await report(weak.page), "hosting", "Akamai"), { name: "Akamai", what: "CDN", certainty: "likely", evidence: ["response header of www.shop.com: server-timing: cdn-cache; desc="] });
  const both = fakeTab({ seen: { globals: ["Shopify"] } });
  both.open("https://www.shop.com/", { headers: { "server-timing": "cdn-cache; desc=HIT", "akamai-grn": "0.1" } });
  both.get("https://cdn.shopify.com/x.js");
  const r = await report(both.page);
  assert.deepStrictEqual(finding(r, "hosting", "Akamai"), { name: "Akamai", what: "CDN", certainty: "sure", evidence: ["response header of www.shop.com: akamai-grn"] });
  assert.deepStrictEqual(finding(r, "builtWith", "Shopify").evidence, ["in the page: window.Shopify"]);
  assert.strictEqual(r.otherHosts, undefined, "a host a weak sign names is known too");
});

test("the page before this one is not in the report, nor what it still sent while the new one loaded", async () => {
  const { page, open, get, api, go, socket } = fakeTab();
  open("https://www.old.com/");
  get("https://js.datadome.co/tags.js");
  api("https://www.old.com/api/old");
  api("https://www.old.com/api/old-worker", { loader: "" }); // a worker's request names no page
  get("https://www.new.com/", { type: "Document", loader: "new", from: "https://www.new.com/" });
  api("https://api.segment.io/v1/t", { request: { method: "POST" } }); // the old page, on its way out
  api("https://www.new.com/old-worker", { loader: "" });
  socket("wss://www.new.com/old-socket", "https://www.old.com");
  go("https://www.new.com/", "new");
  api("https://www.new.com/api/new");
  api("https://www.new.com/api/new-worker", { loader: "" });
  socket("wss://www.new.com/live", "https://www.new.com");
  const r = await report(page);
  assert.strictEqual(r.page, "https://www.new.com/");
  assert.deepStrictEqual([r.botProtection, r.services], [[], []]);
  assert.deepStrictEqual(r.apis.map((a) => a.route), ["GET www.new.com/api/new", "GET www.new.com/api/new-worker", "GET wss://www.new.com/live"]);
  assert.strictEqual(r.otherHosts, undefined);
});

test("a busy page before this one: what it still sent while this one loaded stays out, also when its own request is no longer kept", async () => {
  const { page, open, get, api, go } = fakeTab();
  open("https://www.old.com/");
  get("https://www.new.com/", { type: "Document", loader: "new", from: "https://www.new.com/" });
  get("https://js.datadome.co/tags.js");
  go("https://www.new.com/", "new");
  for (let i = 0; i < 995; i++) api("https://www.new.com/api/new"); // the log is full: only what came before this page is gone
  api("https://www.new.com/api/new", { loader: "" });
  for (let i = 0; i < 2; i++) api("https://www.new.com/api/new");
  assert.ok(!networkRecorder(page).requests.some((r) => r.url === "https://www.old.com/") && networkRecorder(page).requests.some((r) => /datadome/.test(r.url)), "the case this test is about");
  const r = await report(page);
  assert.deepStrictEqual([r.botProtection, r.apis.map((a) => [a.route, a.calls])], [[], [["GET www.new.com/api/new", 998]]]);
});

test("a page that navigates while it is looked at: the report is of the new page alone, or none", async () => {
  let looks = 0;
  const tab = fakeTab({ evaluate: async () => { if (looks++ < times) tab.open(`https://b${looks}.com/`, { status: 403, headers: { "cf-mitigated": "challenge" } }); return {}; } });
  let times = 1;
  tab.open("https://www.a.com/");
  const r = await report(tab.page);
  assert.deepStrictEqual([r.page, r.status, names(r.botProtection)], ["https://b1.com/", 403, ["Cloudflare bot checks"]]);
  times = Infinity;
  const never = await siteReport.handler({}, { page: tab.page });
  assert.ok(never.isError && /keeps navigating/.test(never.content[0].text), never.content[0].text);
});

test("after more requests than the log keeps, the page's own response is still there, and the note says what is not", async () => {
  const { page, open, api, socket } = fakeTab();
  open("https://www.old.com/");
  socket("wss://www.old.com/live", "https://www.old.com"); // an open one stays in the log
  open("https://www.shop.com/", { headers: { "x-vercel-id": "1" } });
  for (let i = 0; i < 60; i++) socket("wss://www.shop.com/many", "https://www.shop.com"); // more than are kept for being open
  for (let i = 0; i < 1100; i++) api("https://www.shop.com/api/tick");
  const r = await report(page);
  assert.deepStrictEqual([r.status, names(r.hosting), r.apis[0].route, /old/.test(JSON.stringify(r.apis))], [200, ["Vercel"], "GET www.shop.com/api/tick", false]);
  assert.match(r.notes.join(" "), /more than 1,000 requests/);
  assert.doesNotMatch(r.notes.join(" "), /before recording/);

  const chatty = fakeTab();
  chatty.open("https://www.shop.com/");
  const id = chatty.socket("wss://www.shop.com/live", "https://www.shop.com");
  for (let i = 0; i < 1100; i++) chatty.message(id, "tick");
  assert.doesNotMatch((await report(chatty.page)).notes.join(" "), /1,000/, "messages have a log of their own");
});

test("what another site was built with is not what this one was: its images and calls are no proof, scripts are", async () => {
  const { page, open, get, api } = fakeTab();
  open("https://www.shop.com/");
  get("https://blog.other.com/wp-content/uploads/a.png", { type: "Image" });
  get("https://cdn11.bigcommerce.com/a.png", { type: "Image" });
  api("https://api.other.com/graphql");
  get("https://cdn.other.com/graphql-tag.min.js");
  const r = await report(page);
  assert.deepStrictEqual(r.builtWith.map((f) => [f.name, f.certainty]).sort(), [["BigCommerce", "likely"], ["GraphQL", "likely"], ["WordPress", "likely"]]);
  get("https://cdn11.bigcommerce.com/theme.js");
  assert.strictEqual(finding(await report(page), "builtWith", "BigCommerce").certainty, "sure");

  const docs = fakeTab();
  docs.open("https://docs.site.com/en/graphql/overview");
  assert.deepStrictEqual((await report(docs.page)).builtWith, []);
});

test("what an iframe of another site loads is only a likely part of this one", async () => {
  const { page, open, get } = fakeTab();
  open("https://www.shop.com/");
  get("https://widget.com/_next/static/chunks/main.js", { from: "https://widget.com/embed", loader: "f1" });
  const inFrame = finding(await report(page), "builtWith", "Next.js");
  assert.deepStrictEqual([inFrame.certainty, inFrame.evidence], ["likely", ["request: widget.com/_next/static/chunks/main.js (in an iframe from widget.com)"]]);
  get("https://assets.shopcdn.net/web/_next/static/chunks/main.js"); // the page's own, on another domain
  const own = finding(await report(page), "builtWith", "Next.js");
  assert.deepStrictEqual([own.certainty, own.evidence], ["sure", ["request: assets.shopcdn.net/web/_next/static/chunks/main.js"]]);
  get("https://newassets.hcaptcha.com/box", { type: "Document", from: "https://newassets.hcaptcha.com/box", loader: "f2" });
  assert.strictEqual(finding(await report(page), "botProtection", "hCaptcha").certainty, "sure", "the iframe itself is what the page asked for");
});

test("an iframe in another site's iframe, and that iframe's socket, are not the page's either", async () => {
  const { page, open, get, api, socket } = fakeTab();
  open("https://www.shop.com/");
  get("https://geo.captcha-delivery.com/captcha/", { type: "Document", from: "https://geo.captcha-delivery.com/captcha/", loader: "f1", request: { headers: { Referer: "https://ad.com/" } } });
  assert.deepStrictEqual(finding(await report(page), "botProtection", "DataDome"), { name: "DataDome", what: "bot blocking", certainty: "likely", evidence: ["request: geo.captcha-delivery.com/captcha/ (in an iframe from ad.com)"] });
  socket("wss://live.ad.com/x", "https://ad.com");
  api("https://ad.com/bid", { from: "https://ad.com/", loader: "f0" });
  api("https://www.shop.com/api/cart");
  assert.deepStrictEqual((await report(page)).apis.map((a) => [a.route, a.iframe]), [["GET www.shop.com/api/cart", undefined], ["GET wss://live.ad.com/x", "ad.com"], ["GET ad.com/bid", "ad.com"]]);
});

test("the site's data is in the list also when a service holds it; other services' calls are only counted", async () => {
  const { page, open, api } = fakeTab();
  open("https://www.shop.com/");
  api("https://abc.supabase.co/rest/v1/products");
  api("https://x-dsn.algolia.net/1/indexes/items/query");
  api("https://api.stripe.com/v1/elements/sessions");
  api("https://api.stripe.com/v1/elements/sessions");
  const r = await report(page);
  assert.deepStrictEqual(r.apis.map((a) => a.route).sort(), ["GET abc.supabase.co/rest/v1/products", "GET x-dsn.algolia.net/{id}/indexes/items/query"]);
  assert.strictEqual(r.callsLeftOut, 2);

  const itself = fakeTab(); // a service's own site
  itself.open("https://www.paypal.com/");
  itself.api("https://www.paypal.com/api/balance");
  assert.deepStrictEqual((await report(itself.page)).apis.map((a) => a.route), ["GET www.paypal.com/api/balance"]);
});

test("names only: a parameter without a name is a value; every GraphQL operation of a batch is named", async () => {
  const { page, open, api, socket } = fakeTab();
  open("https://www.shop.com/");
  api("https://www.shop.com/api/x?eyJhbGci.TOKEN-SECRET&page=1&&a%20b=2&q=");
  api("https://www.shop.com/api/x?QUJDREVSECRET0hJSktMTU4=");
  api("https://www.shop.com/api/x?QUJDSECRET==");
  api("https://www.shop.com/api/x?SECRETDPEHPK3PXP====");
  const postData = JSON.stringify([{ operationName: "GetA", query: "query { a }" }, { operationName: "GetB", query: "query { b }" }]);
  api("https://www.shop.com/gql", { request: { method: "POST", hasPostData: true, postData } });
  api("https://www.shop.com/gql", { request: { method: "POST", headers: { "X-Apollo-Operation-Name": "GetC" } } });
  api("https://www.shop.com/gql?operationName=GetD");
  api("https://www.shop.com/gql?operationName=any%20text%20SECRET", { request: { headers: { "x-apollo-operation-name": "SECRET text" } } });
  for (let i = 0; i < 30; i++) api(`https://www.shop.com/many?${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${i > 25 ? "x" : ""}=1`);
  const r = await report(page);
  const route = (name) => r.apis.find((a) => a.route === name) || assert.fail(`no ${name} in ${JSON.stringify(r.apis)}`);
  assert.deepStrictEqual(route("GET www.shop.com/api/x").params, ["(no name)", "page", "a b", "q"]);
  assert.deepStrictEqual([route("POST www.shop.com/gql").operations, route("GET www.shop.com/gql").operations], [["GetA", "GetB", "GetC"], ["GetD"]]);
  assert.deepStrictEqual([route("GET www.shop.com/many").params.length, route("GET www.shop.com/many").params.at(-1)], [13, "…"]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

test("servers no rule knows are counted, the busiest first, 30 of them", async () => {
  const { page, open, get } = fakeTab({ seen: { urls: ["https://h0.net/a.js", "https://h0.net/a.js?again"] } });
  open("https://www.shop.com/");
  for (let i = 0; i < 33; i++) get(`https://h${i}.net/a.js`); // the page lists the first of them too
  get("https://h32.net/b.js");
  for (let i = 0; i < 5; i++) get("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.js"); // the browser's own, as when it shows a PDF
  const r = await report(page);
  assert.deepStrictEqual([Object.keys(r.otherHosts).length, Object.entries(r.otherHosts)[0], r.otherHostsNotShown], [30, ["h32.net", 2], 3]);
  assert.strictEqual(r.otherHosts["h0.net"], 1);
});

test("a request the browser blocked still tells what the site uses", async () => {
  const { page, open, get } = fakeTab();
  open("https://www.shop.com/");
  get("https://www.google-analytics.com/analytics.js", { error: "net::ERR_BLOCKED_BY_CLIENT" });
  assert.deepStrictEqual(finding(await report(page), "services", "Google Analytics").evidence, ["request: www.google-analytics.com/analytics.js (blocked by the browser)"]);
});

test("API calls are grouped by route, with their parameter names, statuses and GraphQL operations", async () => {
  const { page, open, api, get } = fakeTab();
  open("https://www.shop.com/");
  api("https://www.shop.com/api/v2/products/123456?store=STORE-SECRET&zip=1");
  api("https://www.shop.com/api/v2/products/987654?store=2", { status: 404 });
  api("https://www.shop.com/api/v2/products/555555", { error: "net::ERR_FAILED" });
  for (const op of ["GetCart", "GetPrice", "GetCart"]) api("https://www.shop.com/graphql", { request: { method: "POST", hasPostData: true, postData: JSON.stringify({ operationName: op, variables: { a: "VARIABLE-SECRET" }, query: "query { x }" }) } });
  for (let i = 0; i < 4; i++) api("https://edge.other.net/telemetry");
  api("https://js.stripe.com/v3/info");
  get("https://www.shop.com/clip.m4s", { type: "Fetch", mimeType: "video/mp4" });
  get("https://www.shop.com/app.js", { mimeType: "text/javascript" });
  const r = await report(page);
  const { requests } = networkRecorder(page);
  assert.deepStrictEqual(r.apis, [
    { route: "GET www.shop.com/api/v2/products/{id}", calls: 3, status: [200, 404, "failed"], params: ["store", "zip"], example: "/api/v2/products/555555", id: requests.find((q) => q.url.endsWith("555555")).id },
    { route: "POST www.shop.com/graphql", calls: 3, status: [200], operations: ["GetCart", "GetPrice"], id: requests.filter((q) => q.url.endsWith("/graphql")).at(-1).id },
    { route: "GET edge.other.net/telemetry", calls: 4, status: [200], id: requests.filter((q) => q.url.includes("edge.other")).at(-1).id },
  ], "the site's own come first");
  assert.deepStrictEqual(names(r.builtWith), ["GraphQL"]);
  assert.deepStrictEqual(names(r.services), ["Stripe"]);
  assert.deepStrictEqual(r.otherHosts, { "edge.other.net": 4 });
  assert.doesNotMatch(JSON.stringify(r), /SECRET/, "values are left out");
});

test("routeOf: ids go, names and versions stay", () => {
  for (const [path, route] of [
    ["/api/v2/products/123456", "/api/v2/products/{id}"],
    ["/users/5/orders/7", "/users/{id}/orders/{id}"],
    ["/api/2026-07/graphql.json", "/api/2026-07/graphql.json"],
    ["/orchestra/home/graphql/Location/26e4ca8c866334908ce825a5749f6aa1", "/orchestra/home/graphql/Location/{id}"],
    ["/content/asset_video_manifest/v1/69647f6b-5d6b-4934-b53c-01e6a8634453", "/content/asset_video_manifest/v1/{id}"],
    ["/dp/B0CHX1W1XY", "/dp/{id}"],
    ["/onsite/onsiteData1787855016612.json", "/onsite/{id}.json"],
    ["/nike.clickstream.service.web.dotcom.v2.Service/TrackEvent", "/nike.clickstream.service.web.dotcom.v2.Service/TrackEvent"],
    ["/on/demandware.store/Sites-gamestop-us-Site/default/Account-Header", "/on/demandware.store/Sites-gamestop-us-Site/default/Account-Header"],
    ["/redsky_aggregations/v1/web/store_location_v1", "/redsky_aggregations/v1/web/store_location_v1"],
    ["/api/v20240101/items", "/api/v20240101/items"],
    ["/forms/form1040/form1099", "/forms/form1040/form1099"],
    ["/commit/9f3ab2c1", "/commit/{id}"],
    ["/feedface", "/feedface"],
    ["/", "/"],
  ]) assert.strictEqual(routeOf(path), route);
});

test("siteOf: two names of one site, also under a country's second level", () => {
  for (const [a, b, same] of [
    ["www.shop.com", "api.shop.com", true], ["www.shop.co.uk", "api.shop.co.uk", true], ["www.shop.co.uk", "www.other.co.uk", false],
    ["www.shop.com.au", "other.com.au", false], ["shop.com", "myshop.com", false], ["127.0.0.1", "10.0.0.1", false], ["localhost", "localhost", true],
  ]) assert.strictEqual(siteOf(a) === siteOf(b), same, `${a} and ${b}`);
});

test("signs in the page itself: elements, globals, and what a framework leaves on its elements", async () => {
  const { page, open } = fakeTab({ seen: { dom: ["script#__NEXT_DATA__"], globals: ["Shopify"], props: ["__reactFiber$x1y2z3"] } });
  open("https://www.shop.com/");
  const r = await report(page);
  assert.deepStrictEqual(finding(r, "builtWith", "Next.js").evidence, ["in the page: script#__NEXT_DATA__"]);
  assert.deepStrictEqual(finding(r, "builtWith", "Shopify").evidence, ["in the page: window.Shopify"]);
  assert.deepStrictEqual(finding(r, "builtWith", "React").evidence, ["in the page: elements with __reactFiber$x1y2z3"]);
});

test("a page loaded before recording: files it lists itself are used, and the note says what is missing", async () => {
  const { page, go } = fakeTab({ seen: { urls: ["https://js.datadome.co/tags.js", "data:text/plain,x", "not a url"] } });
  go("https://www.shop.com/", "never-seen");
  const r = await report(page);
  assert.deepStrictEqual(names(r.botProtection), ["DataDome"]);
  assert.strictEqual(r.status, undefined);
  assert.match(r.notes.join(" "), /Reload the page/);
});

test("nothing found is not a promise that there is nothing", async () => {
  const { page, open } = fakeTab();
  open("https://www.shop.com/");
  const r = await report(page);
  assert.deepStrictEqual([r.botProtection, r.apis], [[], []]);
  assert.match(r.notes.join(" "), /No bot protection recognised.*does not prove/);
});

test("a page that gives no answer still gets a report from its traffic", async () => {
  const { page, open, get } = fakeTab({ evaluate: () => new Promise(() => {}) });
  open("https://www.shop.com/");
  get("https://js.datadome.co/tags.js");
  const r = await report(page, { waitMs: 20 });
  assert.deepStrictEqual(names(r.botProtection), ["DataDome"]);
  assert.match(r.notes.join(" "), /page itself could not be read/);
});

test("a page that tampers with the look at it can't break the report", async () => {
  for (const answer of [null, "text", { dom: "text", globals: { length: 9 }, props: [5, null], urls: [{}, 7] }]) {
    const { page, open, get } = fakeTab({ evaluate: async () => answer });
    open("https://www.shop.com/");
    get("https://js.datadome.co/tags.js");
    assert.deepStrictEqual(names((await report(page)).botProtection), ["DataDome"], JSON.stringify(answer));
  }
});

test("a hostile page can't hold up the other sessions: a huge answer, and thousands of headers", async () => {
  const urls = Array.from({ length: 300_000 }, (_, i) => `https://h${i}.com/a.js`);
  const { page, open, api } = fakeTab({ seen: { urls: ["x".repeat(5_000_000), ...urls] } });
  open("https://www.shop.com/", { headers: { constructor: "1", "__proto__x": "2" } });
  const headers = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`x-h${i}`, "1"]));
  for (let i = 0; i < 100; i++) api("https://www.shop.com/api", { headers });
  const started = Date.now();
  await report(page);
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);

  const long = fakeTab({ seen: { urls: Array(900).fill(`https://h.com/${"x/".repeat(500_000)}`) } });
  long.open("https://www.shop.com/");
  const again = Date.now();
  await report(long.page);
  assert.ok(Date.now() - again < 500, `${Date.now() - again} ms`);
});

test("a server named like a part of every object is counted like any other", async () => {
  const { page, open, get } = fakeTab();
  open("https://www.shop.com/");
  get("https://constructor/a.js");
  assert.deepStrictEqual(Object.entries((await report(page)).otherHosts), [["constructor", 1]]);
});

test("long names are cut: cookies, headers, the page's own path", async () => {
  const { page, open, api } = fakeTab({ cookies: Array.from({ length: 12 }, (_, i) => `_px${i}${"n".repeat(3000)}`) });
  open(`https://www.shop.com/${"p".repeat(60_000)}`);
  api("https://www.shop.com/x", { request: { headers: { [`x-kpsdk-${"h".repeat(4000)}`]: "1" } } });
  const text = JSON.stringify(await report(page));
  assert.ok(text.length < 4000, `${text.length} characters`);
});

test("a tab without a website is an error that says what to do", async () => {
  const { page } = fakeTab();
  const r = await siteReport.handler({}, { page });
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, /about:blank.*open the site/);
  const refused = fakeTab();
  refused.go("chrome-error://chromewebdata/", "e");
  assert.match((await siteReport.handler({}, { page: refused.page })).content[0].text, /did not load.*network_log/);
  const data = fakeTab();
  data.go(`data:text/html,${"x".repeat(100_000)}`, "d");
  assert.ok((await siteReport.handler({}, { page: data.page })).content[0].text.length < 400);
});

test("logins in an address and values in the page's own address are not shown", async () => {
  const { page, open } = fakeTab();
  open("https://name:LOGIN-SECRET@www.shop.com/a?token=QUERY-SECRET#HASH-SECRET");
  const r = await report(page);
  assert.strictEqual(r.page, "https://www.shop.com/a");
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

test("a busy site: the routes called most are kept, and the rest is counted", async () => {
  const { page, open, api } = fakeTab();
  open("https://www.shop.com/");
  const word = (i) => String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26));
  for (let i = 0; i < 300; i++) api(`https://www.shop.com/${"long-name-".repeat(12)}${word(i)}?${"p".repeat(300)}=1`);
  for (let i = 0; i < 3; i++) api(`https://www.shop.com/${"longest/".repeat(400)}`);
  api("https://www.shop.com/often");
  api("https://www.shop.com/often");
  const text = (await siteReport.handler({}, { page })).content[0].text;
  assert.ok(text.length < 30_000, `${text.length} characters`);
  const r = JSON.parse(text);
  assert.ok(r.apis[0].calls === 3 && r.apis[0].route.length < 200, `${r.apis[0].route.length} characters`);
  assert.strictEqual(r.apis[1].route, "GET www.shop.com/often");
  assert.strictEqual(r.apis.length + r.apisNotShown, 302);
});

test("the rules: each has a name, says what it is, and has signs the report knows", () => {
  const seen = new Set();
  const known = new Set(["host", "url", "api", "body", "sends", "header", "cookie", "dom", "global", "prop"]);
  const signs = (rule, { name, what, maybe, ...own }) => {
    for (const [kind, sign] of Object.entries(own)) {
      assert.ok(known.has(kind), `${rule}: ${kind}`);
      if (kind === "host") for (const h of sign) assert.match(h, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, rule);
      else if (kind === "header") for (const [h, value] of Object.entries(sign)) assert.ok(h === h.toLowerCase() && (value === true || value instanceof RegExp), `${rule}: ${h}`);
      else if (kind === "dom" || kind === "global") assert.ok(Array.isArray(sign) && sign.length, rule);
      else assert.ok(sign instanceof RegExp && !sign.global, `${rule}: ${kind}`); // a global regex remembers where it stopped
    }
    return Object.keys(own).length;
  };
  for (const [section, list] of Object.entries(rules)) {
    for (const rule of list) {
      assert.ok(rule.name && rule.what && !seen.has(rule.name), `${section}: ${rule.name}`);
      seen.add(rule.name);
      assert.ok(signs(rule.name, rule) + (rule.maybe ? signs(rule.name, { ...rule.maybe }) : 0) > 0, rule.name);
    }
  }
});

// What real sites send, one for each kind of sign a rule has. A line: the rule, then the signs:
// host/path of a request, or "cookie name", "header name: value", "sends name", "body text", "window name", "dom selector", "prop name".
const EXAMPLES = `
PerimeterX (HUMAN) | client.px-cloud.net/PXabc12345/main.min.js | www.shop.com/px/PXabc12345/init.js | www.shop.com/HYx10rg3/init.js | cookie _px3 | window _pxAppId
Akamai Bot Manager | body {"sensor_data":"3;0;1"} | www.shop.com/akam/13/pixel_1a2b | cookie _abck
Cloudflare bot checks | www.shop.com/cdn-cgi/challenge-platform/scripts/jsd/main.js | header cf-mitigated: challenge | cookie __cf_bm
DataDome | geo.captcha-delivery.com/captcha/ | header x-datadome: protected | cookie datadome
Kasada | www.shop.com/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3/p.js | sends x-kpsdk-ct | cookie KP_UIDz-ssn
Imperva (Incapsula) | www.shop.com/_Incapsula_Resource | header x-iinfo: 1-2-3 | cookie visid_incap_123456
F5 / Shape | ponos.zeronaught.com/2 | cookie TS012768cf | sends x-gyjwza5z-a
AWS WAF | abc.us-east-1.token.awswaf.com/abc/challenge.js | header x-amzn-waf-action: challenge | cookie aws-waf-token
Queue-it | static.queue-it.net/script/queueclient.min.js | cookie QueueITAccepted-SDFrts345E-V3_sale
Cloudflare Turnstile | challenges.cloudflare.com/turnstile/v0/api.js
reCAPTCHA | www.google.com/recaptcha/enterprise.js
hCaptcha | js.hcaptcha.com/1/api.js
Arkose Labs (FunCaptcha) | client-api.arkoselabs.com/v2/api.js
Forter | cdn4.forter.com/sn/abc/script.js | cookie forterToken
Riskified | beacon.riskified.com/
Signifyd | cdn-scripts.signifyd.com/api/script-tag.js
ThreatMetrix | h.online-metrix.net/fp/tags.js
Akamai | header akamai-grn: 0.1.1 | cookie AKA_A2 | header server-timing: cdn-cache; desc=HIT
Cloudflare | header server: cloudflare
CloudFront | header via: 1.1 abc.cloudfront.net (CloudFront)
Fastly | header x-served-by: cache-abc-kabc1234567-ABC
Vercel | header x-vercel-id: iad1::abc
Netlify | header x-nf-request-id: 01ABC
Amazon Web Services | header server: AmazonS3 | cookie AWSALBCORS | header x-amz-request-id: ABC
Google Cloud | header via: 1.1 google
Azure | header x-azure-ref: 2024 | cookie ARRAffinitySameSite
Render | header x-render-origin-server: uvicorn
WP Engine | header x-powered-by: WP Engine
nginx | header server: nginx/1.25
Apache | header server: Apache
Caddy | header via: 1.1 Caddy
Varnish | header x-varnish: 12345
Envoy | header x-envoy-upstream-service-time: 12
Shopify | www.shop.com/cdn/shop/t/1/assets/theme.js | abc.myshopify.com/api/2026-07/graphql.json | header powered-by: Shopify | cookie _shopify_y | window Shopify | cdn.shopify.com/s/files/a.js
Salesforce Commerce Cloud | www.shop.com/on/demandware.static/Sites-shop/a.js | header x-dw-request-base-id: abc | cookie dwsid | cdn.cquotient.com/js/v2/gretel.min.js
Adobe Commerce (Magento) | www.shop.com/static/version1700000000/frontend/a.js | cookie mage-cache-storage
HCL Commerce (WebSphere) | www.shop.com/wcsstore/Store/a.js | cookie WC_PERSISTENT
BigCommerce | cdn11.bigcommerce.com/s-abc/theme.js
WooCommerce | www.shop.com/wp-content/plugins/woocommerce/a.js + WordPress
WordPress | www.shop.com/wp-includes/js/jquery/jquery.min.js
Next.js | www.shop.com/_next/static/chunks/main.js | header x-powered-by: Next.js | window __next_f | dom script#__NEXT_DATA__
Nuxt | www.shop.com/_nuxt/entry.js | window __NUXT__ | dom #__NUXT_DATA__
SvelteKit | www.shop.com/_app/immutable/entry/start.js
React | prop __reactContainer$iw8hgbjyl2r
Vue | prop __vue_app__ | dom [data-v-app]
Angular | dom [ng-version]
jQuery | window jQuery
GraphQL | api www.shop.com/api/graphql | sends x-apollo-operation-name | body {"query":"query GetCart { cart }"} | body {"query":"\\n  fragment A on B { c }"}
Express | header x-powered-by: Express
ASP.NET | header x-powered-by: ASP.NET | cookie ASP.NET_SessionId
Google Tag Manager | www.googletagmanager.com/gtm.js
Ensighten | nexus.ensighten.com/shop/Bootstrap.js
Google Analytics | www.google-analytics.com/g/collect | cookie _ga_ABC123
Adobe Experience Cloud | dpm.demdex.net/id | smetrics.shop.com/ee/va6/v1/interact | smetrics.shop.com/ee/v1/interact | cookie AMCV_123%40AdobeOrg
Segment | cdn.segment.com/analytics.js/v1/abc/analytics.min.js | cookie ajs_anonymous_id
PostHog | us.i.posthog.com/e/ | cookie ph_phc_abc_posthog
Quantum Metric | cdn.quantummetric.com/qscripts/quantum-shop.js | cookie QuantumMetricUserID
Microsoft Clarity | www.clarity.ms/tag/abc
Medallia | resources.digital-cloud.medallia.com/wdcus/1/onsite/embed.js | cookie kampyle_userid
Qualtrics | siteintercept.qualtrics.com/WRSiteInterceptEngine/Targeting.php
Sentry | o1.ingest.sentry.io/api/1/envelope/
Datadog | www.datadoghq-browser-agent.com/us1/v5/datadog-rum.js | browser-intake-us5-datadoghq.com/api/v2/rum
New Relic | js-agent.newrelic.com/nr-spa.min.js
Dynatrace | js-cdn.dynatrace.com/jstag/abc.js | cookie dtCookie
Akamai mPulse | s.go-mpulse.net/boomerang/ABC
Cloudflare Web Analytics | static.cloudflareinsights.com/beacon.min.js
Google Ads | securepubads.g.doubleclick.net/tag/js/gpt.js | www.google.com/ccm/collect
Meta Pixel | connect.facebook.net/en_US/fbevents.js | www.facebook.com/tr/ | cookie _fbp
Algolia | abc-dsn.algolia.net/1/indexes/*/queries
Constructor | ac.cnstrc.com/search/shoes | cookie ConstructorioID_client_id
Bloomreach | core.dxpapi.bloomreach.com/api/v1/core/
Stripe | js.stripe.com/v3/ | cookie __stripe_mid
PayPal | www.paypal.com/sdk/js
Braintree | js.braintreegateway.com/web/3/js/client.min.js
Adyen | checkoutshopper-live.adyen.com/checkoutshopper/sdk/5/adyen.js
Klarna | js.klarna.com/web-sdk/v1/klarna.js
Affirm | cdn1.affirm.com/js/v2/affirm.js
Shop Pay | shop.app/pay/session
Auth0 | shop.us.auth0.com/authorize
Okta | shop.okta.com/oauth2/default/v1/authorize
Amazon Cognito | shop.auth.us-east-1.amazoncognito.com/login | cognito-idp.us-east-1.amazonaws.com/
Google sign-in | accounts.google.com/gsi/client
Firebase | shop-default-rtdb.firebaseio.com/.lp | identitytoolkit.googleapis.com/v1/accounts:lookup
Supabase | abc.supabase.co/rest/v1/items
Bazaarvoice | apps.bazaarvoice.com/deployments/shop/bv.js
PowerReviews | ui.powerreviews.com/stable/4.1/ui.js
OneTrust | cdn.cookielaw.org/scripttemplates/otSDKStub.js | cookie OptanonConsent
TrustArc | consent.trustarc.com/notice
`;

test("every rule knows each of its signs by a real example, and no other rule does", async () => {
  const examples = new Map(EXAMPLES.trim().split("\n").map((line) => { const [name, ...signs] = line.split(" | "); return [name, signs]; }));
  const all = Object.values(rules).flat();
  assert.deepStrictEqual([...examples.keys()], all.map((r) => r.name), "one line for each rule, in the same order");
  for (const { name, what, maybe = {}, ...own } of all) {
    const kinds = new Set();
    for (const example of examples.get(name)) {
      const [sign, ...also] = example.split(" + ");
      const [, kind = "url", value = sign] = /^(cookie|header|sends|body|window|dom|prop|api) (.+)$/s.exec(sign) || [];
      const tab = fakeTab({ cookies: kind === "cookie" ? [value] : [], seen: { dom: kind === "dom" ? [value] : [], globals: kind === "window" ? [value] : [], props: kind === "prop" ? [value] : [] } });
      const [, header, text] = (kind === "header" && /^(\S+): (.+)$/.exec(value)) || [];
      tab.open("https://www.shop.com/", { headers: header ? { [header]: text } : {} });
      if (kind === "url") tab.get(`https://${value}`);
      if (kind === "api") tab.api(`https://${value}`);
      if (kind === "sends") tab.api("https://www.shop.com/x", { request: { headers: { [value]: "1" } } });
      if (kind === "body") tab.api("https://www.shop.com/x", { request: { method: "POST", hasPostData: true, postData: value } });
      const r = await report(tab.page);
      assert.deepStrictEqual(Object.keys(rules).flatMap((section) => names(r[section])).sort(), [name, ...also].sort(), `${name}: ${sign}`);
      kinds.add(kind === "window" ? "global" : kind);
    }
    const has = new Set([...Object.keys(own), ...Object.keys(maybe)].map((k) => (k === "host" ? "url" : k)));
    assert.deepStrictEqual([...kinds].sort(), [...has].sort(), `${name}: an example for each kind of sign`);
  }
});

test("the rules are quick on the longest addresses the log keeps", async () => {
  const { page, open, get } = fakeTab();
  open("https://www.shop.com/");
  for (let i = 0; i < 900; i++) get(`https://h${i}.com/${"a-1/".repeat(1000)}${i}`);
  const started = Date.now();
  await report(page);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms for the thread all sessions share`);
});

test.describe("site_report in Brave", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let site;
  let brave;
  let ctx;
  let base;
  let hits = 0;

  const SHOP = `<!doctype html><title>Shop</title><div id="root"></div><script id="__NEXT_DATA__" type="application/json">{}</script>
<script src="/web/_next/static/chunks/main.js"></script><script src="https://client.px-cloud.net/PXabc12345/main.min.js"></script>`;
  const MAIN = `for (let i = 0; i < 500; i++) document.body["own" + i] = i; document.getElementById("root")["__reactContainer$abc"] = {}; window.Shopify = {};
fetch("/api/items/12345?zip=ZIP-SECRET").then(() => fetch("/api/items/67890")).then(() => { window.done = true; });`;

  test.before(async () => {
    site = http.createServer((req, res) => {
      hits++;
      const { pathname } = new URL(req.url, "http://x");
      const send = (type, body, headers = {}) => { res.writeHead(200, { "content-type": type, ...headers }); res.end(body); };
      if (pathname === "/start") { res.writeHead(302, { location: "/shop", "x-nf-request-id": "1" }); return res.end(); }
      if (pathname === "/shop") return send("text/html", SHOP, { "x-vercel-id": "iad1::1", "set-cookie": ["datadome=COOKIE-SECRET; HttpOnly", "theme=dark"] });
      if (pathname === "/web/_next/static/chunks/main.js") return send("text/javascript", MAIN);
      if (pathname === "/plain") return send("text/html", "<p id=Shopify>plain</p><script>fetch('/api/plain')</script>");
      if (pathname === "/busy") return send("text/html", `<script>const w = new Worker("/worker.js"); w.onmessage = () => { window.ready = true; };
setInterval(() => { try { new WebSocket("ws://" + location.host + "/old/socket"); } catch {} }, 40);</script>`);
      if (pathname === "/worker.js") return send("text/javascript", "setInterval(() => fetch('/old/worker').then(() => postMessage(1)), 40);");
      if (pathname === "/slow") return setTimeout(() => send("text/html", "<script>fetch('/api/plain')</script>"), 600);
      if (pathname === "/never") return;
      if (pathname === "/outer") return send("text/html", `<iframe src="http://localhost:${site.address().port}/inner"></iframe>`);
      if (pathname === "/inner") return send("text/html", `<iframe src="https://client.px-cloud.net/PXabc12345/box"></iframe>`);
      return send("application/json", "{}");
    });
    await new Promise((r) => site.listen(0, "0.0.0.0", r));
    base = `http://127.0.0.1:${site.address().port}`;
    brave = await launchTempBrave({ label: "sitereport" });
    const upstream = await up.loadUpstream({ cdpUrl: brave.cdpUrl });
    ctx = await upstream.createContext("site:1");
    await ctx.page.route("https://client.px-cloud.net/**", (route) => route.fulfill({ contentType: "text/javascript", body: "" })); // nothing leaves this computer
  });
  test.after(async () => {
    if (ctx) await ctx.close();
    if (brave) await brave.close();
    if (site) { site.closeAllConnections(); await new Promise((r) => site.close(r)); }
  });

  test("every element sign is a selector the browser accepts", async () => {
    await ctx.page.goto(`${base}/plain`);
    const selectors = Object.values(rules).flat().flatMap((r) => [...(r.dom || []), ...(r.maybe?.dom || [])]);
    assert.ok(selectors.length > 0);
    await ctx.page.evaluate((all) => { for (const s of all) document.querySelector(s); }, selectors);
  });

  test("a real page after a redirect: its traffic, its cookies by name, and its own code", async () => {
    await ctx.page.goto(`${base}/start`);
    await ctx.page.waitForFunction(() => window.done);
    const r = await report(ctx.page);
    assert.deepStrictEqual([r.page, r.status], [`${base}/shop`, 200]);
    assert.strictEqual(finding(r, "botProtection", "PerimeterX (HUMAN)").certainty, "sure");
    assert.deepStrictEqual(finding(r, "botProtection", "DataDome"), { name: "DataDome", what: "bot blocking", certainty: "likely", evidence: ["cookie: datadome"] });
    assert.deepStrictEqual(names(r.hosting).sort(), ["Netlify", "Vercel"], "each hop of the redirect counts");
    assert.deepStrictEqual(names(r.builtWith).sort(), ["Next.js", "React", "Shopify"]);
    assert.deepStrictEqual(r.apis.map((a) => [a.route, a.calls, a.params]), [[`GET ${new URL(base).host}/api/items/{id}`, 2, ["zip"]]]);
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  });

  test("the next page in the same tab gets its own report; an element named like a global is none", async () => {
    await ctx.page.goto(`${base}/plain`, { waitUntil: "networkidle" });
    const r = await report(ctx.page);
    assert.deepStrictEqual([names(r.builtWith), names(r.hosting)], [[], []]);
    assert.deepStrictEqual(r.apis.map((a) => a.route), [`GET ${new URL(base).host}/api/plain`]);
    assert.deepStrictEqual(names(r.botProtection), ["DataDome"], "the cookie is still there, and still only likely");
    await ctx.page.evaluate(() => history.pushState({}, "", "/plain/2")); // a single-page app changes its address without a new page
    assert.deepStrictEqual((await report(ctx.page)).apis.length, 1);
  });

  test("a page that breaks one part of the look keeps the others", async () => {
    await ctx.page.goto(`${base}/shop`);
    await ctx.page.waitForFunction(() => window.done);
    await ctx.page.evaluate(() => { performance.getEntriesByType = () => { throw new Error("no"); }; Object.getOwnPropertyNames = null; });
    const r = await report(ctx.page);
    assert.deepStrictEqual(names(r.builtWith).sort(), ["Next.js", "Shopify"]);
    assert.ok(finding(r, "builtWith", "Next.js").evidence.includes("in the page: script#__NEXT_DATA__"));
  });

  test("the report asks the site for nothing", async () => {
    const before = hits;
    await report(ctx.page);
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(hits, before);
  });

  test("while a slow page loads, the old page's worker and sockets go on, and are not in the new page's report", async () => {
    await ctx.page.goto(`${base}/busy`);
    await ctx.page.waitForFunction(() => window.ready);
    await ctx.page.goto(`${base}/slow`, { waitUntil: "networkidle" });
    assert.ok(networkRecorder(ctx.page).requests.filter((r) => /\/old\//.test(r.url)).length > 5, "the old page was busy meanwhile");
    assert.deepStrictEqual((await report(ctx.page)).apis.map((a) => a.route), [`GET ${new URL(base).host}/api/plain`]);
  });

  test("a next page that has not answered yet is no part of the open one", async () => {
    await ctx.page.goto(`${base}/plain`, { waitUntil: "networkidle" });
    const next = base.replace("127.0.0.1", "localhost");
    const asked = ctx.page.waitForRequest(`${next}/never`);
    await ctx.page.evaluate((url) => { setTimeout(() => { location.href = url; }); }, `${next}/never`);
    await asked;
    const r = await report(ctx.page, { waitMs: 200 });
    assert.deepStrictEqual([r.page, r.otherHosts, r.apis.length], [`${base}/plain`, undefined, 1]);
  });

  test("an iframe inside another site's iframe is not the page's", async () => {
    await ctx.page.goto(`${base}/outer`, { waitUntil: "networkidle" });
    const { certainty, evidence } = finding(await report(ctx.page), "botProtection", "PerimeterX (HUMAN)");
    assert.deepStrictEqual([certainty, evidence.at(-1)], ["likely", "request: client.px-cloud.net/PXabc12345/box (in an iframe from localhost)"]);
  });
});
