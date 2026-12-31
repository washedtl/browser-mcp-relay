// site_report — what the site in a tab runs on, told from what the tab has
// received already (network-recorder.js) and one look at the page itself. It
// asks the site for nothing. The signs are in _site-rules.js.
//
// Names only: the report has no cookie, header, body or query values, except
// the part of a response header that a rule matched.

"use strict";

const { errorResult, fitJson } = require("./_tool-args.js");
const { openPage, within } = require("../network-recorder.js");
const RULES = require("./_site-rules.js");

const WAIT_MS = 5_000; // for the page's answer
const MAX_RESULT_CHARS = 28_000;
const MAX_WHERE_CHARS = 160;
const MAX_NAMES = 12; // of a route's parameters or operations, of a finding's cookies
const MAX_NAME_CHARS = 60;
const MAX_HOSTS = 30;
const MAX_ANSWERS = 1000; // of each kind, from the page
const MAX_URL_CHARS = 4096;
const MAX_LOOKS = 3; // at a page that navigates meanwhile
const API_TYPES = new Set(["xhr", "fetch", "websocket", "eventsource"]);
const CODE_TYPES = new Set(["script", "stylesheet"]);
const DATA_SERVICES = new Set(["search", "backend"]); // hold the site's own data
const NOT_API = /^(image|video|audio|font)\/|^text\/css|javascript|mpegurl|wasm/i; // files that are read with fetch()

/** The part of a host name that is one owner's: "shop.co.uk" of "www.shop.co.uk". A guess without the browser's list of suffixes, right for the usual ones. */
function siteOf(host) {
  if (/^[\d.]+$|:/.test(host)) return host; // an IP address
  const parts = host.split(".");
  return parts.slice(/\.(com?|org|net|gov|ac|edu)\.[a-z]{2}$/.test(host) ? -3 : -2).join(".");
}

const isVersion = (s) => /^v\d+$/i.test(s) || /^\d{4}-\d{2}(-\d{2})?$/.test(s);
const isId = (s) => /^\d+$/.test(s) || /\d{5}/.test(s) || /^B0[A-Z0-9]{8}$/.test(s) || /^(?=[a-f]*\d)[\da-f]{8,}$/.test(s) || (/^[\w~-]{16,}$/.test(s) && s.replace(/\D/g, "").length > 2);
/** The path with its ids collapsed; a version stays when it looks like one (v2, 2026-07). */
const routeOf = (pathname) => pathname.split("/").map((part) => {
  const [, name, ext] = /^(.*?)(\.[a-z]{2,5})?$/.exec(part) || [null, part];
  return isId(name) && !isVersion(name) ? `{id}${ext || ""}` : part;
}).join("/");

const short = (s) => fitJson(s, MAX_WHERE_CHARS).text;
const plural = (word, list) => `${word}${list.length > 1 ? "s" : ""}: ${list.slice(0, MAX_NAMES).map((name) => name.slice(0, MAX_NAME_CHARS)).join(", ")}${list.length > MAX_NAMES ? ", …" : ""}`;

/** Runs in the page: which of the rules' signs it has. */
function look({ selectors, globals, patterns }) {
  const part = (read) => { try { return read(); } catch { return []; } }; // a page can break what one of them uses
  return {
    dom: part(() => selectors.filter((s) => document.querySelector(s))),
    globals: part(() => globals.filter((name) => Object.hasOwn(window, name))), // own: an element with this id is on window too
    props: part(() => { // the first name for each pattern
      const names = [];
      let wanted = patterns.map((source) => new RegExp(source));
      for (const element of document.querySelectorAll("*")) {
        for (const name of Object.getOwnPropertyNames(element)) wanted = wanted.filter((regex) => !regex.test(name) || !names.push(name));
      }
      return names;
    }),
    urls: part(() => performance.getEntriesByType("resource").map((e) => e.name)),
  };
}
const signsOf = (kind) => Object.values(RULES).flat().flatMap((rule) => [rule[kind], rule.maybe?.[kind]]).filter(Boolean).flat();
const LOOK_FOR = { selectors: signsOf("dom"), globals: signsOf("global"), patterns: signsOf("prop").map((regex) => regex.source) };
/** The page's answer can be anything: it can tamper with it. */
const strings = (value) => (Array.isArray(value) ? value.slice(0, MAX_ANSWERS).filter((v) => typeof v === "string" && v.length <= MAX_URL_CHARS) : []);

/** The host of the page that sent it. A document's own address is all its request says, so for an iframe that is who embeds it, when the browser tells (Referer). */
function senderOf(r) {
  const header = (name) => Object.entries(r.headers).find(([h]) => h.toLowerCase() === name)?.[1];
  try { return new URL(r.type === "document" ? header("referer") : r.page || header("origin")).hostname; } catch { return ""; } // a worker's request names none
}

/** One request as the rules see it, or null for one that went to no server (blob:, chrome-extension:). */
function asSeen(url, site, r, document) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^(https?|wss?):$/.test(u.protocol)) return null;
  const sender = r && r.requestId !== document?.requestId ? senderOf(r) : "";
  const answered = new Map(Object.entries(r?.responseHeaders || {}).map(([name, value]) => [name.toLowerCase(), value]));
  return { r, u, answered, isPage: !!r && r.requestId === document?.requestId, host: u.hostname, where: u.host + u.pathname, own: siteOf(u.hostname) === site, frame: sender && siteOf(sender) !== site ? sender : null };
}

/** What shows a sign: [{q?: the request, text?}]. */
const FIND = {
  host: (names, { requests }) => requests.filter((q) => names.some((h) => q.host === h || q.host.endsWith(`.${h}`))).map((q) => ({ q })),
  url: (regex, { requests }) => requests.filter((q) => regex.test(q.where)).map((q) => ({ q })),
  api: (regex, { requests }) => requests.filter((q) => API_TYPES.has(q.r?.type) && regex.test(q.where)).map((q) => ({ q })),
  body: (regex, { requests }) => requests.filter((q) => q.r?.body && regex.test(q.r.body)).map((q) => ({ q })),
  sends: (regex, { requests }) => requests.flatMap((q) => Object.keys(q.r?.headers || {}).filter((h) => regex.test(h)).map((h) => ({ q, text: `request header: ${h.slice(0, MAX_NAME_CHARS)}` }))),
  header: (wanted, { requests }) => requests.filter((q) => q.own).flatMap((q) => Object.entries(wanted).flatMap(([name, sign]) => {
    const value = q.answered.get(name);
    if (value === undefined || (sign !== true && !sign.test(value))) return [];
    return [{ q, text: `response header of ${q.isPage ? q.host : short(q.where)}: ${name}${sign === true ? "" : `: ${short(value.match(sign)[0])}`}` }];
  })),
  cookie: (regex, { cookies }) => { const found = cookies.filter((c) => regex.test(c)); return found.length ? [{ text: plural("cookie", found) }] : []; },
  dom: (selectors, { seen }) => selectors.filter((s) => seen.dom.includes(s)).map((s) => ({ text: `in the page: ${s}` })),
  global: (names, { seen }) => names.filter((g) => seen.globals.includes(g)).map((g) => ({ text: `in the page: window.${g}` })),
  prop: (regex, { seen }) => seen.props.filter((p) => regex.test(p)).map((p) => ({ text: `in the page: elements with ${short(p)}` })),
};
const NAMES_REQUEST = new Set(["host", "url", "api", "body"]); // these signs say what the request itself is

const textOf = ({ q, text }) => (text || `request: ${short(q.where)}${/BLOCKED_BY_CLIENT/.test(q.r?.error) ? " (blocked by the browser)" : ""}`) + (q?.frame ? ` (in an iframe from ${q.frame})` : "");

/** What the rule finds, or null: one piece of evidence for each kind of sign. */
function judge({ name, what, maybe = {}, ...signs }, facts, section) {
  // An image or an answer of another site shows what that site was built with; code this page loads from there is part of it.
  const elsewhere = ({ q }) => !!q && (!!q.frame || (section === "builtWith" && !q.own && !CODE_TYPES.has(q.r?.type)));
  const evidence = [];
  let sure = false;
  for (const [weak, kinds] of [[false, signs], [true, maybe]]) {
    for (const [kind, wanted] of Object.entries(kinds)) {
      const found = FIND[kind](wanted, facts);
      if (!found.length) continue;
      const best = found.find((f) => !elsewhere(f)) || found[0];
      const text = textOf(best);
      if (!(weak && sure) && !evidence.includes(text)) evidence.push(text);
      sure ||= !weak && kind !== "cookie" && !elsewhere(best);
      if (!NAMES_REQUEST.has(kind)) continue;
      for (const { q } of found) {
        q.known = true;
        // the product's own traffic and not an API of the site; a service's own site has it as its API
        q.product ||= section === "botProtection" || (section === "services" && !DATA_SERVICES.has(what) && !(q.own && kind === "host"));
      }
    }
  }
  return evidence.length ? { name, what, certainty: sure ? "sure" : "likely", evidence } : null;
}

const operationsOf = (r, u) => [
  ...Object.entries(r.headers).filter(([h]) => /^x-apollo-operation-name$/i.test(h)).map(([, name]) => name),
  ...[...(r.body || "").matchAll(/"operationName"\s*:\s*"([^"]*)"/g)].map((m) => m[1]),
  ...u.searchParams.getAll("operationName"),
].filter((name) => /^[\w.-]{1,100}$/.test(name)); // anything else is no name
/** The names of the query's parameters. One without a name is a bare value, and so is a long one with nothing after its "=": that is how base64 ends. */
const paramsOf = (u) => u.search.slice(1).split("&").filter(Boolean).map((part) => (/^([^=]*|[^=]{16,}=|[^=]*={2,})$/.test(part) ? "(no name)" : [...new URLSearchParams(part).keys()][0]));

/** {apis, callsLeftOut}: the requests for data by route, the site's own first, and how many went to recognised products. */
function apisOf(requests) {
  const routes = new Map();
  let callsLeftOut = 0;
  for (const { r, u, own, frame, product } of requests) {
    if (!r || !API_TYPES.has(r.type) || NOT_API.test(r.mimeType || "")) continue;
    if (product) { callsLeftOut++; continue; }
    const path = routeOf(u.pathname);
    const name = `${r.method} ${r.type === "websocket" ? `${u.protocol}//` : ""}${u.host}${path}`;
    const key = `${name} ${frame}`;
    const route = routes.get(key) || { name, own, frame, calls: 0, status: new Set(), params: new Set(), operations: new Set() };
    routes.set(key, route);
    route.calls++;
    route.status.add(r.status || (r.error ? "failed" : "no answer yet"));
    for (const param of paramsOf(u)) route.params.add(param.slice(0, 40));
    for (const operation of operationsOf(r, u)) route.operations.add(operation);
    route.example = path === u.pathname ? undefined : short(u.pathname);
    route.id = r.id;
  }
  const some = (set) => (set.size ? [...set].slice(0, MAX_NAMES).concat(set.size > MAX_NAMES ? "…" : []) : undefined);
  const apis = [...routes.values()].sort((a, b) => b.own - a.own || b.calls - a.calls).map(({ name, frame, calls, status, params, operations, example, id }) => (
    { route: short(name), iframe: frame || undefined, calls, status: [...status], params: some(params), operations: some(operations), example, id }));
  return { apis, callsLeftOut };
}

module.exports = {
  name: "site_report",
  description:
    "What the site in this tab runs on: bot protection, hosting, framework, outside services, and the API routes it called (ids collapsed; `id` is for network_log; calls to other recognised services are only counted). " +
    "Each finding has its evidence and is `sure` or `likely`. Knows only what the tab has loaded: use the page first (search, open a product, add to cart). Sends nothing.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, { page, waitMs = WAIT_MS }) {
    const notes = [];
    let open;
    let address;
    let answer;
    let cookies;
    for (let n = 1; ; n++) {
      const { id, url } = openPage(page);
      try { address = new URL(url); } catch { address = null; }
      if (address?.protocol === "chrome-error:") return errorResult("site_report: the page did not load: the site could not be reached, or refused without a page of its own. network_log shows what came back.");
      if (!/^https?:$/.test(address?.protocol)) return errorResult(`site_report: this tab shows ${short(url || "nothing")}, not a website: open the site first`);
      answer = await within(waitMs, page.evaluate(look, LOOK_FOR)).catch(() => null);
      cookies = [...new Set((await page.context().cookies(url)).map((c) => c.name))];
      open = openPage(page);
      if (open.id === id) break; // all of it is of one page
      if (n === MAX_LOOKS) return errorResult("site_report: this tab keeps navigating: try again once the page has loaded");
    }
    if (!answer) notes.push("The page itself could not be read (a dialog is open, its code is busy, or it is still loading): this is from its traffic only.");
    const seen = Object.fromEntries(["dom", "globals", "props", "urls"].map((key) => [key, strings(answer?.[key])]));
    const { document, dropped } = open;
    if (!document) notes.push("This page loaded before recording began: its own response (hosting) and early requests are missing. Reload the page and call again.");
    if (dropped) notes.push("This page made more than 1,000 requests, which is all the log keeps: the earliest ones after the page itself are missing. For those, reload and call again sooner.");
    const site = siteOf(address.hostname);
    const requests = open.requests.map((r) => asSeen(r.url, site, r, document)).filter(Boolean);
    const listed = new Set(requests.map((q) => q.where));
    for (const url of seen.urls) {
      const q = asSeen(url, site);
      if (q && !listed.has(q.where)) requests.push(q);
    }

    const out = { page: address.origin + short(address.pathname), status: document?.status };
    for (const [section, rules] of Object.entries(RULES)) out[section] = rules.map((rule) => judge(rule, { requests, cookies, seen }, section)).filter(Boolean);
    if ([403, 412, 429, 503].includes(out.status)) notes.push(`The site answered ${out.status} for this page: it probably blocked this browser, so most of the site is not in here.`);
    if (!out.botProtection.length) notes.push("No bot protection recognised so far. That does not prove there is none: it may only show on a login, a search or a checkout, or be one this tool has no rule for.");
    const { apis, callsLeftOut } = apisOf(requests);
    out.apis = apis;
    if (callsLeftOut) out.callsLeftOut = callsLeftOut;
    const others = new Map();
    for (const q of requests) if (!q.own && !q.known) others.set(q.host, (others.get(q.host) || 0) + 1);
    const hosts = [...others].sort((a, b) => b[1] - a[1]);
    if (hosts.length) out.otherHosts = Object.fromEntries(hosts.slice(0, MAX_HOSTS)); // no rule knows them
    if (hosts.length > MAX_HOSTS) out.otherHostsNotShown = hosts.length - MAX_HOSTS;
    if (notes.length) out.notes = notes;

    let left = MAX_RESULT_CHARS - JSON.stringify({ ...out, apis: [] }).length;
    const fits = out.apis.findIndex((a) => (left -= JSON.stringify(a).length + 1) < 0);
    if (fits >= 0) {
      out.apisNotShown = out.apis.length - fits;
      out.apis = out.apis.slice(0, fits);
    }
    return { content: [{ type: "text", text: JSON.stringify(out) }] };
  },
  routeOf,
  siteOf,
};
