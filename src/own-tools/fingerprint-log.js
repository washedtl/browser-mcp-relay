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
  const shown = pages.toReversed().map(({ url, scripts }) => {
    const fits = [];
    for (const s of scripts) {
      const row = { ...s, script: fitJson(s.script, MAX_URL_CHARS).text };
      left -= JSON.stringify(row).length;
      if (left < 0) break;
      fits.push(row);
    }
    return { url: fitJson(url, MAX_URL_CHARS).text, scripts: fits, ...(fits.length < scripts.length && { notShown: `${scripts.length - fits.length} scripts with fewer checks` }) };
  });
  return { ...report, pages: shown.toReversed() };
}

module.exports = {
  name: "fingerprint_log",
  description:
    "Record which script of a site checks what about the browser (navigator, screen, canvas, WebGL, audio, fonts, …), as bot checks do; also in iframes, workers and generated code. " +
    "start, open or reload the page, then read. Slows such calls by milliseconds, so stop when done.",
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
    if (!recorder) return errorResult('fingerprint_log: nothing was recorded in this tab; call it with action: "start", then open or reload the page');
    if (action === "stop") await recorder.stop();
    return { content: [{ type: "text", text: JSON.stringify({
      ...shorten(recorder.report()),
      ...(action === "start" && { note: "Recording. Open or reload the page now: only then are the checks of its first scripts seen." }),
    }) }] };
  },
};
