// script-recorder.js — which script reads what about the browser, for
// fingerprint_log, and the scripts a page has, for script_search and
// scripts_save.
//
// The recorder sets breakpoints on the browser's own functions (the getter of
// navigator.webdriver, canvas.toDataURL, …: fingerprint-reads.js). They don't
// stop the page: the condition of each writes the call down in a notebook kept
// in the page, and is false (but see called()). The functions themselves stay
// as they are, and the notebook is a constant whose name a page can't know or
// list, so a page that looks finds nothing. Stopping at each call instead would
// lose the messages (postMessage) that come in meanwhile, which captchas need.
//
// It uses the CDP sessions Playwright has for the page, its cross-site iframes
// and its workers (as network-recorder.js does). To be there first:
//   page    a script of ours at the start of each document makes the notebook,
//   iframe  and stops with `debugger` just before the site's first script runs,
//           until the breakpoints are set. Not earlier: when a document that
//           has no more than its root element is removed during a stop, its process
//           crashes, and with it all other iframes of that site; and the memory
//           of the page before is not free yet, all of which Brave goes through
//           for each breakpoint. Documents of one process share the breakpoints,
//           so only the first one has to stop.
//   worker  waits to be started anyway, and is started a moment later.

"use strict";

const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { networkRecorder, within, address } = require("./network-recorder.js");
const { READS, collect, notebook } = require("./fingerprint-reads.js");

// Names a page can't guess, or it could use them to hide its own code.
const OWN = randomUUID();
const startOf = ({ number }) => `${OWN}/start/${number}`; // not that of a recording before, in a page that is still open
const ASK = `${OWN}/ask`;
const ours = (code, name = ASK) => `${code}\n//# sourceURL=${name}`;
const NOTES = `_${randomUUID().replaceAll("-", "")}`; // not to be told from the others, which a stack may show
const startScript = (t) => `const ${NOTES} = (${notebook})(${t.number}, "${NOTES}", "${OWN}", ${MAX_IN_ONE_GO}, (${collect})(${JSON.stringify(READS)}).functions);
${t.kind === "worker" ? "" : `{
  const find = document.querySelector.bind(document);
  new MutationObserver((_, seen) => {
    if (!find(":root > *") || !find("script, [onload], [onerror]")) return;
    seen.disconnect();
    for (let i = 0; i < 20 && !${NOTES}.watched(); i++) debugger; // again if a "go on" meant for the page before ends it
  }).observe(document, { childList: true, subtree: true });
}`}
//# sourceURL=${startOf(t)}`;

const MAX_PAGES = 5;
const MAX_SCRIPTS = 20_000; // of one page with its iframes and workers
const KEEP_BYTES = 1e8; // of scripts that ran once and are gone from the page
const WAIT_MS = 15_000;
const READ_MS = 1_000;
const ARM_MS = 3_000; // for as long, about, a page waits to start; what is not watched by then is a little later
const AT_ONCE = 20; // breakpoints
const MAX_CALLS = 10_000; // of one function in one page
const LATER_MS = 1_000;
const WAKE_MS = 150;
const MAX_IN_ONE_GO = 5_000; // calls: Brave keeps what it has to tell until a script ends or stops, and then tells of all of it
const MAX_CALLS_LATELY = 50_000; // of all functions together, in the whole tab
const LATELY_MS = 10_000;
const MAX_LISTED = 50_000; // scripts of one session, for withScripts()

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
  const by = e.stackTrace?.callFrames[0]?.scriptId; // only told while the Debugger is on
  return {
    scriptId: e.scriptId, url: url || e.url, name: e.url, kind, startLine: e.startLine, startColumn: e.startColumn, hash: e.hash,
    contextId: e.executionContextId, frameId: e.executionContextAuxData?.frameId, isolated: e.executionContextAuxData?.type === "isolated", // an extension's, or Playwright's own
    madeBy: by === e.scriptId ? undefined : by, // Brave says that of what the relay runs in a worker
  };
}

/**
 * The scripts of one session: scriptId → describe(), and `origin`: the file or
 * inline script that generated code comes from, or the code itself when nothing
 * is known to have made it.
 */
class Scripts extends Map {
  byHash = new Map(); // hash → those that have it

  add(script) {
    const made = script.madeBy && (script.kind === "generated" || script.kind === "wasm");
    script.origin = made ? this.get(script.madeBy)?.origin : script; // what made it came before it
    this.set(script.scriptId, script);
    if (!this.byHash.has(script.hash)) this.byHash.set(script.hash, []);
    this.byHash.get(script.hash).push(script);
  }
}

/** The script a notebook means with what its caller() gave. */
function calledBy(scripts, by, contextId) {
  const generated = by.startsWith("@eval at "); // "@eval at f (eval at g (http://a/b.js:1:2), <anonymous>:3:4)"
  const same = by.startsWith("@") ? [...scripts.values()].filter((s) => s.name && (generated ? by.includes(`(${s.name}:`) : by === `@${s.name}`)) : scripts.byHash.get(by) || [];
  const script = same.find((s) => s.contextId === contextId) || same[0];
  return script && generated ? { ...script, kind: "generated", madeBy: script.scriptId } : script;
}

/** Not ours, nor of an extension or Brave's ad blocker, which add code to the page from a world of their own. */
function isSites(s) {
  return !s.isolated && !s.origin?.isolated && !s.origin?.url.startsWith(OWN);
}

const kindOf = ({ isMain }) => (isMain ? "page" : isMain === undefined ? "worker" : "iframe"); // Playwright gives no isMain for a worker
/** Where a script runs: undefined for the page itself. */
const placeOf = (manager, kind, script) => (kind !== "page" ? kind : script.frameId === manager._page.mainFrame()._id ? undefined : "iframe");

const TOO_MANY = new Error(`too many scripts: over ${MAX_LISTED.toLocaleString("en-US")} in the page, or in an iframe or worker of it`);
const bySession = new Map(); // CDP session id → target, or what withScripts() has instead, until the Debugger is off there
/**
 * The broker asks this of each Debugger.scriptParsed that comes from Brave: false for one that needn't be passed on.
 * What comes faster than Node reads it holds up every session, and by the time a recorder gets to see it far more has come in.
 * So all are counted here, and watched calls go no further.
 */
function heard(sessionId, url) {
  const t = bySession.get(sessionId);
  if (!t) return true;
  t.heard = true;
  if (t.recorder.recording) t.recorder.count(t, url);
  return t.recorder.recording && !url.startsWith(ASK);
}
const hearNoMore = (t) => bySession.get(t.session._sessionId) === t && bySession.delete(t.session._sessionId);

const byNumber = new Map(); // number → target, of all recorded tabs: those with a process in common use each other's breakpoints
let sessions = 0;
const DEAF = { recorder: { recording: false } };

class ScriptRecorder {
  constructor(page) {
    this.page = page;
    this.recording = false;
    this.pages = []; // {url, whole, scripts: key → {script, in, made, checks}, late, stopped, unwatched, missed, ended, made}, the newest last
    this.targets = new Map(); // session → target
    this.books = new Set(); // the notebooks of the documents and workers there are now
    this.queue = Promise.resolve();
    this.manager = networkRecorder(page).manager;
    page.on("close", () => { for (const t of this.targets.values()) { this.drop(t); hearNoMore(t); } });
    const { manager } = this;
    const { addSession, removeSession } = manager;
    manager.addSession = (session, workerFrame, isMain) => {
      if (this.recording) this.attachNew(session, kindOf({ isMain }));
      return addSession.call(manager, session, workerFrame, isMain);
    };
    manager.removeSession = (session) => {
      this.ended(session);
      return removeSession.call(manager, session);
    };
  }

  start(waitMs = WAIT_MS) { return inTurn(this, () => this.begin(waitMs)); }
  stop() { return inTurn(this, () => this.end()); }

  /** What is open already is left as it is: setting the breakpoints there could take long, and could be seen. */
  async begin(waitMs) {
    if (this.recording) await this.end();
    this.recording = true;
    this.gaveUp = false;
    this.lately = { since: 0, calls: 0 };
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

  /** Each script and each watched call that Brave tells of. */
  count(t, url) {
    if (!url.startsWith(ASK)) {
      if (++t.page.made > MAX_SCRIPTS) this.giveUp();
      return;
    }
    if (!this.called(t, url)) return;
    const now = performance.now();
    if (now - this.lately.since > LATELY_MS) this.lately = { since: now, calls: 0 };
    if (++this.lately.calls > MAX_CALLS_LATELY) this.giveUp();
  }

  /** Ends the recording at once, everywhere in the tab: what is told until Brave has done so has to be read as well. */
  giveUp() {
    this.gaveUp = true;
    this.recording = false;
    const letGo = new Map(); // session id → when Brave has done so
    for (const t of [...this.targets.values()].reverse()) { // a worker's own workers before it
      const { kind, session } = t;
      t.off();
      if (kind !== "worker") {
        session.send("Debugger.disable").catch(() => {});
        continue;
      }
      // A worker may be in a loop without a pause, and takes no command before that ends: we let go of it. Those it has
      // made go with it, of which Playwright would hear nothing, and wait for their answers for good.
      const id = session._sessionId;
      session.send("Runtime.runIfWaitingForDebugger").catch(() => {});
      letGo.set(id, session._parentSession.send("Target.detachFromTarget", { sessionId: id }).catch(() => {}));
      session.dispose();
      this.manager._page.removeWorker(id);
      bySession.set(id, DEAF);
    }
    Promise.all(letGo.values()).then(() => letGo.forEach((_, id) => bySession.delete(id))); // Brave answers after all it had still to tell
    this.stop().catch(() => {});
  }

  async end() {
    await this.readAll();
    this.recording = false;
    const targets = [...this.targets.values()];
    for (const t of targets) this.drop(t);
    await Promise.all(targets.map((t) => within(WAIT_MS, inTurn(t.session, async () => {
      try {
        await t.session.send("Debugger.disable"); // takes the breakpoints with it
        if (this.gaveUp) t.session.send("HeapProfiler.collectGarbage").catch(() => {}); // see withScripts()
      } finally {
        t.off(); // not before: a page that stopped meanwhile has to go on
        hearNoMore(t);
      }
      const added = await t.startScript;
      if (added) await t.session.send("Page.removeScriptToEvaluateOnNewDocument", added);
    })).catch(() => {}))); // the page, iframe or worker is gone
  }

  /** The session's scripts while it is recorded, else undefined. */
  scriptsOf(session) { return this.recording ? this.targets.get(session)?.scripts : undefined; }

  /** Whether the page open now is recorded from its start. */
  wholePage() { return this.recording && this.pages.at(-1).whole; }

  /** How many workers and iframes of the page open now have ended, with their code. */
  endedHere() { return this.recording ? this.pages.at(-1).ended : 0; }

  target(session, kind) {
    const t = {
      recorder: this, session, kind, number: ++sessions, page: this.pages.at(-1),
      scripts: new Scripts(),
      breakpoints: {}, // function → id
      calls: {}, // see called()
      stops: 0,
      frameId: kind === "iframe" ? [...this.manager._page.delegate._sessions].find(([, s]) => s._client === session)?.[0] : undefined,
    };
    const onScript = (e) => {
      const script = describe(e);
      if (!t.heard) this.count(t, script.url); // legacy mode: there is no broker
      if (script.url === startOf(t)) this.documentStart(t, script);
      else if (script.url.startsWith(OWN)) return;
      t.scripts.add(script);
    };
    const onPaused = (e) => this.paused(t, e);
    session.on("Debugger.scriptParsed", onScript);
    session.on("Debugger.paused", onPaused);
    t.off = () => { session.off("Debugger.scriptParsed", onScript); session.off("Debugger.paused", onPaused); };
    this.targets.set(session, t);
    byNumber.set(t.number, t);
    bySession.set(session._sessionId, t);
    if (kind === "iframe") t.page.unwatched.add(t);
    return t;
  }

  drop(t) {
    this.targets.delete(t.session);
    byNumber.delete(t.number);
  }

  /** An iframe or a worker that is gone. */
  ended(session) {
    const t = this.targets.get(session);
    if (!t) return;
    this.drop(t);
    hearNoMore(t);
    const ran = [...t.scripts.values()].some(isSites);
    if (t.page.unwatched.delete(t) && ran) t.page.missed++;
    if (ran) t.page.ended++;
  }

  enable(t) {
    const enabled = t.session.send("Debugger.enable", { maxScriptsCacheSize: KEEP_BYTES });
    t.session.send("Debugger.setBlackboxPatterns", { patterns: [`^(?!${OWN})`], skipAnonymous: true }).catch(() => {}); // the site's own `debugger` statements don't stop it, which it could notice
    if (t.kind !== "worker") t.startScript = t.session.send("Page.addScriptToEvaluateOnNewDocument", { source: startScript(t) });
    return Promise.all([enabled, t.startScript]);
  }

  /** An iframe or a worker that has not run anything yet. Playwright starts it right after this, so all has to be sent at once. */
  attachNew(session, kind) {
    const t = this.target(session, kind);
    this.enable(t).catch(() => {}); // gone already
    if (kind !== "worker") return;
    const made = session.send("Runtime.evaluate", { expression: startScript(t) });
    made.catch(() => this.ended(session));
    const armed = within(ARM_MS, made.then(() => this.armNow(t))).catch(() => {});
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
    if (t.kind === "page") t.frameId ??= this.manager._page.mainFrame()._id;
    const top = frameId === t.frameId; // else a frame of the same site inside it
    if (top) {
      t.armed = undefined;
      t.waits = undefined;
      t.calls = {};
      t.page.unwatched.delete(t);
      if (t.kind === "page") {
        t.page = newPage("", true);
        t.scripts = new Scripts();
        this.pages = [...this.pages.filter((p) => p.scripts.size).slice(1 - MAX_PAGES), t.page];
      }
    }
    if (t.kind === "iframe" || (t.kind === "page" && !top)) this.wake(t, contextId).catch(() => {}); // gone
    this.follow({ t, contextId, frameId, page: t.page, scripts: t.scripts, known: new Map() }, top);
  }

  async paused(t, { callFrames: [frame] }) {
    t.stops++;
    const script = t.scripts.get(frame?.location.scriptId);
    if (this.targets.get(t.session) === t && script?.url === startOf(t)) await this.armNow(t, script.contextId);
    await t.session.send("Debugger.resume").catch(() => {});
  }

  /**
   * An iframe that begins to load while its process is stopped stays empty in
   * Brave, also when its answer comes long after, until another stop there has
   * ended. So one that is empty still gets a short stop, and only one, as a stop
   * can lose messages. During a stop this does nothing, hence the next try.
   */
  async wake(t, contextId) {
    for (let ms = WAKE_MS; this.targets.get(t.session) === t; ms *= 1.5) {
      await delay(ms, undefined, { ref: false });
      const { stops } = t;
      const { result } = await t.session.send("Runtime.evaluate", { expression: ours(`if (${NOTES}.empty()) { debugger; true; }`), contextId });
      if (!result.value || t.stops > stops) return;
    }
  }

  /**
   * Brave tells of each condition it evaluates, as of any other script. When a
   * page calls something without end that is more than Node can read, and all
   * that goes through this process waits: such a function is left alone then.
   * False for a call from before this recording, which Brave lists at its start.
   */
  called(t, url) {
    const [, , number, name] = url.split("/");
    const owner = byNumber.get(Number(number));
    if (!owner) return false;
    t.calls[url] = (t.calls[url] || 0) + 1;
    if (t.calls[url] !== MAX_CALLS) return true;
    owner.session.send("Debugger.removeBreakpoint", { breakpointId: owner.breakpoints[name] }).catch(() => {});
    for (const { page } of [t, owner]) page.stopped.add(name || (t.kind === "worker" ? "Date.getYear()" : "Location.toString()")); // the nameless one: see notebook()
    return true;
  }

  /** Once for each document of the session's own frame; those of the same site inside it have the breakpoints too. Once more when the one it was done through has gone meanwhile. */
  arm(t, contextId) {
    if (!t.armed) {
      const armed = this.setBreakpoints(t, contextId).catch(() => { if (t.armed === armed) t.armed = t.waits = undefined; });
      t.armed = armed;
    }
    return t.armed;
  }

  /** For a document or a worker that waits for it, maybe while armLater() is at it already. */
  armNow(t, contextId) {
    t.waits ??= Date.now();
    return within(Math.max(0, t.waits + WAIT_MS - Date.now()), this.arm(t, contextId)).catch(() => {}); // the tab may go on to another page meanwhile
  }

  /** For a document that has no script yet, or doesn't stop, as it has the breakpoints of another session: that one can end before its own. */
  async armLater(book) {
    const { t, contextId } = book;
    await delay(LATER_MS, undefined, { ref: false });
    this.queue = this.queue.then(() => (this.books.has(book) && !t.session._closed && !t.armed ? within(WAIT_MS, this.arm(t, contextId)).catch(() => {}) : undefined));
  }

  /** With the list of any notebook: a function of the browser's is one in all documents of a process. `t.waits`: since when something waits for it. */
  async setBreakpoints(t, contextId) {
    const { session, page } = t;
    const evaluate = async (code, inContext = contextId) => (await session.send("Runtime.evaluate", { expression: ours(code), contextId: inContext })).result.objectId;
    const { result } = await session.send("Runtime.getProperties", { objectId: await evaluate(`${NOTES}.functions`), ownProperties: true });
    const functions = result.filter((p) => p.value?.type === "function");
    const last = functions.pop();
    let set = 0;
    let refused;
    const said = ", arguments.length === 2 && arguments[0], arguments.length === 2 && arguments[1]"; // see notebook()
    const watch = async ({ name, value: { objectId } }) => this.targets.get(session) !== t || page.stopped.has(name) || session.send("Debugger.setBreakpointOnFunctionCall", {
      objectId, condition: ours(`typeof ${NOTES} === "object" && ${NOTES}.note(${JSON.stringify(name)}, ${t.number}${name ? "" : said})`, `${ASK}/${t.number}/${name}`),
    }).then(({ breakpointId }) => { t.breakpoints[name] = breakpointId; return ++set; }, (e) => { refused = e; });
    let freed = t.kind === "worker";
    while (functions.length && !(Date.now() - t.waits > ARM_MS)) {
      if (!t.waits) await atEase(() => watch(functions.shift()));
      else if (freed) await Promise.all(functions.splice(0, AT_ONCE).map(watch));
      else { // finds nothing, but frees memory first; sometimes Brave still holds the page before
        freed = true;
        await session.send("Runtime.queryObjects", { prototypeObjectId: await evaluate("({ __proto__: null })") });
      }
    }
    if (!(await watch(last))) await evaluate("1"); // fails when the document has gone; else a new Brave can't do this
    await Promise.all([...this.books].filter((b) => b.t === t).map((b) => evaluate(`${NOTES}.watched()`, b.contextId).catch(() => {})));
    if (!set && refused) page.refused = refused.message;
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
    // to wait for an answer that is no promise, Brave would look for a `then` on it, which a page can notice
    const ask = async (code, awaitPromise = false) => (await t.session.send("Runtime.evaluate", { expression: ours(code), contextId: book.contextId, awaitPromise, returnByValue: true })).result.value;
    book.read = async (how) => this.add(book, JSON.parse(await ask(`${NOTES}.${how}()`, how === "next")));
    this.books.add(book);
    try {
      if (top && t.kind === "page") page.url = address(await ask(`${NOTES}.url`));
      if (top || t.kind === "iframe") this.armLater(book);
      while (this.targets.get(t.session) === t) await book.read("next");
    } catch { // the document, iframe or worker is gone
      if (t.session._closed) this.ended(t.session);
    } finally {
      this.books.delete(book);
    }
  }

  /** Adds what the pages have noted up to now; the number of those that gave no answer. */
  async readAll() {
    const books = await Promise.all([...this.books].map((b) => within(READ_MS, b.read("take")).then(() => null, () => b)));
    return books.filter((b) => this.books.has(b)).length; // the others are gone
  }

  add({ t, contextId, frameId, page, scripts, known }, notes) {
    for (const [key, calls] of Object.entries(notes)) {
      const [name, by] = key.split("\n");
      if (!known.has(by)) known.set(by, calledBy(scripts, by, contextId) || { kind: "generated", url: "", frameId });
      const script = known.get(by);
      if (known.size > MAX_SCRIPTS) known.clear();
      if (!isSites(script)) continue;

      const from = script.origin;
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

  /** {recording, pages: [{url, scripts: [{script, in?, generated?, checks}], iframesNotWatched?, watchedLate?, stoppedWatching?, notWatched?}]}, the scripts with the most kinds of checks first. */
  report() {
    const pages = this.pages.filter((p) => p.scripts.size || p === this.pages.at(-1));
    const kinds = (s) => Object.keys(s.checks).length;
    return {
      recording: this.recording,
      pages: pages.map((p) => ({
        url: p.url,
        scripts: [...p.scripts.values()].sort((a, b) => kinds(b) - kinds(a)).map((s) => ({ script: s.script, ...(s.in && { in: s.in }), ...(s.made.size && { generated: s.made.size }), checks: s.checks })),
        ...(p.unwatched.size + p.missed && { iframesNotWatched: p.unwatched.size + p.missed }),
        ...(p.late.size && { watchedLate: [...p.late] }),
        ...(p.stopped.size && { stoppedWatching: [...p.stopped] }),
        ...(p.refused && { notWatched: p.refused }),
      })),
    };
  }
}

const newPage = (url, whole) => ({ url: address(url), whole, scripts: new Map(), late: new Set(), stopped: new Set(), unwatched: new Set(), missed: 0, ended: 0, made: 0 });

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
  const sites = (scripts) => [...scripts.values()].filter(isSites).map((s) => ({ ...s, in: placeOf(manager, kind, s) }));
  return (turns.get(recorderOf(page)) || Promise.resolve()).then(() => inTurn(session, async () => { // a recording that ends has the Debugger still
    const recorded = recorderOf(page)?.scriptsOf(session);
    if (recorded) return use(sites(recorded));
    const scripts = new Scripts();
    let listed = false; // Brave has told of all there are
    let later = 0;
    const onScript = (e) => { if (listed) later++; else scripts.add(describe(e)); };
    const onPaused = () => session.send("Debugger.resume").catch(() => {}); // one that began before pauses were off
    const recorder = { recording: true };
    const tooMany = new Promise((_, reject) => {
      let told = 0;
      recorder.count = () => {
        if (++told <= MAX_LISTED) return;
        recorder.recording = false;
        session.send("Debugger.disable").catch(() => {});
        reject(TOO_MANY);
      };
    });
    const t = { recorder, session };
    bySession.set(session._sessionId, t);
    session.on("Debugger.scriptParsed", onScript);
    session.on("Debugger.paused", onPaused);
    try {
      const enabled = session.send("Debugger.enable").then(() => { listed = true; });
      await Promise.race([tooMany, Promise.all([enabled, session.send("Debugger.setSkipAllPauses", { skip: true })])]);
      return await Promise.race([tooMany, use(sites(scripts))]);
    } finally {
      session.off("Debugger.scriptParsed", onScript);
      session.off("Debugger.paused", onPaused);
      await session.send("Debugger.disable").catch(() => {});
      hearNoMore(t);
      if (later > 100 || !recorder.recording) await session.send("HeapProfiler.collectGarbage").catch(() => {}); // code made without end stays while the Debugger is on, and next time Brave would tell of it all, for up to a minute
    }
  }));
}

/** The sessions of the page, its iframes and its workers. */
const sessionsOf = (page) => [...networkRecorder(page).manager._sessions.keys()].filter((s) => !s._closed); // Playwright keeps those of ended workers

module.exports = { startRecording, recorderOf, withScripts, sessionsOf, heard, TOO_MANY, LIMITS: { MAX_SCRIPTS, MAX_CALLS, MAX_IN_ONE_GO, MAX_CALLS_LATELY, MAX_LISTED } };
