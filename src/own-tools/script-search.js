// script_search — find a string in the JavaScript a tab has loaded, also in
// iframes and workers and in code made with eval.
//
// V8's own search (Debugger.searchInContent) on the sessions Playwright has
// for the page, its cross-site iframes and its workers. The Debugger is on
// only while the search runs, with pauses off, so a `debugger` statement a
// site plants against developer tools does not stop the page.

"use strict";

const { errorResult, intArg, fitJson, finishes } = require("./_tool-args.js");
const { networkRecorder, within, address } = require("../network-recorder.js");

const PARALLEL = 16;
const WAIT_MS = 15_000;
const PER_SCRIPT = 5;
const MAX_URL_CHARS = 4_096; // a data: URL is the whole script
const SLOW_FILTER = new Error("this urlFilter takes too long: use a plain part of the URL");
const MAX_RESULT_CHARS = 30_000;

const searches = new WeakMap(); // session → its latest search
/** One search of a session at a time, also after a search that was given up on: the first to end would switch the Debugger off under the other. */
function inTurn(session, run) {
  const turn = (searches.get(session) || Promise.resolve()).then(run);
  searches.set(session, turn.catch(() => {}));
  return turn;
}

async function searchSession(session, urlFilter, search) {
  const scripts = [];
  const onScript = (s) => scripts.push(s);
  const onPaused = () => session.send("Debugger.resume").catch(() => {}); // one that began before pauses were off
  session.on("Debugger.scriptParsed", onScript);
  session.on("Debugger.paused", onPaused);
  try {
    await Promise.all([session.send("Debugger.enable"), session.send("Debugger.setSkipAllPauses", { skip: true })]);
    // not what extensions and Playwright run in worlds of their own
    let queue = scripts.filter((s) => s.executionContextAuxData?.type !== "isolated");
    if (urlFilter && !finishes(() => { queue = queue.filter((s) => urlFilter.test(s.url.slice(0, MAX_URL_CHARS))); })) throw SLOW_FILTER;
    const searched = queue.length;
    const hits = [];
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        const { result } = await session.send("Debugger.searchInContent", { scriptId: s.scriptId, ...search }).catch(() => ({ result: [] })); // collected meanwhile
        if (result.length) hits.push({ script: s, lines: result });
      }
    }));
    return { searched, hits };
  } finally {
    session.off("Debugger.scriptParsed", onScript);
    session.off("Debugger.paused", onPaused);
    await session.send("Debugger.disable").catch(() => {});
  }
}

module.exports = {
  name: "script_search",
  description:
    "Find a string (a header name, an endpoint, a function) in the JavaScript this tab has loaded: files, inline code, eval, iframes, workers. " +
    "Returns the script's URL, line:column and the code around each match.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      regex: { type: "boolean", default: false, description: "`.*` is slow on minified code." },
      caseSensitive: { type: "boolean", default: false },
      urlFilter: { type: "string", description: "Regex on the script's URL." },
      contextChars: { type: "integer", default: 120, minimum: 0, maximum: 5000, description: "Code shown on each side of a match." },
      limit: { type: "integer", default: 30, minimum: 1, maximum: 200 },
    },
    required: ["query"],
  },
  async handler(_args, { page, waitMs = WAIT_MS }) {
    const args = _args || {};
    if (typeof args.query !== "string" || args.query === "") return errorResult("script_search: query must be a non-empty string");
    const n = {};
    for (const [name, def, min, max] of [["contextChars", 120, 0, 5000], ["limit", 30, 1, 200]]) {
      const r = intArg("script_search", name, args[name], def, min, max);
      if (r.error) return errorResult(r.error);
      n[name] = r.value;
    }
    let match;
    let urlFilter;
    try {
      match = new RegExp(args.regex ? args.query : args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), args.caseSensitive ? "g" : "gi");
      urlFilter = args.urlFilter && new RegExp(args.urlFilter);
    } catch (e) {
      return errorResult(`script_search: invalid regex: ${e.message}`);
    }

    const search = { query: args.query, isRegex: !!args.regex, caseSensitive: !!args.caseSensitive };
    const sessions = [...networkRecorder(page).manager._sessions.keys()].filter((s) => !s._closed); // Playwright keeps those of ended workers
    let slowFilter = false;
    const results = await Promise.all(sessions.map((s) => within(waitMs, inTurn(s, () => searchSession(s, urlFilter, search))).catch((e) => { // an iframe or worker may go away meanwhile, or be stuck
      slowFilter ||= e === SLOW_FILTER;
      return null;
    })));
    if (slowFilter) return errorResult(`script_search: ${SLOW_FILTER.message}`);
    const notSearched = results.filter((r) => r === null).length;
    if (notSearched === results.length) return errorResult("script_search: the page gave no answer (a dialog is open, its code is busy, or it is closing or navigating); try again");

    const matches = [];
    let total = 0;
    let used = 0;
    const finished = finishes(() => {
      for (const { script, lines } of results.flatMap((r) => r?.hits || [])) {
        let inScript = 0;
        for (const { lineNumber, lineContent } of lines) {
          for (const m of lineContent.matchAll(match)) {
            if (!m[0]) continue; // a regex like a* also matches nothing, everywhere
            total++;
            if (++inScript > PER_SCRIPT || matches.length >= n.limit || used > MAX_RESULT_CHARS) continue;
            // lines are counted from where the script starts, which for an inline one is somewhere in the page
            const column = m.index + (lineNumber === 0 ? script.startColumn : 0);
            const from = Math.max(0, m.index - n.contextChars);
            const row = {
              url: fitJson(address(script.url) || "(no URL: eval code, or a helper the relay runs in the page)", 300).text, at: `${script.startLine + lineNumber + 1}:${column + 1}`,
              text: lineContent.slice(from, m.index + m[0].length + n.contextChars).trim(),
            };
            used += JSON.stringify(row).length;
            matches.push(row);
          }
        }
      }
    });
    const scriptsSearched = results.reduce((sum, r) => sum + (r?.searched || 0), 0);
    return { content: [{ type: "text", text: JSON.stringify({
      scriptsSearched, ...(notSearched && { notSearched: `${notSearched} of ${results.length} frames and workers gave no answer (a dialog is open, their code is busy, or they are gone)` }), total, ...(matches.length < total && { shown: `${matches.length} (at most ${PER_SCRIPT} per script)` }), ...(!finished && { stopped: "This regex takes too long on these scripts: there may be more matches. A plain string, or [^;]* in place of .*, is faster." }), matches,
      ...(total === 0 && finished && { note: "Not in the scripts loaded so far. That does not mean the site doesn't use it: a script may load later, one that ran once may be gone from memory, and a name can be put together while the code runs. network_log shows which function sent a request." }),
    }) }] };
  },
};
