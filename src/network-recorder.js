// network-recorder.js — what a tab sent and received over the network, for
// network_log, and the marker interaction tools return.
//
// Playwright already gets every network event of the page, of iframes in
// their own process and of workers, from before their first line runs, and
// hands each such CDP session to one place: the page's CRNetworkManager. The
// recorder listens there. So it misses nothing, asks Brave for nothing (no
// session of its own, no Debugger), and sees what Playwright's own API leaves
// out: the call stack that started a request, and EventSource messages.
//
// Cookies are kept by name only. The browser holds real logins, and
// cookies_export is the tool that decides which values may be read.

"use strict";

const MAX_REQUESTS = 1000;
const MAX_MESSAGES = 1000;
const MAX_OPEN_STREAMS = 50;
const MAX_WAITING = 100;
const MAX_BODY_CHARS = 16 * 1024;
const MAX_TEXT_CHARS = 4 * 1024; // a URL, a header, a message
const MAX_FRAME_CHARS = 300; // a function's name, its script's URL
const MAX_FRAMES = 20;

// One counter for every page: a marker still works after its tab's page was
// closed and opened again. It counts on from the clock, so that one from
// before a restart is not taken for a later one.
let last = Date.now();
/** Everything recorded from now on, in any tab, has a higher id. */
const networkMarker = () => last;

// Through a Buffer: V8 keeps a slice as a view of the whole string, which
// would keep all of a long body (or every cookie's value) in memory.
const copy = (s) => Buffer.from(s).toString();
const cut = (s, max) => (s.length <= max ? s : `${copy(s.slice(0, max))}…[cut, ${s.length} characters]`);
/** The URL without a login written in it (http://name:password@host/). */
const address = (url) => url.replace(/^(\w+:\/\/)[^/?#]*@/, "$1***@");
// a cookie without a name is sent as its bare value
const cookieName = (c) => (c.includes("=") ? copy(c.slice(0, c.indexOf("="))) : "(no name)");

function splitCookies(headers = {}) {
  const rest = {};
  let cookies = [];
  for (const [name, value] of Object.entries(headers)) {
    if (/^cookie$/i.test(name)) cookies = value.split(/;\s*/).map(cookieName);
    else if (!/^set-cookie$/i.test(name)) rest[cut(name, MAX_TEXT_CHARS)] = cut(address(value), MAX_TEXT_CHARS); // a Location has an address
  }
  return { headers: rest, cookies };
}

const framesOf = (initiator) => (initiator?.stack?.callFrames || []).slice(0, MAX_FRAMES)
  .map((f) => ({ name: cut(f.functionName, MAX_FRAME_CHARS), url: cut(address(f.url), MAX_FRAME_CHARS), line: f.lineNumber + 1, column: f.columnNumber + 1 }));

const isOpenStream = (r) => (r.type === "websocket" || r.type === "eventsource") && r.ms === undefined;

/** Puts the headers as they were sent in the entry, in place of the ones the page gave. */
function setSent(entry, { headers, cookies }) {
  const own = new Set(Object.keys(entry.own.headers).map((h) => h.toLowerCase()));
  for (const name of Object.keys(headers)) {
    // a login the browser added itself (HTTP Basic, a proxy's): the page can't read that password either
    if (/^(proxy-)?authorization$/i.test(name) && !own.has(name.toLowerCase())) headers[name] = "(added by the browser, not shown)";
  }
  Object.assign(entry, { headers, cookies, complete: true });
}

class NetworkRecorder {
  constructor(manager, openDocument) {
    this.openDocument = openDocument; // () → the loader id of the page open now, which its request has as requestId
    this.startedAt = Date.now();
    this.requests = [];
    this.messages = []; // of WebSockets and event streams: {id, request, direction, event?, data, binary?}
    this.dropped = 0; // the highest id no longer kept
    this.droppedRequest = 0; // the same, of requests alone
    this.byRequestId = new Map(); // CDP's requestId → its entries: one, or one per hop of a redirect
    this.waiting = new Map(); // requestId → headers that came before their request
    this.manager = manager;
    for (const session of manager._sessions.keys()) this.listen(session);
    const { addSession } = manager;
    manager.addSession = (session, ...rest) => {
      const added = addSession.call(manager, session, ...rest); // first, so that Playwright's own listeners come before ours
      this.listen(session);
      return added;
    };
  }

  add(requestId, entry) {
    const e = { id: ++last, time: Date.now(), requestId, ...entry, own: { headers: entry.headers, cookies: entry.cookies } };
    this.requests.push(e);
    this.byRequestId.set(requestId, [...(this.byRequestId.get(requestId) || []), e]);
    if (this.requests.length > MAX_REQUESTS) this.dropOldest();
    const early = this.waiting.get(requestId);
    if (early) {
      setSent(e, early.shift());
      if (!early.length) this.waiting.delete(requestId);
    }
    return e;
  }

  /** The request of the page open now stays, and a socket or event stream that is still open, as long as there are few of them. */
  dropOldest() {
    const document = this.openDocument();
    const first = this.requests.findIndex((r) => r.requestId !== document);
    const i = this.requests.findIndex((r) => r.requestId !== document && !isOpenStream(r));
    const [gone] = this.requests.splice(i < 0 || i - first > MAX_OPEN_STREAMS ? first : i, 1);
    this.droppedRequest = Math.max(this.droppedRequest, gone.id);
    this.dropped = Math.max(this.dropped, gone.id);
    const left = this.byRequestId.get(gone.requestId).filter((x) => x !== gone);
    if (left.length) this.byRequestId.set(gone.requestId, left);
    else this.byRequestId.delete(gone.requestId);
  }

  listen(session) {
    const latest = (requestId) => this.byRequestId.get(requestId)?.at(-1);
    const on = (event, fn) => session.on(`Network.${event}`, fn);
    const responded = (entry, r) => Object.assign(entry, { status: r.status, mimeType: r.mimeType, responseHeaders: splitCookies(r.headers).headers });
    const message = (requestId, m) => {
      const entry = latest(requestId);
      if (!entry) {
        if (this.dropped) this.dropped = ++last; // most likely of a socket that was dropped while open
        return;
      }
      this.messages.push({ id: ++last, request: entry.id, ...m, data: cut(m.data, MAX_TEXT_CHARS) });
      if (this.messages.length > MAX_MESSAGES) this.dropped = Math.max(this.dropped, this.messages.shift().id);
    };

    on("requestWillBeSent", (e) => {
      const before = latest(e.requestId);
      if (before && e.redirectResponse) Object.assign(responded(before, e.redirectResponse), { redirected: true, ms: Date.now() - before.time });
      else if (before) return; // another session reported it already
      if (e.request.url.startsWith("data:")) return;
      const entry = this.add(e.requestId, {
        session, loader: e.loaderId, frame: e.frameId, method: e.request.method, url: cut(address(e.request.url + (e.request.urlFragment || "")), MAX_TEXT_CHARS),
        type: e.initiator?.type === "preflight" ? "preflight" : (e.type || "Other").toLowerCase(), page: cut(address(e.documentURL || ""), MAX_TEXT_CHARS),
        ...splitCookies(e.request.headers), body: e.request.postData && cut(e.request.postData, MAX_BODY_CHARS), hasBody: !!e.request.hasPostData,
        initiator: e.initiator?.type, frames: framesOf(e.initiator),
      });
      if (before && e.redirectHasExtraInfo === false) {
        // the redirect came from the cache and was never sent: sent headers that came meanwhile are this request's
        if (before.complete) setSent(entry, before);
        Object.assign(before, before.own, { complete: true });
      }
    });
    // The headers as sent, with the cookies. Comes before or after its request, one per redirect hop, in order.
    on("requestWillBeSentExtraInfo", (e) => {
      const sent = splitCookies(e.headers);
      const entry = this.byRequestId.get(e.requestId)?.find((x) => !x.complete);
      if (entry) setSent(entry, sent);
      else {
        this.waiting.set(e.requestId, [...(this.waiting.get(e.requestId) || []), sent]);
        if (this.waiting.size > MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value);
      }
    });
    on("responseReceived", (e) => { const r = latest(e.requestId); if (r) responded(r, e.response); });
    const ended = (e) => {
      const r = latest(e.requestId);
      // the session where it ended has the response body: for the page of an iframe in its own process, not the one that sent the request
      if (r) Object.assign(r, { bodyIn: session, ms: Date.now() - r.time, ...(e.errorText && { error: e.errorText }), ...(e.encodedDataLength && { bytes: e.encodedDataLength }) });
    };
    on("loadingFinished", ended);
    on("loadingFailed", ended);

    // from here on the page before it sends nothing more
    session.on("Page.frameNavigated", (e) => { const r = latest(e.frame.loaderId); if (r) r.committed = last; });

    on("webSocketCreated", (e) => this.add(e.requestId, { session, method: "GET", url: cut(address(e.url), MAX_TEXT_CHARS), type: "websocket", headers: {}, cookies: [], initiator: e.initiator?.type, frames: framesOf(e.initiator) }));
    on("webSocketWillSendHandshakeRequest", (e) => { const r = latest(e.requestId); if (r) setSent(r, splitCookies(e.request.headers)); });
    on("webSocketHandshakeResponseReceived", (e) => { const r = latest(e.requestId); if (r) responded(r, e.response); });
    on("webSocketFrameError", (e) => { const r = latest(e.requestId); if (r) r.error = e.errorMessage; });
    on("webSocketClosed", ended);
    const frame = (direction) => (e) => message(e.requestId, { direction, data: e.response.payloadData, ...(e.response.opcode === 2 && { binary: true }) });
    on("webSocketFrameSent", frame("sent"));
    on("webSocketFrameReceived", frame("received"));
    on("eventSourceMessageReceived", (e) => message(e.requestId, { direction: "received", event: cut(e.eventName, MAX_TEXT_CHARS), data: e.data }));
  }
}

/** `promise`, or a rejection after `ms`: a page or worker stuck in a loop answers no question. */
function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const recorders = new WeakMap(); // page → NetworkRecorder

/** The page's recorder; the first call starts it. */
function networkRecorder(page) {
  let rec = recorders.get(page);
  if (!rec) {
    const impl = page._connection.toImpl(page);
    rec = new NetworkRecorder(impl.delegate._networkManager, () => impl.mainFrame()._currentDocument.documentId);
    recorders.set(page, rec);
  }
  return rec;
}

/**
 * The page open now: its {id, url}, and of what it asked for {document, requests, dropped}.
 * `document` is the request that brought it (the last hop of a redirect),
 * undefined when that came before the recording. Not what an earlier page in
 * the tab asked for, also not while this one was loading already.
 */
function openPage(page) {
  const rec = networkRecorder(page);
  const frame = page._connection.toImpl(page).mainFrame();
  const id = rec.openDocument();
  const open = { id, url: frame.url() };
  const hops = rec.byRequestId.get(id);
  const seen = rec.requests.filter((r) => r.requestId === id || r.type !== "document" || r.frame !== frame._id); // not a next page that has not answered yet
  if (!hops) return { ...open, requests: seen };
  const document = hops.at(-1);
  // until it took the old page's place, only what names it as its loader was its own
  const requests = seen.filter((r) => r.id > document.committed || (r.loader === id && r.id >= hops[0].id));
  return { ...open, document, requests, dropped: rec.droppedRequest > hops[0].id };
}

module.exports = { networkRecorder, networkMarker, openPage, within, address, MAX_REQUESTS, MAX_MESSAGES, MAX_OPEN_STREAMS, MAX_BODY_CHARS, MAX_TEXT_CHARS };
