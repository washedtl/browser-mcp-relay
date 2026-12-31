// script-recorder.js — which script reads what about the browser, for
// fingerprint_log, and the scripts a page has, for script_search and
// scripts_save.
//
// The recorder sets breakpoints on the browser's own functions (the getter of
// navigator.webdriver, canvas.toDataURL, …: fingerprint-reads.js). At each
// call the Debugger pauses, names the script that called, and goes on. The
// functions themselves stay as they are, so a page that inspects them finds
// nothing; what it could notice is that a call takes milliseconds.
//
// It uses the CDP sessions Playwright has for the page, its cross-site iframes
// and its workers (as network-recorder.js does), and sets the breakpoints
// before the first script runs:
//   page    a script of ours at the start of each document stops with
//           `debugger`, and goes on once they are set. In the main frame only:
//           Brave crashes when an iframe's document stops while the page is
//           still creating it.
//   iframe  of another site: the same, once, for the frame the session is for.
//   worker  waits to be started anyway, and is started a moment later.

"use strict";

const { networkRecorder, within, address } = require("./network-recorder.js");
const { READS, collect } = require("./fingerprint-reads.js");

const OWN_URL = "browser-mcp-relay-recorder.js"; // names our script to the Debugger; pages don't see it
const LIST = `(${collect})(${JSON.stringify(READS)}).functions`;
const stopAtStart = (when) => `${when} { const functions = ${LIST}; debugger; }\n//# sourceURL=${OWN_URL}`;

const MAX_PAGES = 5;
const MAX_SCRIPTS = 20_000; // of one session
const KEEP_BYTES = 1e8; // of scripts that ran once and are gone from the page
const WAIT_MS = 15_000;
const ARM_MS = 3_000; // for as long, at most, a page or worker waits to start
// A function called this often gets a rest, twice as long each time: a page
// that reads one in a loop would hardly get on.
const BURST = 25;
const REST_MS = 250;
const MAX_REST_MS = 60_000;

const NO_URL = "(no URL: a setTimeout string, a javascript: link, or what the relay itself runs in the page)";

const turns = new WeakMap(); // session or recorder → its latest turn
/** One at a time, also after one that was given up on: the first to end would switch the Debugger off under the other. */
function inTurn(key, run) {
  const turn = (turns.get(key) || Promise.resolve()).then(run);
  turns.set(key, turn.catch(() => {}));
  return turn;
}

/** What we keep of a Debugger.scriptParsed event. */
function describe(e) {
  const url = e.hasSourceURL ? e.embedderName : e.url; // a script can give itself a name
  const kind = e.scriptLanguage === "WebAssembly" ? "wasm" : !url ? "generated" : e.startLine || e.startColumn ? "inline" : "file";
  return {
    scriptId: e.scriptId, url: url || e.url, kind, startLine: e.startLine, startColumn: e.startColumn, hash: e.hash,
    frameId: e.executionContextAuxData?.frameId, isolated: e.executionContextAuxData?.type === "isolated", // an extension's, or Playwright's own
    madeBy: e.stackTrace?.callFrames[0]?.scriptId, // only told while the Debugger is on
  };
}

/** The file or inline script that generated code comes from; the code itself when nothing is known to have made it. */
function origin(scripts, script) {
  let from = script;
  while (from?.madeBy && (from.kind === "generated" || from.kind === "wasm")) from = scripts.get(from.madeBy);
  return from;
}

/** Not ours, nor of an extension or Brave's ad blocker, which add code to the page from a world of their own. */
function isSites(scripts, s) {
  const from = origin(scripts, s);
  return !s.isolated && !from?.isolated && from?.url !== OWN_URL;
}

const kindOf = ({ isMain }) => (isMain ? "page" : isMain === undefined ? "worker" : "iframe"); // Playwright gives no isMain for a worker
/** Where a script runs: undefined for the page itself. */
const placeOf = (manager, kind, script) => (kind !== "page" ? kind : script.frameId === manager._page.mainFrame()._id ? undefined : "iframe");

class ScriptRecorder {
  constructor(page) {
    this.page = page;
    this.recording = false;
    this.pages = []; // {url, whole, scripts: key → {script, in, made, checks}, tooLow}, the newest last
    this.targets = new Map(); // session → target
    this.manager = networkRecorder(page).manager;
    const { manager } = this;
    const { addSession } = manager;
    manager.addSession = (session, workerFrame, isMain) => {
      if (this.recording) this.attachNew(session, kindOf({ isMain }));
      return addSession.call(manager, session, workerFrame, isMain);
    };
  }

  start(waitMs = WAIT_MS) { return inTurn(this, () => this.begin(waitMs)); }
  stop() { return inTurn(this, () => this.end()); }

  async begin(waitMs) {
    if (this.recording) await this.end();
    this.recording = true;
    this.pages = [newPage(this.page.url(), false)];
    await Promise.all([...this.manager._sessions.values()].filter(({ session }) => !session._closed).map(async ({ session, isMain }) => {
      const kind = kindOf({ isMain });
      try {
        await within(waitMs, this.attachOpen(session, kind));
      } catch (e) {
        if (kind !== "page") return; // gone meanwhile, or busy
        this.end(); // done when the page answers again
        throw e;
      }
    }));
  }

  async end() {
    this.recording = false;
    const targets = [...this.targets.values()];
    this.targets.clear();
    await Promise.all(targets.map(({ session, off, startScript }) => within(WAIT_MS, inTurn(session, async () => {
      try {
        await session.send("Debugger.disable"); // takes the breakpoints with it
      } finally {
        off(); // not before: a page that stopped at one meanwhile has to go on
      }
      const added = await startScript;
      if (added) await session.send("Page.removeScriptToEvaluateOnNewDocument", added);
    })).catch(() => {}))); // the page, iframe or worker is gone
  }

  /** The session's scripts while it is recorded, else undefined. */
  scriptsOf(session) { return this.targets.get(session)?.scripts; }

  /** Whether the page open now is recorded from its start. */
  wholePage() { return this.recording && this.pages.at(-1).whole; }

  target(session, kind) {
    const t = {
      session, kind, page: this.pages.at(-1),
      scripts: new Map(), // scriptId → describe()
      functions: new Map(), // name → its objectId
      names: new Map(), // breakpointId → name
      calls: new Map(), // name → how many, in this document
    };
    const onScript = (e) => {
      t.scripts.set(e.scriptId, describe(e));
      if (t.scripts.size > MAX_SCRIPTS) t.scripts.delete(t.scripts.keys().next().value);
    };
    const onPaused = (e) => this.paused(t, e);
    session.on("Debugger.scriptParsed", onScript);
    session.on("Debugger.paused", onPaused);
    t.off = () => { session.off("Debugger.scriptParsed", onScript); session.off("Debugger.paused", onPaused); };
    this.targets.set(session, t);
    return t;
  }

  async attachOpen(session, kind) {
    const t = this.target(session, kind);
    await inTurn(session, () => session.send("Debugger.enable", { maxScriptsCacheSize: KEEP_BYTES }));
    if (kind === "page") t.startScript = session.send("Page.addScriptToEvaluateOnNewDocument", { source: stopAtStart("if (window === top)") });
    await t.startScript;
    await this.armRunning(t);
    if (!t.names.size) throw t.refused || new Error("the page has none of the functions to watch");
  }

  /** An iframe or a worker that has not run anything yet. Playwright starts it right after this, so all has to be sent at once. */
  attachNew(session, kind) {
    const t = this.target(session, kind);
    const enabled = session.send("Debugger.enable", { maxScriptsCacheSize: KEEP_BYTES });
    enabled.catch(() => {}); // gone already, as below
    if (kind === "iframe") {
      t.startScript = session.send("Page.addScriptToEvaluateOnNewDocument", { source: stopAtStart("") });
      t.startScript.catch(() => {});
      return;
    }
    const armed = within(ARM_MS, this.armRunning(t)).catch(() => {});
    const { send } = session;
    session.send = (method, params) => {
      if (method !== "Runtime.runIfWaitingForDebugger") return send.call(session, method, params);
      session.send = send;
      return armed.then(() => send.call(session, method, params));
    };
  }

  async armRunning(t) {
    const { result } = await t.session.send("Runtime.evaluate", { expression: `${LIST}\n//# sourceURL=${OWN_URL}` });
    await this.arm(t, result.objectId);
  }

  async arm(t, objectId) {
    const { result } = await t.session.send("Runtime.getProperties", { objectId, ownProperties: true });
    await Promise.all(result.filter((p) => p.value?.type === "function").map((p) => {
      t.functions.set(p.name, p.value.objectId);
      return this.watch(t, p.name);
    }));
  }

  async watch(t, name) {
    try {
      const { breakpointId } = await t.session.send("Debugger.setBreakpointOnFunctionCall", { objectId: t.functions.get(name) });
      t.names.set(breakpointId, name);
    } catch (e) { // it still has the one from the document before, or its page is gone
      t.refused = e;
    }
  }

  async paused(t, { callFrames: [frame], hitBreakpoints = [] }) {
    const script = t.scripts.get(frame?.location.scriptId);
    try {
      const recording = this.targets.get(t.session) === t;
      if (recording && script?.url === OWN_URL) await within(ARM_MS, this.documentStart(t, frame.callFrameId));
      else if (recording) for (const id of hitBreakpoints) this.count(t, id, script);
    } catch { /* the tab went on to another page meanwhile */ }
    t.session.send("Debugger.resume").catch(() => {});
  }

  async documentStart(t, callFrameId) {
    const evaluate = async (expression) => (await t.session.send("Debugger.evaluateOnCallFrame", { callFrameId, expression })).result;
    if (t.kind === "page") {
      const { value: url } = await evaluate("location.href");
      t.page = newPage(url, true);
      this.pages = [...this.pages.filter((p) => p.scripts.size).slice(1 - MAX_PAGES), t.page];
      t.calls.clear();
    } else {
      // once: the next to come would be of the frames inside it
      await t.session.send("Page.removeScriptToEvaluateOnNewDocument", await t.startScript);
      t.startScript = undefined;
    }
    const { objectId } = await evaluate("functions");
    if (t.kind === "page") t.scripts = new Map(); // nothing of this document has run yet
    await this.arm(t, objectId);
  }

  count(t, breakpointId, script) {
    const name = t.names.get(breakpointId);
    if (!name) return;
    const calls = (t.calls.get(name) || 0) + 1;
    t.calls.set(name, calls);
    if (calls % BURST === 0) this.rest(t, name, breakpointId, Math.min(REST_MS * 2 ** (calls / BURST - 1), MAX_REST_MS));
    if (!script || !isSites(t.scripts, script)) return;

    const from = origin(t.scripts, script);
    const known = from?.kind === "file" || from?.kind === "inline";
    const label = known ? address(from.url).split("#")[0] + (from.kind === "inline" ? " (inline)" : "") : NO_URL;
    const generated = known && from !== script;
    const where = placeOf(this.manager, t.kind, script);
    const key = JSON.stringify([label, generated, where]);
    let entry = t.page.scripts.get(key);
    if (!entry) t.page.scripts.set(key, entry = { script: label, in: where, made: new Set(), checks: {} });
    if (generated) entry.made.add(script);
    entry.checks[name] = (entry.checks[name] || 0) + 1;
  }

  rest(t, name, breakpointId, ms) {
    t.page.tooLow.add(name);
    t.session.send("Debugger.removeBreakpoint", { breakpointId }).catch(() => {});
    setTimeout(() => { if (this.targets.get(t.session) === t) this.watch(t, name); }, ms).unref();
  }

  /** {recording, pages: [{url, scripts: [{script, in?, generated?, checks}]}], countsTooLow?}, the scripts with the most kinds of checks first. */
  report() {
    const pages = this.pages.filter((p) => p.scripts.size || p === this.pages.at(-1));
    const tooLow = [...new Set(pages.flatMap((p) => [...p.tooLow]))].sort();
    const kinds = (s) => Object.keys(s.checks).length;
    return {
      recording: this.recording,
      pages: pages.map((p) => ({
        url: p.url,
        scripts: [...p.scripts.values()].sort((a, b) => kinds(b) - kinds(a)).map((s) => ({ script: s.script, ...(s.in && { in: s.in }), ...(s.made.size && { generated: s.made.size }), checks: s.checks })),
      })),
      ...(tooLow.length && { countsTooLow: tooLow }),
    };
  }
}

const newPage = (url, whole) => ({ url: address(url), whole, scripts: new Map(), tooLow: new Set() });

const recorders = new WeakMap(); // page → ScriptRecorder

/** The page's recorder, if fingerprint_log was started in this page. */
const recorderOf = (page) => recorders.get(page);

/** Starts recording, from nothing. */
async function startRecording(page, waitMs) {
  if (!recorders.has(page)) recorders.set(page, new ScriptRecorder(page));
  await recorders.get(page).start(waitMs);
}

/**
 * Runs `use` on the site's scripts in one session (describe(), and `in`), with the
 * Debugger on: the recorder's, or for as long as that takes, with pauses off,
 * so that a `debugger` statement a site plants against developer tools does
 * not stop the page.
 */
function withScripts(page, session, use) {
  const { manager } = networkRecorder(page);
  const kind = kindOf(manager._sessions.get(session));
  const sites = (scripts) => [...scripts.values()].filter((s) => isSites(scripts, s)).map((s) => ({ ...s, in: placeOf(manager, kind, s) }));
  return inTurn(session, async () => {
    const recorded = recorderOf(page)?.scriptsOf(session);
    if (recorded) return use(sites(recorded));
    const scripts = new Map();
    const onScript = (e) => scripts.set(e.scriptId, describe(e));
    const onPaused = () => session.send("Debugger.resume").catch(() => {}); // one that began before pauses were off
    session.on("Debugger.scriptParsed", onScript);
    session.on("Debugger.paused", onPaused);
    try {
      await Promise.all([session.send("Debugger.enable"), session.send("Debugger.setSkipAllPauses", { skip: true })]);
      return await use(sites(scripts));
    } finally {
      session.off("Debugger.scriptParsed", onScript);
      session.off("Debugger.paused", onPaused);
      await session.send("Debugger.disable").catch(() => {});
    }
  });
}

/** The sessions of the page, its iframes and its workers. */
const sessionsOf = (page) => [...networkRecorder(page).manager._sessions.keys()].filter((s) => !s._closed); // Playwright keeps those of ended workers

module.exports = { startRecording, recorderOf, withScripts, sessionsOf };
