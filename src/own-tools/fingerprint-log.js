// fingerprint_log — which script of a page checks what about the browser, as
// bot checks do (script-recorder.js).

"use strict";

const { errorResult, fitJson } = require("./_tool-args.js");
const { hasOwnContext, newTabId, RECORDED } = require("./_tabs.js");
const { startRecording, recorderOf } = require("../script-recorder.js");

const ACTIONS = ["start", "read", "stop"];
const MAX_RESULT_CHARS = 30_000;
const MAX_URL_CHARS = 300;
const ELSEWHERE = "To go on, open another page in it and start again, or start without a tabId.";

/** The report, shortened to what fits: the newest page first, and of each page the scripts that check the most. */
function shorten({ pages, ...report }) {
  let left = MAX_RESULT_CHARS;
  const shown = pages.toReversed().map(({ url, scripts, ...rest }) => {
    const fits = [];
    left -= JSON.stringify(rest).length;
    for (const s of scripts) {
      const row = { ...s, script: fitJson(s.script, MAX_URL_CHARS).text };
      left -= JSON.stringify(row).length;
      if (left < 0) break;
      fits.push(row);
    }
    return { url: fitJson(url, MAX_URL_CHARS).text, scripts: fits, ...rest, ...(fits.length < scripts.length && { notShown: `${scripts.length - fits.length} of ${scripts.length} scripts, as the report would get too long` }) };
  });
  return { ...report, pages: shown.toReversed() };
}

module.exports = {
  name: "fingerprint_log",
  description:
    "Record which script of a site checks what about the browser (navigator, screen, canvas, WebGL, audio, fonts, …), as bot checks do; also in iframes, workers and generated code. " +
    "start opens a new tab for it, not logged in, and returns its tabId: open the page there, then read (legacy mode: start, then reload the page). Slows the page a little, so stop when done.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS, default: "read", description: "start begins from nothing; stop also returns the log." },
    },
  },
  async handler(_args, { page, registry, connId, waitMs }) {
    let tabId = _args?.tabId ?? "main";
    const action = _args?.action ?? "read";
    if (!ACTIONS.includes(action)) return errorResult(`fingerprint_log: action must be one of ${ACTIONS.join(", ")} (got ${JSON.stringify(action)})`);
    if (action === "start") {
      if (registry?.scope === "context" && page.url() === "about:blank") return errorResult("fingerprint_log: open the page first, then start, then reload it: in legacy mode the first page opens in another tab than this one.");
      // Other tabs of the shared Brave must not notice (inOwnContext, window-pages.js). In legacy mode it belongs to one session, and upstream's tools can't act in a second tab.
      const opened = registry?.scope === "connection" && !hasOwnContext(tabId) && newTabId(RECORDED);
      if (opened) {
        tabId = opened;
        ({ page } = await registry.getCtx(connId, tabId));
      }
      try {
        await startRecording(page, waitMs);
      } catch (e) {
        if (opened) await registry.closeTab(connId, opened);
        return errorResult(`fingerprint_log: not started: ${e.message ? `${e.message}. A dialog may be open, or the page busy; try again.` : `the tab has crashed or closed. ${ELSEWHERE}`}`);
      }
      if (recorderOf(page).gaveUp) return errorResult(`fingerprint_log: not started: the page open in this tab has too many scripts (over 20,000). ${ELSEWHERE}`);
    }
    const recorder = recorderOf(page);
    if (!recorder) return errorResult('fingerprint_log: nothing was recorded in this tab. Pass the tabId that action: "start" gave, or start now.');
    if (action === "stop") await recorder.stop();
    const silent = action === "read" && await recorder.readAll();
    const report = recorder.report();
    const has = (field) => action !== "start" && report.pages.some((p) => p[field]);
    const notes = [
      action === "start" && (hasOwnContext(tabId)
        ? `Recording in tab ${tabId}. Pass this tabId on every call: open the page there now, then read. The tab has its own cookies and is not logged in anywhere; close it with tabs_close when done.`
        : "Recording starts with the next page: open or reload it now."),
      silent && `${silent} of the page's documents and workers gave no answer (a dialog is open, or their code is busy): what they checked lately is missing. Read again later.`,
      has("watchedLate") && "watchedLate: these were not watched yet when the page's first scripts ran, as the tab still held a page with a lot in memory, or dozens of iframes loaded at once. It helps to start once more without a tabId (in broker mode that opens a new tab).",
      has("stoppedWatching") && "stoppedWatching: called over 10,000 times in the page, and left alone from then on: later calls, also by other scripts, are not in the log.",
      action !== "start" && recorder.gaveUp && "Recording ended by itself: the page makes too many scripts (over 20,000), or checks the browser without end (over 50,000 times in ten seconds), and to record all that would hold up the relay. What was seen until then is listed. " + ELSEWHERE,
    ].filter(Boolean);
    return { content: [{ type: "text", text: JSON.stringify({ ...(action === "start" && hasOwnContext(tabId) && { tabId }), ...shorten(report), ...(notes.length && { note: notes.join(" ") }) }) }] };
  },
};
