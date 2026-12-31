// network_log — what the tab sent and received (network-recorder.js), as a
// short list or one entry in full.

"use strict";

const { errorResult, intArg, fitJson, finishes } = require("./_tool-args.js");
const { networkRecorder, networkMarker, within } = require("../network-recorder.js");

// Rarely what an agent looks for, and most of a page's requests.
const STATIC_TYPES = new Set(["image", "font", "stylesheet", "media", "manifest", "script", "preflight"]);
const MAX_RESULT_CHARS = 30_000;
const LIST_URL_CHARS = 300;
const SNIPPET_CHARS = 80; // each side of a match
const BODY_TYPES = new Set(["document", "xhr", "fetch"]);
const HEADERS_CHARS = 8_000; // of one entry in full
const BODY_FETCHES = 8;
const WAIT_MS = 5_000; // for one body
const SEARCH_MS = 15_000; // for all of them
const INCOMPLETE = "Older entries are gone: the log keeps the tab's last 1,000 requests and 1,000 messages.";

const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const frameText = (f) => `${f.name || "(anonymous)"} ${f.url.split(/[?#]/)[0].split("/").pop() || f.url}:${f.line}:${f.column}`;
const size = (value) => JSON.stringify(value).length;

function around(text, at, length) {
  const from = Math.max(0, at - SNIPPET_CHARS);
  const to = at + length + SNIPPET_CHARS;
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
}

// Playwright's error for a session that ended says nothing
const reason = (e) => e.message.replace(/^Protocol error \([^)]*\): /, "") || "its iframe, worker or page is gone";

/** The request body: {text}, or {error}. The browser's event leaves out a Blob's or a file's, and drops it with the page. */
async function requestBody(entry, waitMs = WAIT_MS) {
  if (entry.body || !entry.hasBody) return { text: entry.body };
  try {
    const { postData, base64Encoded } = await within(waitMs, entry.session.send("Network.getRequestPostData", { requestId: entry.requestId }));
    return { text: base64Encoded ? Buffer.from(postData, "base64").toString("utf8") : postData }; // an upload has readable parts beside a file's bytes
  } catch (e) {
    return { error: reason(e) };
  }
}

/** The response body: {text}, {none: why there is no text}, or {error}: Brave drops the bodies of a page left behind, and a stream has none until it ends. */
async function responseBody(entry, waitMs = WAIT_MS) {
  if (entry.redirected) return { none: "a redirect" };
  if (entry.ms === undefined) return { error: "still loading" };
  try {
    const { body, base64Encoded } = await within(waitMs, entry.bodyIn.send("Network.getResponseBody", { requestId: entry.requestId }));
    if (!base64Encoded) return { text: body };
    const bytes = Buffer.from(body, "base64");
    const text = bytes.toString("utf8");
    return /[\0\ufffd]/.test(text) ? { none: `not text: ${entry.mimeType}, ${bytes.length} bytes` } : { text };
  } catch (e) {
    return { error: reason(e) };
  }
}

/** The headers that fit in HEADERS_CHARS, and how many don't. */
function someHeaders(headers) {
  const all = Object.entries(headers);
  const out = {};
  let used = 0;
  for (const [i, [name, value]] of all.entries()) {
    used += size(name) + size(value);
    if (used > HEADERS_CHARS) return { ...out, "…": `${all.length - i} more headers` };
    out[name] = value;
  }
  return out;
}

/** Where `text` is in the entry: {place: "where: …match…"}, {} when nowhere, {unread: true} when a body of it can't be read by `deadline`. */
async function find(entry, messages, text, deadline) {
  const needle = text.toLowerCase();
  const inside = (place, value) => {
    const at = value ? value.toLowerCase().indexOf(needle) : -1;
    return at < 0 ? null : `${place}: ${around(value, at, needle.length)}`;
  };
  const inHeaders = (place, headers) => {
    for (const [name, value] of Object.entries(headers || {})) {
      const line = `${name}: ${value}`;
      const at = line.toLowerCase().indexOf(needle);
      if (at >= 0) return `${place} ${at > SNIPPET_CHARS ? `${name}: ` : ""}${around(line, at, needle.length)}`;
    }
    return null;
  };
  const cookie = entry.cookies.find((c) => c.toLowerCase().includes(needle));
  const known = inside("url", entry.url) || inside("request body", entry.body) || inHeaders("request header", entry.headers) ||
    inHeaders("response header", entry.responseHeaders) || (cookie && `cookie name: ${cookie}`) ||
    messages.map((m) => inside(`${m.direction} message`, m.data)).find(Boolean);
  if (known) return { place: known };
  const bodies = [];
  if (!entry.body && entry.hasBody) bodies.push(["request body", requestBody]);
  if (BODY_TYPES.has(entry.type) && entry.status) bodies.push(["response body", responseBody]);
  let unread = false;
  for (const [name, read] of bodies) {
    const left = deadline - Date.now();
    const body = left > 0 ? await read(entry, left) : { error: "no time left" };
    const place = inside(name, body.text);
    if (place) return { place };
    unread ||= !!body.error;
  }
  return { unread };
}

/** One entry in full, cut to size: the response body gets the room the rest leaves. Of its messages, those after `since` that contain `text`. */
async function details(rec, entry, since, text) {
  const sent = await requestBody(entry);
  const out = {
    id: entry.id, method: entry.method, url: entry.url, type: entry.type, status: entry.status, error: entry.error, ms: entry.ms, bytes: entry.bytes, page: entry.page,
    startedBy: entry.initiator, stack: entry.frames.map((f) => `${f.name || "(anonymous)"} ${f.url}:${f.line}:${f.column}`),
    cookiesSent: entry.cookies, requestHeaders: someHeaders(entry.headers), requestBody: sent.text && fitJson(sent.text, 8000).text, noRequestBody: sent.error,
    responseHeaders: entry.responseHeaders && someHeaders(entry.responseHeaders),
  };
  let messages = rec.messages.filter((m) => m.request === entry.id && m.id > since && m.data.toLowerCase().includes((text || "").toLowerCase())).map(({ request, ...m }) => m);
  const isStream = entry.type === "websocket" || entry.type === "eventsource";
  if (isStream && Math.max(since, entry.id) < rec.dropped) out.incomplete = INCOMPLETE;
  if (messages.length) {
    const all = messages.length;
    while (size(messages) > MAX_RESULT_CHARS / 2) messages = messages.slice(Math.ceil(messages.length / 4));
    Object.assign(out, { messages, ...(messages.length < all && { earlierMessages: all - messages.length }) });
  } else if (entry.status && !isStream) {
    const body = await responseBody(entry);
    if (body.text === undefined) out.noResponseBody = body.none || body.error;
    else out.responseBody = fitJson(body.text, Math.max(1000, MAX_RESULT_CHARS - 100 - size(out))).text;
  }
  return out;
}

module.exports = {
  name: "network_log",
  description:
    "What this tab sent and received: requests with the function that started them, the names of the cookies sent, WebSocket and EventSource messages; " +
    "also from iframes and workers. Pass `since` (the networkMarker a click or execute returned, if it did, or an earlier `marker`) for what came after it, " +
    "`text` to find where a value comes from (URLs, headers, bodies, messages), `id` for one entry in full. Keeps the tab's last 1,000 requests.",
  inputSchema: {
    type: "object",
    properties: {
      since: { type: "integer", minimum: 0, description: "Only what came after this networkMarker or `marker`." },
      urlFilter: { type: "string", description: "Regex on the URL." },
      text: { type: "string", description: "Only entries that contain this (any case); foundIn says where. Response bodies: documents, XHR and fetch." },
      types: { type: "array", items: { type: "string" }, description: "document, xhr, fetch, websocket, eventsource, script, image, … Default: all but static files, which `leftOut` counts." },
      id: { type: "integer", minimum: 1, description: "One entry in full: headers as sent, bodies, call stack, messages (`since` and `text` pick which)." },
      limit: { type: "integer", default: 50, minimum: 1, maximum: 500, description: "The latest N." },
    },
  },
  async handler(_args, { page, searchMs = SEARCH_MS }) {
    const args = _args || {};
    const n = {};
    for (const [name, def, min, max] of [["since", 0, 0], ["id", undefined, 1], ["limit", 50, 1, 500]]) {
      const r = intArg("network_log", name, args[name], def, min, max);
      if (r.error) return errorResult(r.error);
      n[name] = r.value;
    }
    for (const name of ["text", "urlFilter"]) {
      if (args[name] != null && typeof args[name] !== "string") return errorResult(`network_log: ${name} must be a string (got ${JSON.stringify(args[name])})`);
    }
    let urlFilter;
    try {
      urlFilter = args.urlFilter && new RegExp(args.urlFilter);
    } catch (e) {
      return errorResult(`network_log: invalid urlFilter regex: ${e.message}`);
    }
    if (args.types != null && !Array.isArray(args.types)) return errorResult("network_log: types must be an array of strings");
    const types = args.types?.length ? new Set(args.types.map((t) => String(t).toLowerCase())) : null;

    const rec = networkRecorder(page);
    const marker = networkMarker();
    if (n.id !== undefined) {
      const entry = rec.requests.find((r) => r.id === n.id);
      return entry ? json(await details(rec, entry, n.since, args.text)) : errorResult(`network_log: no request ${n.id} in this tab's log (it keeps the last 1,000)`);
    }

    const messagesOf = new Map();
    for (const m of rec.messages) if (m.id > n.since) messagesOf.set(m.request, [...(messagesOf.get(m.request) || []), m]);
    const leftOut = {};
    let entries = rec.requests.filter((r) => r.id > n.since || messagesOf.has(r.id));
    if (urlFilter && !finishes(() => { entries = entries.filter((r) => urlFilter.test(r.url)); })) {
      return errorResult("network_log: this urlFilter takes too long: use a plain part of the URL");
    }
    entries = entries.filter((r) => {
      if (types ? types.has(r.type) : !STATIC_TYPES.has(r.type)) return true;
      if (!types) leftOut[r.type] = (leftOut[r.type] || 0) + 1;
      return false;
    });
    const foundIn = new Map();
    let bodiesNotRead = 0;
    if (args.text) {
      const deadline = Date.now() + searchMs;
      const queue = [...entries];
      await Promise.all(Array.from({ length: BODY_FETCHES }, async () => {
        for (let r = queue.pop(); r; r = queue.pop()) {
          const { place, unread } = await find(r, messagesOf.get(r.id) || [], args.text, deadline);
          if (place) foundIn.set(r.id, place);
          if (unread) bodiesNotRead++;
        }
      }));
      entries = entries.filter((r) => foundIn.has(r.id));
    }

    const requests = [];
    let used = 0;
    for (const r of entries.slice(-n.limit).reverse()) { // the latest are kept when not all fit
      const row = {
        id: r.id, method: r.method, url: fitJson(r.url, LIST_URL_CHARS).text, type: r.type, status: r.status, error: r.error, ms: r.ms,
        from: r.frames.slice(0, 3).map(frameText).join(" < ") || r.initiator,
        cookies: r.cookies.length || undefined, newMessages: messagesOf.get(r.id)?.length, foundIn: foundIn.get(r.id),
      };
      used += size(row);
      if (used > MAX_RESULT_CHARS) break;
      requests.unshift(row);
    }
    return json({
      marker, matching: entries.length, ...(requests.length < entries.length && { shown: `the latest ${requests.length}` }),
      ...(Object.keys(leftOut).length && { leftOut }), ...(bodiesNotRead && { bodiesNotRead: `${bodiesNotRead} (still loading, no longer kept by the browser, or no answer in time)` }),
      ...(n.since < rec.dropped && { incomplete: INCOMPLETE }), requests,
      ...(!rec.requests.length && Date.now() - rec.startedAt < 1000 && { note: "Recording starts with this call. Act on the page, then call again." }),
    });
  },
};
