// fingerprint_log — which script of a page checks what about the browser, as
// bot checks do (script-recorder.js).

"use strict";

const { errorResult, fitJson } = require("./_tool-args.js");
const { startRecording, recorderOf } = require("../script-recorder.js");

const ACTIONS = ["start", "read", "stop"];
const MAX_RESULT_CHARS = 30_000;
const MAX_URL_CHARS = 300;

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
    "start, open or reload the page, then read. Slows the page a little, so stop when done.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS, default: "read", description: "start begins from nothing; stop also returns the log." },
    },
  },
  async handler(_args, { page, waitMs }) {
    const action = _args?.action ?? "read";
    if (!ACTIONS.includes(action)) return errorResult(`fingerprint_log: action must be one of ${ACTIONS.join(", ")} (got ${JSON.stringify(action)})`);
    if (action === "start") {
      try {
        await startRecording(page, waitMs);
      } catch (e) {
        return errorResult(`fingerprint_log: not started: ${e.message}. A dialog may be open, or the page busy; try again.`);
      }
    }
    const recorder = recorderOf(page);
    if (!recorder) return errorResult('fingerprint_log: nothing was recorded in this tab; open the page, call this with action: "start", and reload the page');
    if (action === "stop") await recorder.stop();
    const silent = action === "read" && await recorder.readAll();
    const report = recorder.report();
    const has = (field) => action !== "start" && report.pages.some((p) => p[field]);
    const notes = [
      action === "start" && "Recording starts with the next page: open or reload it now.",
      silent && `${silent} of the page's documents and workers gave no answer (a dialog is open, or their code is busy): what they checked lately is missing. Read again later.`,
      has("watchedLate") && "watchedLate: these were not watched yet when the page's first scripts ran, as the tab still held a page with a lot in memory, or dozens of iframes loaded at once. Against the first, use a new tab (broker mode: tabs_new, then start, then open the page).",
      has("stoppedWatching") && "stoppedWatching: called over 10,000 times in the page, and left alone from then on: later calls, also by other scripts, are not in the log.",
    ].filter(Boolean);
    return { content: [{ type: "text", text: JSON.stringify({ ...shorten(report), ...(notes.length && { note: notes.join(" ") }) }) }] };
  },
};
