// script-recorder.js — which script reads what about the browser, for
// fingerprint_log, and the scripts a page has, for script_search and
// scripts_save.
//
// The recorder sets breakpoints on the browser's own functions (the getter of
// navigator.webdriver, canvas.toDataURL, …: fingerprint-reads.js). They never
// stop the page: the condition of each writes the call down in a notebook kept
// in the page, and is false. The functions themselves stay as they are, and the
// notebook is a constant whose name a page can't know or list, so a page that
// looks finds nothing. Stopping at each call instead would lose the messages
// (postMessage) that come in meanwhile, which captchas need.
//
// It uses the CDP sessions Playwright has for the page, its cross-site iframes
// and its workers (as network-recorder.js does). To be there first:
//   page    a script of ours at the start of each document makes the notebook,
//   iframe  and stops with `debugger` just before the site's first script runs,
//           until the breakpoints are set. Not earlier: while a document is
//           still being created a stop can crash Brave, and the memory of the
//           page before is not free yet, all of which Brave goes through for
//           each breakpoint. Documents of one process share the breakpoints, so
//           only the first one has to stop.
//   worker  waits to be started anyway, and is started a moment later.

"use strict";

const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { networkRecorder, within, address } = require("./network-recorder.js");
const { READS, collect, notebook } = require("./fingerprint-reads.js");

// Names a page can't guess, or it could use them to hide its own code.
const OWN = randomUUID();
const START = `${OWN}/start`;
const ASK = `${OWN}/ask`;
const ours = (code) => `${code}\n//# sourceURL=${ASK}`;
const NOTES = `_${OWN.replaceAll("-", "")}`;
// what watched() calls comes last: when that is noted, the others are too
const LIST = `({ ...(${collect})(${JSON.stringify(READS)}).functions, "": globalThis.parent ? location.toString : Date.prototype.getYear })`;
const startScript = ({ kind, number }) => `const ${NOTES} = (${notebook})(${number}, "${NOTES}", ["${START}", "${ASK}"]);
${kind === "worker" ? "" : `if (${kind === "page" ? "window === top" : "!frameElement"}) new MutationObserver((_, seen) => {
  seen.disconnect();
  for (let i = 0; i < 20 && !${NOTES}.watched(); i++) debugger; // again if a "go on" meant for the page before ends it
}).observe(document, { childList: true });`}
//# sourceURL=${START}`;

const MAX_PAGES = 5;
const MAX_SCRIPTS = 20_000; // of one session
const KEEP_BYTES = 1e8; // of scripts that ran once and are gone from the page
const WAIT_MS = 15_000;
const READ_MS = 1_000;
const ARM_MS = 3_000; // for as long, about, a page waits to start; what is not watched by then is a little later
const AT_ONCE = 20; // breakpoints
const LATER_MS = 1_000;

const NO_URL = "(unknown: code without a URL, such as a setTimeout string, a javascript: link or what the relay itself runs in the page)";

const turns = new WeakMap(); // session or recorder → its latest turn
/** One at a time, also after one that was given up on: the first to end would switch the Debugger off under the other. */
function inTurn(key, run) {
  const turn = (turns.get(key) || Promise.resolve()).then(run);
  turns.set(key, turn.catch(() => {}));
  return turn;
}

/** Work that can wait: afterwards the page gets twice the time it took. */
async function atEase(work) {
  const began = performance.now();
  await work();
  await delay(2 * (performance.now() - began), undefined, { ref: false });
}

/** What we keep of a Debugger.scriptParsed event. */
function describe(e) {
  const url = e.hasSourceURL ? e.embedderName : e.url; // a script can give itself a name
  const kind = e.scriptLanguage === "WebAssembly" ? "wasm" : !url ? "generated" : e.startLine || e.startColumn ? "inline" : "file";
  return {
    scriptId: e.scriptId, url: url || e.url, name: e.url, kind, startLine: e.startLine, startColumn: e.startColumn, hash: e.hash,
    contextId: e.executionContextId, frameId: e.executionContextAuxData?.frameId, isolated: e.executionContextAuxData?.type === "isolated", // an extension's, or Playwright's own
    madeBy: e.stackTrace?.callFrames[0]?.scriptId, // only told while the Debugger is on
  };
}

/** The file or inline script that generated code comes from; the code itself when nothing is known to have made it. */
function origin(scripts, script) {
  let from = script;
  while (from?.madeBy && (from.kind === "generated" || from.kind === "wasm")) from = scripts.get(from.madeBy);
  return from;
}

/** The script a notebook means with what its caller() gave. */
function calledBy(scripts, by, contextId) {
  const generated = by.startsWith("@eval at "); // "@eval at f (eval at g (http://a/b.js:1:2), <anonymous>:3:4)"
  const same = [...scripts.values()].filter((s) => s.hash === by || (s.name && (generated ? by.includes(`(${s.name}:`) : by === `@${s.name}`)));
  const script = same.find((s) => s.contextId === contextId) || same[0];
  return script && generated ? { ...script, kind: "generated", madeBy: script.scriptId } : script;
}

/** Not ours, nor of an extension or Brave's ad blocker, which add code to the page from a world of their own. */
function isSites(scripts, s) {
  const from = origin(scripts, s);
  return !s.isolated && !from?.isolated && !from?.url.startsWith(OWN);
}

const kindOf = ({ isMain }) => (isMain ? "page" : isMain === undefined ? "worker" : "iframe"); // Playwright gives no isMain for a worker
/** Where a script runs: undefined for the page itself. */
const placeOf = (manager, kind, script) => (kind !== "page" ? kind : script.frameId === manager._page.mainFrame()._id ? undefined : "iframe");

let sessions = 0;

class ScriptRecorder {
  constructor(page) {
    this.page = page;
    this.recording = false;
    this.pages = []; // {url, whole, scripts: key → {script, in, made, checks}, late, unwatched}, the newest last
    this.targets = new Map(); // session → target
    this.books = new Set(); // the notebooks of the documents and workers there are now
    this.queue = Promise.resolve();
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

  /** What is open already is left as it is: setting the breakpoints there could take long, and could be seen. */
  async begin(waitMs) {
    if (this.recording) await this.end();
    this.recording = true;
    this.pages = [newPage(this.page.url(), false)];
    await Promise.all([...this.manager._sessions.values()].filter(({ session }) => !session._closed).map(async ({ session, isMain }) => {
      const t = this.target(session, kindOf({ isMain }));
      try {
        await within(waitMs, inTurn(session, () => this.enable(t)));
      } catch (e) {
        if (t.kind !== "page") return; // gone meanwhile, or busy
        this.end(); // done when the page answers again
        throw e;
      }
    }));
  }

  async end() {
    await this.readAll();
    this.recording = false;
    const targets = [...this.targets.values()];
    this.targets.clear();
    await Promise.all(targets.map((t) => within(WAIT_MS, inTurn(t.session, async () => {
      try {
        await t.session.send("Debugger.disable"); // takes the breakpoints with it
      } finally {
        t.off(); // not before: a page that stopped meanwhile has to go on
      }
      const added = await t.startScript;
      if (added) await t.session.send("Page.removeScriptToEvaluateOnNewDocument", added);
    })).catch(() => {}))); // the page, iframe or worker is gone
  }

  /** The session's scripts while it is recorded, else undefined. */
  scriptsOf(session) { return this.targets.get(session)?.scripts; }

  /** Whether the page open now is recorded from its start. */
  wholePage() { return this.recording && this.pages.at(-1).whole; }

  target(session, kind) {
    const t = { session, kind, number: ++sessions, page: this.pages.at(-1), scripts: new Map() }; // scriptId → describe()
    const onScript = (e) => {
      const script = describe(e);
      if (script.url === START) this.documentStart(t, script);
      else if (script.url.startsWith(OWN)) return; // what we ask the notebooks
      t.scripts.set(e.scriptId, script);
      if (t.scripts.size > MAX_SCRIPTS) t.scripts.delete(([...t.scripts.values()].find((s) => s.kind === "generated") || script).scriptId);
    };
    const onPaused = (e) => this.paused(t, e);
    session.on("Debugger.scriptParsed", onScript);
    session.on("Debugger.paused", onPaused);
    t.off = () => { session.off("Debugger.scriptParsed", onScript); session.off("Debugger.paused", onPaused); };
    this.targets.set(session, t);
    if (kind === "iframe") t.page.unwatched.add(t);
    return t;
  }

  enable(t) {
    const enabled = t.session.send("Debugger.enable", { maxScriptsCacheSize: KEEP_BYTES });
    if (t.kind !== "worker") t.startScript = t.session.send("Page.addScriptToEvaluateOnNewDocument", { source: startScript(t) });
    return Promise.all([enabled, t.startScript]);
  }

  /** An iframe or a worker that has not run anything yet. Playwright starts it right after this, so all has to be sent at once. */
  attachNew(session, kind) {
    const t = this.target(session, kind);
    this.enable(t).catch(() => {}); // gone already
    if (kind !== "worker") return;
    const made = session.send("Runtime.evaluate", { expression: startScript(t) });
    const armed = within(ARM_MS, made.then(() => this.arm(t))).catch(() => {});
    const { send } = session;
    session.send = async (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        session.send = send;
        await armed;
      }
      return send.call(session, method, params);
    };
  }

  /** Our script runs in a document or a worker, before any of the site's. */
  documentStart(t, { contextId, frameId }) {
    t.frameId ??= t.kind === "page" ? this.manager._page.mainFrame()._id : frameId;
    const top = frameId === t.frameId; // else a frame of the same site inside it
    if (top) {
      t.armed = undefined;
      t.page.unwatched.delete(t);
      if (t.kind === "page") {
        t.page = newPage("", true);
        t.scripts = new Map();
        this.pages = [...this.pages.filter((p) => p.scripts.size).slice(1 - MAX_PAGES), t.page];
      }
    }
    this.follow({ t, contextId, frameId, page: t.page, scripts: t.scripts, known: new Map() }, top);
  }

  async paused(t, { callFrames: [frame] }) {
    if (this.targets.get(t.session) === t && t.scripts.get(frame?.location.scriptId)?.url === START) await this.arm(t);
    t.session.send("Debugger.resume").catch(() => {});
  }

  /** Once for each document of the session's own frame; those of the same site inside it have the breakpoints too. */
  arm(t) { return t.armed ??= within(WAIT_MS, this.setBreakpoints(t)).catch(() => {}); } // the tab may go on to another page meanwhile

  /** For a document that doesn't have to stop, as it has the breakpoints of another session: that one can end before its own. */
  async armLater(t) {
    await delay(LATER_MS, undefined, { ref: false });
    this.queue = this.queue.then(() => (this.targets.get(t.session) === t && !t.session._closed && !t.armed ? atEase(() => this.arm(t)) : undefined));
  }

  async setBreakpoints(t) {
    const { session, page } = t;
    const until = Date.now() + ARM_MS;
    const evaluate = async (code) => (await session.send("Runtime.evaluate", { expression: ours(code) })).result.objectId;
    // finds nothing, but frees memory first; sometimes Brave still holds the page before
    if (t.kind === "page") await session.send("Runtime.queryObjects", { prototypeObjectId: await evaluate("Object.create(null)") });
    const { result } = await session.send("Runtime.getProperties", { objectId: await evaluate(LIST), ownProperties: true });
    const functions = result.filter((p) => p.value?.type === "function");
    const last = functions.pop();
    let set = 0;
    let refused;
    const watch = ({ name, value: { objectId } }) => session.send("Debugger.setBreakpointOnFunctionCall", {
      objectId, condition: ours(`typeof ${NOTES} === "object" && ${NOTES}.note(${JSON.stringify(name)}, ${t.number}${name ? "" : ", arguments[0], arguments[1]"})`),
    }).then(() => { set++; }, (e) => { refused = e; }); // its page is gone, or a new Brave can't do this
    while (functions.length && Date.now() < until) await Promise.all(functions.splice(0, AT_ONCE).map(watch));
    await watch(last);
    if (!set) page.refused = refused.message;
    if (functions.length) this.setLater(t, functions, watch);
  }

  async setLater(t, functions, watch) {
    const { page, armed } = t;
    for (const { name } of functions) page.late.add(name);
    await t.session.send("HeapProfiler.collectGarbage").catch(() => {}); // now that nothing holds the page before
    for (const f of functions) {
      await atEase(() => watch(f));
      if (t.armed !== armed || this.targets.get(t.session) !== t) return;
    }
  }

  /** Reads a notebook as it is written, until its document is gone. */
  async follow(book, top) {
    const { t, page } = book;
    const ask = async (code) => (await t.session.send("Runtime.evaluate", { expression: ours(code), contextId: book.contextId, awaitPromise: true, returnByValue: true })).result.value;
    book.read = async (how) => this.add(book, JSON.parse(await ask(`${NOTES}.${how}()`)));
    this.books.add(book);
    try {
      const [watched, parents, url] = await ask(`[${NOTES}.watched(), ${NOTES}.parents, globalThis.parent && location.href]`);
      if (parents) return;
      if (top && t.kind === "page") page.url = address(url);
      if (top && (watched || t.kind === "iframe")) this.armLater(t);
      while (this.targets.get(t.session) === t) await book.read("next");
    } catch { // the document, iframe or worker is gone
      if (t.session._closed && this.targets.get(t.session) === t) this.targets.delete(t.session);
    } finally {
      this.books.delete(book);
    }
  }

  /** What the pages have noted up to now. */
  readAll() { return Promise.all([...this.books].map((b) => within(READ_MS, b.read("take")).catch(() => {}))); } // busy, or gone

  add({ t, contextId, frameId, page, scripts, known }, notes) {
    for (const [key, calls] of Object.entries(notes)) {
      const [name, by] = key.split("\n");
      if (!known.has(by)) known.set(by, calledBy(scripts, by, contextId) || { kind: "generated", url: "", frameId });
      const script = known.get(by);
      if (!isSites(scripts, script)) continue;

      const from = origin(scripts, script);
      const named = from?.kind === "file" || from?.kind === "inline";
      const label = named ? address(from.url).split("#")[0] + (from.kind === "inline" ? " (inline)" : "") : NO_URL;
      const generated = named && from !== script;
      const where = placeOf(this.manager, t.kind, script);
      const id = JSON.stringify([label, generated, where]);
      let entry = page.scripts.get(id);
      if (!entry) page.scripts.set(id, entry = { script: label, in: where, made: new Set(), checks: {} });
      if (generated) entry.made.add(by);
      entry.checks[name] = (entry.checks[name] || 0) + calls;
    }
  }

  /** {recording, pages: [{url, scripts: [{script, in?, generated?, checks}], iframesNotWatched?, watchedLate?, notWatched?}]}, the scripts with the most kinds of checks first. */
  report() {
    const pages = this.pages.filter((p) => p.scripts.size || p === this.pages.at(-1));
    const kinds = (s) => Object.keys(s.checks).length;
    return {
      recording: this.recording,
      pages: pages.map((p) => ({
        url: p.url,
        scripts: [...p.scripts.values()].sort((a, b) => kinds(b) - kinds(a)).map((s) => ({ script: s.script, ...(s.in && { in: s.in }), ...(s.made.size && { generated: s.made.size }), checks: s.checks })),
        ...(p.unwatched.size && { iframesNotWatched: p.unwatched.size }),
        ...(p.late.size && { watchedLate: [...p.late] }),
        ...(p.refused && { notWatched: p.refused }),
      })),
    };
  }
}

const newPage = (url, whole) => ({ url: address(url), whole, scripts: new Map(), late: new Set(), unwatched: new Set() });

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
