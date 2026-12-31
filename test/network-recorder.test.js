// network-recorder.test.js — orders of events and limits a real page can't
// produce on demand (test/network-tools.test.js has the real ones).

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const v8 = require("node:v8");
const vm = require("node:vm");
const { networkRecorder, networkMarker, MAX_REQUESTS, MAX_MESSAGES, MAX_OPEN_STREAMS, MAX_BODY_CHARS, MAX_TEXT_CHARS } = require("../src/network-recorder.js");
const networkLog = require("../src/own-tools/network-log.js");
const scriptSearch = require("../src/own-tools/script-search.js");
const { recordNetwork } = require("../src/broker/upstream-inproc.js");

/** A page whose Playwright server side has the one part the recorder reads. */
function fakePage() {
  const manager = { _sessions: new Map(), async addSession(session) { this._sessions.set(session, {}); return "added"; } };
  const page = { _connection: { toImpl: (p) => (p === page ? { delegate: { _networkManager: manager }, mainFrame: () => ({ _currentDocument: {} }) } : null) } };
  const session = new EventEmitter();
  manager._sessions.set(session, {});
  return { page, manager, session };
}
const sent = (requestId, url, more = {}) => ({ requestId, type: "Fetch", documentURL: "http://a/", initiator: { type: "script" }, ...more, request: { url, method: "GET", headers: {}, ...more.request } });
const extra = (requestId, Cookie) => ({ requestId, headers: { ...(Cookie && { Cookie }), "Sec-Fetch-Mode": "cors" }, associatedCookies: [] });

test("headers and cookies that arrive before their request still go to it", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  session.emit("Network.requestWillBeSentExtraInfo", extra("1", "sid=secret; theme=dark"));
  session.emit("Network.requestWillBeSent", sent("1", "http://a/x"));
  assert.deepStrictEqual(rec.requests[0].cookies, ["sid", "theme"]);
  assert.deepStrictEqual(rec.requests[0].headers, { "Sec-Fetch-Mode": "cors" });
  assert.doesNotMatch(JSON.stringify(rec.requests), /secret/, "a cookie's value is never kept");
});

test("each hop of a redirect gets its own cookies, in any order of arrival", () => {
  for (const early of [true, false]) {
    const { page, session } = fakePage();
    const rec = networkRecorder(page);
    const hop2 = () => session.emit("Network.requestWillBeSent", sent("1", "http://b/2", { redirectResponse: { status: 302, headers: { location: "http://b/2" } } }));
    session.emit("Network.requestWillBeSent", sent("1", "http://a/1"));
    session.emit("Network.requestWillBeSentExtraInfo", extra("1", "first=1"));
    if (!early) hop2();
    session.emit("Network.requestWillBeSentExtraInfo", extra("1", "second=2"));
    if (early) hop2();
    assert.deepStrictEqual(rec.requests.map((r) => [r.url, r.status, r.cookies]), [["http://a/1", 302, ["first"]], ["http://b/2", undefined, ["second"]]], `early: ${early}`);
  }
});

test("a redirect answered from the cache was not sent: the headers sent are the next request's, in any order of arrival", () => {
  for (const early of [true, false]) {
    const { page, session } = fakePage();
    const rec = networkRecorder(page);
    const hop2 = () => session.emit("Network.requestWillBeSent", sent("1", "http://a/2", { redirectHasExtraInfo: false, redirectResponse: { status: 301, headers: {} } }));
    session.emit("Network.requestWillBeSent", sent("1", "http://a/1", { request: { headers: { "x-own": "1" } } }));
    if (!early) hop2();
    session.emit("Network.requestWillBeSentExtraInfo", extra("1", "sid=1"));
    if (early) hop2();
    assert.deepStrictEqual(rec.requests.map((r) => [r.url, r.cookies, r.headers]), [["http://a/1", [], { "x-own": "1" }], ["http://a/2", ["sid"], { "Sec-Fetch-Mode": "cors" }]], `early: ${early}`);
  }
});

test("a cookie without a name is sent as its bare value, and that is not kept either", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  session.emit("Network.requestWillBeSent", sent("1", "http://a/x"));
  session.emit("Network.requestWillBeSentExtraInfo", extra("1", "BARE-SECRET; sid=a=b"));
  assert.deepStrictEqual(rec.requests[0].cookies, ["(no name)", "sid"]);
});

test("a login the browser adds itself is not shown; one the page sets is", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  for (const [id, headers] of [["1", {}], ["2", { authorization: "Bearer of-the-page" }]]) {
    session.emit("Network.requestWillBeSent", sent(id, "http://a/x", { request: { headers } }));
    session.emit("Network.requestWillBeSentExtraInfo", { requestId: id, headers: { Authorization: headers.authorization || "Basic BROWSER-SECRET", "Proxy-Authorization": "Basic PROXY-SECRET" } });
  }
  assert.doesNotMatch(JSON.stringify(rec.requests.map((r) => r.headers)), /-SECRET/);
  assert.strictEqual(rec.requests[1].headers.Authorization, "Bearer of-the-page");
});

test("the response's body is asked from the session where the request ended, a long request body from the one that sent it", () => {
  const { page, manager, session } = fakePage();
  const frame = new EventEmitter(); // an iframe in its own process: the page's session sends the request and gets the headers, the iframe's gets the rest
  manager._sessions.set(frame, {});
  const rec = networkRecorder(page);
  session.emit("Network.requestWillBeSent", sent("1", "http://frame/"));
  const [entry] = rec.requests;
  session.emit("Network.responseReceived", { requestId: "1", response: { status: 200, headers: {} } });
  frame.emit("Network.loadingFinished", { requestId: "1" });
  assert.strictEqual(entry.session, session);
  assert.strictEqual(entry.bodyIn, frame);
});

test("a session Playwright adds later (an iframe in its own process, a worker) is recorded, and Playwright's own method still runs", async () => {
  const { page, manager } = fakePage();
  const rec = networkRecorder(page);
  const later = new EventEmitter();
  assert.strictEqual(await manager.addSession(later), "added");
  assert.ok(manager._sessions.has(later));
  later.emit("Network.requestWillBeSent", sent("9", "http://frame/x"));
  assert.deepStrictEqual(rec.requests.map((r) => r.url), ["http://frame/x"]);
});

test("Playwright's own listeners come before the recorder's", async () => {
  const { page, manager } = fakePage();
  let recordedBefore;
  manager.addSession = async (session) => session.on("Network.requestWillBeSent", () => { recordedBefore = rec.requests.length; });
  const rec = networkRecorder(page);
  const later = new EventEmitter();
  await manager.addSession(later);
  later.emit("Network.requestWillBeSent", sent("1", "http://a/"));
  assert.deepStrictEqual([recordedBefore, rec.requests.length], [0, 1]);
});

test("a page the recorder can't read still opens; only the tool fails", async () => {
  const said = [];
  const { write } = process.stderr;
  process.stderr.write = (s) => said.push(s);
  const ctx = { page: {}, _attachPageListeners: () => "attached" };
  try {
    recordNetwork(ctx);
    assert.strictEqual(ctx._attachPageListeners({}), "attached");
  } finally {
    process.stderr.write = write;
  }
  assert.match(said.join(""), /network_log can't record this tab/);
  await assert.rejects(networkLog.handler({}, { page: {} }));
});

test("one recorder per page; a request two sessions report is one entry", () => {
  const { page, manager, session } = fakePage();
  const second = new EventEmitter();
  manager._sessions.set(second, {});
  const rec = networkRecorder(page);
  assert.strictEqual(networkRecorder(page), rec);
  session.emit("Network.requestWillBeSent", sent("1", "http://a/x"));
  second.emit("Network.requestWillBeSent", sent("1", "http://a/x"));
  assert.strictEqual(rec.requests.length, 1);
});

test("keeps the last requests and messages only, and cuts long bodies", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  for (let i = 0; i < MAX_REQUESTS + 5; i++) session.emit("Network.requestWillBeSent", sent(`r${i}`, `http://a/${i}`, { request: { postData: "x".repeat(i === MAX_REQUESTS + 4 ? MAX_BODY_CHARS + 50 : 1) } }));
  assert.strictEqual(rec.requests.length, MAX_REQUESTS);
  assert.strictEqual(rec.requests[0].url, "http://a/5");
  assert.strictEqual(rec.byRequestId.size, MAX_REQUESTS);
  assert.strictEqual(rec.requests.at(-1).body, `${"x".repeat(MAX_BODY_CHARS)}…[cut, ${MAX_BODY_CHARS + 50} characters]`);
  session.emit("Network.webSocketCreated", { requestId: "ws", url: "ws://a/" });
  for (let i = 0; i < MAX_MESSAGES + 3; i++) session.emit("Network.webSocketFrameReceived", { requestId: "ws", response: { opcode: 1, payloadData: String(i) } });
  assert.strictEqual(rec.messages.length, MAX_MESSAGES);
  assert.strictEqual(rec.messages[0].data, "3");
  // events for a request already dropped, and headers whose request never comes, are not kept
  session.emit("Network.responseReceived", { requestId: "r0", response: { status: 200, headers: {} } });
  for (let i = 0; i < 1000; i++) session.emit("Network.requestWillBeSentExtraInfo", extra(`never${i}`, "a=b"));
  assert.ok(rec.waiting.size <= 100, `${rec.waiting.size} kept`);
});

test("a long URL, header, message and call stack are cut", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  const long = "y".repeat(MAX_TEXT_CHARS * 3);
  const callFrames = Array.from({ length: 50 }, () => ({ functionName: long, url: `data:text/javascript,${long}`, lineNumber: 0, columnNumber: 0 }));
  session.emit("Network.requestWillBeSent", sent("1", `http://a/?${long}`, { documentURL: `http://a/?${long}`, initiator: { type: "script", stack: { callFrames } }, request: { headers: { "x-long": long, [long]: "v" } } }));
  session.emit("Network.responseReceived", { requestId: "1", response: { status: 200, headers: { "content-security-policy": long } } });
  session.emit("Network.webSocketCreated", { requestId: "ws", url: `ws://a/?${long}` });
  session.emit("Network.webSocketFrameReceived", { requestId: "ws", response: { opcode: 1, payloadData: long } });
  session.emit("Network.eventSourceMessageReceived", { requestId: "ws", eventName: long, data: "" });
  const [{ url, page: from, headers, responseHeaders, frames }, socket] = rec.requests;
  for (const s of [url, from, ...Object.entries(headers).flat(), responseHeaders["content-security-policy"], socket.url, rec.messages[0].data, rec.messages[1].event]) assert.ok(s.length < MAX_TEXT_CHARS + 50, `${s.length}`);
  assert.strictEqual(frames.length, 20);
  assert.ok(frames[0].url.length < 350 && frames[0].name.length < 350);
});

test("what is cut off doesn't stay in memory", () => {
  v8.setFlagsFromString("--expose_gc");
  const gc = vm.runInNewContext("gc");
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  const held = () => { gc(); return process.memoryUsage().heapUsed; };
  const before = held();
  for (let i = 0; i < 60; i++) {
    session.emit("Network.requestWillBeSent", sent(`${i}`, "http://a/", { request: { headers: { "x-long": Buffer.alloc(1e6, "y").toString("latin1") } } }));
    session.emit("Network.requestWillBeSentExtraInfo", extra(`${i}`, `a_cookie_with_a_long_name=${Buffer.alloc(1e6, "z").toString("latin1")}`));
  }
  const grown = (held() - before) / 1e6;
  assert.strictEqual(rec.requests.length, 60);
  assert.ok(grown < 15, `${grown.toFixed(1)} MB for 60 requests`);
});

test("an entry has the URL with its #part, the exact place in the code, a binary message's flag and a socket's error", async () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  const initiator = { type: "script", stack: { callFrames: [{ functionName: "", url: "http://a/app.js?v=1", lineNumber: 4, columnNumber: 6 }] } };
  session.emit("Network.requestWillBeSent", sent("1", "http://a/x", { initiator, request: { urlFragment: "#part" } }));
  session.emit("Network.webSocketCreated", { requestId: "ws", url: "ws://a/" });
  session.emit("Network.webSocketFrameSent", { requestId: "ws", response: { opcode: 2, payloadData: "AAEC" } });
  session.emit("Network.webSocketFrameError", { requestId: "ws", errorMessage: "Invalid frame" });
  const [request, socket] = (await log(page, {})).requests;
  assert.deepStrictEqual([request.url, request.from], ["http://a/x#part", "(anonymous) app.js:5:7"]);
  assert.strictEqual(socket.error, "Invalid frame");
  assert.strictEqual((await log(page, { id: rec.requests[1].id })).messages[0].binary, true);
});

test("an open socket outlives the 1,000 requests after it, a closed one doesn't, and there is a limit to it", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  const socket = (id) => session.emit("Network.webSocketCreated", { requestId: id, url: `ws://a/${id}` });
  const flood = (name) => { for (let i = 0; i < MAX_REQUESTS; i++) session.emit("Network.requestWillBeSent", sent(`${name}${i}`, `http://a/${name}${i}`)); };
  const sockets = () => rec.requests.filter((r) => r.type === "websocket").map((r) => r.requestId);
  socket("open");
  socket("closed");
  session.emit("Network.webSocketClosed", { requestId: "closed" });
  flood("a");
  assert.deepStrictEqual(sockets(), ["open"]);
  session.emit("Network.webSocketFrameReceived", { requestId: "open", response: { opcode: 1, payloadData: "still here" } });
  assert.strictEqual(rec.messages.length, 1);
  for (let i = 0; i < MAX_OPEN_STREAMS + 20; i++) socket(`s${i}`);
  flood("b");
  assert.ok(sockets().length <= MAX_OPEN_STREAMS + 1, `${sockets().length}`);
  assert.strictEqual(rec.requests.length, MAX_REQUESTS);
});

test("a message on a socket that is no longer kept is not lost without a word", async () => {
  const { page, session } = fakePage();
  networkRecorder(page);
  for (let i = 0; i < MAX_OPEN_STREAMS + 10; i++) session.emit("Network.webSocketCreated", { requestId: `ws${i}`, url: "ws://a/" });
  for (let i = 0; i < MAX_REQUESTS; i++) session.emit("Network.requestWillBeSent", sent(`r${i}`, "http://a/"));
  const since = networkMarker();
  assert.ok(!("incomplete" in (await log(page, { since }))));
  session.emit("Network.webSocketFrameReceived", { requestId: "ws0", response: { opcode: 1, payloadData: "x" } });
  assert.match((await log(page, { since })).incomplete, /1,000/);
});

const log = async (page, args, options) => {
  const r = await networkLog.handler(args, { page, ...options });
  return r.isError ? r.content[0].text : JSON.parse(r.content[0].text);
};

test("network_log says when part of what was asked for is no longer kept", async () => {
  const { page, session } = fakePage();
  networkRecorder(page);
  const send = (n) => { for (let i = 0; i < n; i++) session.emit("Network.requestWillBeSent", sent(`${networkMarker()}`, "http://a/")); };
  const before = networkMarker();
  send(MAX_REQUESTS);
  assert.ok(!("incomplete" in (await log(page, { since: before }))));
  send(5);
  assert.match((await log(page, { since: before })).incomplete, /1,000/);
  assert.ok(!("incomplete" in (await log(page, { since: networkMarker() }))));
  session.emit("Network.webSocketCreated", { requestId: "ws", url: "ws://a/" });
  const socket = networkMarker();
  for (let i = 0; i < MAX_MESSAGES + 1; i++) session.emit("Network.webSocketFrameReceived", { requestId: "ws", response: { opcode: 1, payloadData: "x" } });
  assert.match((await log(page, { since: socket })).incomplete, /1,000 messages/);
});

test("network_log text: gives up on bodies after one time limit for all of them, and counts them", async () => {
  const { page, session } = fakePage();
  session.send = () => new Promise(() => {}); // a page behind an alert
  networkRecorder(page);
  for (let i = 0; i < 40; i++) {
    session.emit("Network.requestWillBeSent", sent(`${i}`, `http://a/${i}`));
    session.emit("Network.responseReceived", { requestId: `${i}`, response: { status: 200, headers: {} } });
    session.emit("Network.loadingFinished", { requestId: `${i}` });
  }
  const started = Date.now();
  const r = await log(page, { text: "a/39" }, { searchMs: 300 });
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  assert.deepStrictEqual(r.requests.map((e) => e.url), ["http://a/39"]);
  assert.match(r.bodiesNotRead, /^39 /);
});

test("network_log: one entry in full stays readable with huge headers and a huge body", async () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  session.send = async () => ({ body: "b".repeat(200_000), base64Encoded: false });
  const headers = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`x-${i}`, "h".repeat(5000)]));
  session.emit("Network.requestWillBeSent", sent("1", "http://a/", { request: { headers } }));
  session.emit("Network.responseReceived", { requestId: "1", response: { status: 200, headers } });
  session.emit("Network.loadingFinished", { requestId: "1" });
  const r = await log(page, { id: rec.requests[0].id });
  assert.ok(JSON.stringify(r).length < 31_000, `${JSON.stringify(r).length} characters`);
  assert.ok(r.requestHeaders["x-0"] && r.responseHeaders["x-0"] && r.responseBody);
  assert.match(r.requestHeaders["…"], /^\d+ more headers$/);
});

test("network_log: an entry's messages that are gone are mentioned with the entry too", async () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  session.emit("Network.webSocketCreated", { requestId: "ws", url: "ws://a/" });
  session.emit("Network.requestWillBeSent", sent("1", "http://a/"));
  const since = networkMarker();
  const [socket, request] = rec.requests;
  const receive = () => session.emit("Network.webSocketFrameReceived", { requestId: "ws", response: { opcode: 1, payloadData: "x" } });
  for (let i = 0; i < MAX_MESSAGES; i++) receive();
  assert.ok(!("incomplete" in (await log(page, { id: socket.id, since }))));
  receive();
  assert.match((await log(page, { id: socket.id, since })).incomplete, /1,000 messages/);
  assert.match((await log(page, { id: socket.id, since, text: "nowhere" })).incomplete, /1,000 messages/);
  assert.ok(!("incomplete" in (await log(page, { id: request.id, since }))), "a request has no messages");
  session.emit("Network.webSocketCreated", { requestId: "later", url: "ws://a/" });
  assert.ok(!("incomplete" in (await log(page, { id: rec.requests[2].id }))), "nothing of a later socket is gone");
});

test("a login written in an address is not shown", async () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  const address = "http://bob:SECRETPW@a/x?mail=me@b";
  const initiator = { type: "script", stack: { callFrames: [{ functionName: "f", url: address, lineNumber: 0, columnNumber: 0 }] } };
  session.emit("Network.requestWillBeSent", sent("1", address, { documentURL: address, initiator }));
  session.emit("Network.responseReceived", { requestId: "1", response: { status: 302, headers: { Location: address } } });
  session.emit("Network.webSocketCreated", { requestId: "ws", url: "ws://bob:SECRETPW@a/" });
  assert.doesNotMatch(JSON.stringify(rec.requests.map(({ session: _, ...entry }) => entry)), /SECRETPW/);
  assert.strictEqual(rec.requests[0].url, "http://***@a/x?mail=me@b");
  session.send = async (method) => {
    if (method === "Debugger.enable") session.emit("Debugger.scriptParsed", { scriptId: "1", url: address, startLine: 0, startColumn: 0 });
    return { result: [{ lineNumber: 0, lineContent: "needle" }] };
  };
  assert.strictEqual(JSON.parse((await scriptSearch.handler({ query: "needle" }, { page })).content[0].text).matches[0].url, "http://***@a/x?mail=me@b");
});

test("network_log: a tab whose recording has just begun says so; a marker from before a restart hides nothing", async () => {
  const { page, session } = fakePage();
  assert.match((await log(page, {})).note, /Recording starts with this call/);
  session.emit("Network.requestWillBeSent", sent("1", "http://a/"));
  assert.ok(!("note" in (await log(page, {}))));
  const file = require.resolve("../src/network-recorder.js");
  const loaded = require.cache[file];
  delete require.cache[file];
  const now = Date.now();
  try {
    assert.ok(require(file).networkMarker() >= now, "a new process counts on from the clock, past every marker of the one before");
  } finally {
    require.cache[file] = loaded;
  }
});

test("script_search: a regex that takes minutes on a minified line does not hold up the other sessions", async () => {
  const { page, session } = fakePage();
  let line = `function first(){"x-signature"}${"function b(){return 1}".repeat(40_000)}`;
  session.send = async (method) => {
    if (method === "Debugger.enable") session.emit("Debugger.scriptParsed", { scriptId: "1", url: "http://a/min.js", startLine: 0, startColumn: 0 });
    return { result: [{ lineNumber: 0, lineContent: line }] };
  };
  const started = Date.now();
  const slow = JSON.parse((await scriptSearch.handler({ query: "function.*x-signature", regex: true }, { page })).content[0].text);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.strictEqual(slow.matches[0].at, "1:1", "what was found before that is shown");
  assert.match(slow.stopped, /regex/);
  const plain = JSON.parse((await scriptSearch.handler({ query: "function" }, { page })).content[0].text);
  assert.deepStrictEqual([plain.total, "stopped" in plain], [40_001, false]);
  line = `${"a".repeat(40)}b`;
  const none = JSON.parse((await scriptSearch.handler({ query: "(a+)+$", regex: true }, { page })).content[0].text);
  assert.deepStrictEqual([none.total, "stopped" in none, "note" in none], [0, true, false], "not that it isn't there");
});

test("a urlFilter that takes minutes does not hold up the other sessions", async () => {
  const { page, session } = fakePage();
  let url = `http://a/${"a".repeat(60)}!`;
  networkRecorder(page);
  session.emit("Network.requestWillBeSent", sent("1", url));
  session.send = async (method) => {
    if (method === "Debugger.enable") session.emit("Debugger.scriptParsed", { scriptId: "1", url, startLine: 0, startColumn: 0 });
    return {};
  };
  const started = Date.now();
  assert.match(await log(page, { urlFilter: "(a+)+$" }), /urlFilter takes too long/);
  assert.match((await scriptSearch.handler({ query: "x", urlFilter: "(a+)+$" }, { page })).content[0].text, /urlFilter takes too long/);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  url = `data:text/javascript,${"vendor ".repeat(40_000)}`; // the filter looks at its start only
  const { scriptsSearched } = JSON.parse((await scriptSearch.handler({ query: "x", urlFilter: "^data:.*vendor.*js$" }, { page })).content[0].text);
  assert.strictEqual(scriptsSearched, 0);
});

test("script_search: a pause that began before pauses were off is ended, and the result has a limit", async () => {
  const { page, session } = fakePage();
  const calls = [];
  session.send = async (method, { scriptId } = {}) => {
    calls.push(method);
    if (method === "Debugger.enable") {
      session.emit("Debugger.paused", {});
      for (let i = 0; i < 40; i++) session.emit("Debugger.scriptParsed", { scriptId: i, url: `http://a/${i}.js`, startLine: 0, startColumn: 0 });
    }
    return method === "Debugger.searchInContent" ? { result: [{ lineNumber: 0, lineContent: `${"a".repeat(5000)}needle${scriptId}${"b".repeat(5000)}` }] } : {};
  };
  const r = JSON.parse((await scriptSearch.handler({ query: "needle", contextChars: 5000, limit: 200 }, { page })).content[0].text);
  assert.ok(calls.includes("Debugger.resume"));
  assert.strictEqual(r.total, 40);
  assert.ok(r.matches.length < 5 && r.shown, `${r.matches.length} shown`);
});

test("network_log: wrong arguments and an id it doesn't have are named", async () => {
  const { page } = fakePage();
  for (const [args, message] of [[{ text: 5 }, /text must be a string/], [{ urlFilter: 5 }, /urlFilter must be a string/], [{ urlFilter: "(" }, /invalid urlFilter/], [{ types: "xhr" }, /types must be an array/], [{ since: -1 }, /since must be/], [{ id: 999999 }, /no request 999999/]]) {
    assert.match(await log(page, args), message, JSON.stringify(args));
  }
});

test("data: URLs are not requests", () => {
  const { page, session } = fakePage();
  const rec = networkRecorder(page);
  session.emit("Network.requestWillBeSent", sent("1", "data:image/png;base64,AAAA"));
  assert.strictEqual(rec.requests.length, 0);
});

test("ids and markers come from one counter for all pages", () => {
  const a = fakePage();
  const b = fakePage();
  networkRecorder(a.page);
  const recB = networkRecorder(b.page);
  a.session.emit("Network.requestWillBeSent", sent("1", "http://a/"));
  const marker = networkMarker();
  b.session.emit("Network.requestWillBeSent", sent("1", "http://b/"));
  assert.ok(recB.requests[0].id > marker);
});
