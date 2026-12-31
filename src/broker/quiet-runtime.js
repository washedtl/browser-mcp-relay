// quiet-runtime.js — a tab whose Runtime domain is never enabled, behind a
// client that thinks it is (stealth_apply; part of cdp-proxy.js).
//
// Runtime.enable is the one CDP command a page can feel: from then on Brave
// serializes every console argument for the client, which runs the page's own
// getters (an Error's `stack`, Error.prepareStackTrace; measured on Brave
// 157, in pages and in workers). Playwright sends it to every page, frame and
// worker, and can't work without it: it is how it learns the ids of the
// execution contexts it runs its scripts in.
//
// For a quiet tab the command stops here and is answered here, and the
// contexts' events are made up from commands a page can't feel:
//   isolated worlds   Page.createIsolatedWorld answers with the id, and for a
//                     world that already exists gives that one back.
//   main world        no command answers with its id, but every object id is
//                     "<isolate>.<context>.<n>": the object for `this`
//                     (top frame, worker), or for the frame's document
//                     resolved in the main world (child frames), carries it.
//                     Not globalThis: a page can put a getter on that name.
// When they are made up: when the client enables the domain, and for every
// new document (Page.frameAttached / frameNavigated). Brave's own rules are
// kept: a main-frame navigation clears every context, a child's destroys its
// own, and one context is announced once.
//
// Never a short Runtime.enable + disable instead: a page that logs an Error
// in a loop catches that too (measured).
//
// What a quiet tab loses: console messages and uncaught page errors.
// Everything else Playwright does needs only the contexts, except
// page.setContent, which waits for one console line of its own (_setContent),
// and exposed functions, whose binding Brave puts in new documents only with
// the domain on (_tell).
//
// A tab's frames and workers follow it, and a popup starts as its opener is.
// Service workers belong to no tab and nothing here reads their console, so
// they are always quiet.
//
// Playwright's own names in the page are replaced in every tab, quiet or not:
// a function exposed before stealth_apply has to be found under the same name
// after it.

"use strict";

const crypto = require("node:crypto");

// How long set() waits for a page that can't answer, such as one with a dialog
// open. It follows as soon as it can: the commands are already on their way.
const SET_TIMEOUT_MS = 5000;
const WORKER_TYPES = new Set(["worker", "shared_worker", "service_worker"]);

// Names Playwright's scripts look up, define or fire as events in the page's
// own world: the page gets them under names it can't know. Only these, whole:
// a site or a script may have a __playwright_name of its own, and the trace
// recorder's marks (__playwright_value_) have to come back as they are. A test
// compares the list with the Playwright that is installed.
const BOUND_NAME = "__pwWebSocketBinding"; // the one exposed function that is Playwright's own
const OWN_NAMES = Object.freeze([
  "__pwClock", "__pwCleanupScreenshot", "__pwWebSocketDispatch", BOUND_NAME,
  "__playwright__binding__", "__playwright__binding__controller__",
  "__playwright_mark_target__", "__playwright_unmark_target__", "__playwright_global_listeners_check__",
]);
const OWN_NAMES_RE = new RegExp(`\\b(?:${OWN_NAMES.join("|")})\\b`, "g");
const SCRIPT_PARAM = Object.freeze({
  "Runtime.evaluate": "expression",
  "Runtime.callFunctionOn": "functionDeclaration",
  "Page.addScriptToEvaluateOnNewDocument": "source",
  "Runtime.addBinding": "name",
  "Runtime.removeBinding": "name",
});
const UTILITY_CALL_RE = /utilityScript\.evaluate/;
// Before a hover Playwright's script starts to listen for the first mousemove
// and checks that it hits the element; that is now the first point of a path
// that only ends there (human-input.js), and Playwright would scroll and try
// again. Listening as for a tap, it hears nothing and is satisfied; that
// nothing covers the element it has checked before that.
const HIT_TARGET_FN = "setupHitTargetInterceptor";
const BOUND_ARG = `{"k":"name","v":"${BOUND_NAME}"}`;
const HOVER_ARG = '{"k":"actionType","v":"hover"}';
const TAP_ARG = '{"k":"actionType","v":"tap"}';
// page.setContent's script prints this, and Playwright waits to hear it.
const SET_CONTENT_RE = /--playwright--set--content--[^"]+?--\d+--/;

/** The execution context id inside a Runtime object id, or null if it isn't one we know how to read. */
function contextIdOf(objectId) {
  const m = /^-?\d+\.(\d+)\.\d+$/.exec(String(objectId));
  return m ? Number(m[1]) : null;
}

class QuietRuntime {
  /**
   * @param {object} opts
   * @param {(method: string, params: object, sessionId: string) => Promise<object|null>} opts.call — a command of our own on a client's session: its reply, or null
   * @param {(sessionId: string, method: string, params: object) => void} opts.emit — an event for the session's client
   * @param {(msg: string) => void} [opts.log]
   * @param {boolean} [opts.defaultOn] — tabs are quiet unless set() turned them off
   */
  constructor({ call, emit, log = () => {}, defaultOn = false }) {
    this._call = call;
    this._emit = emit;
    this._log = log;
    this._defaultOn = defaultOn;
    this._sessions = new Map(); // sessionId → session state, see attached()
    this._on = new Map(); // a tab's targetId → true/false, where set() (or its opener) decided
    const random = () => `_${crypto.randomBytes(5).toString("hex")}`;
    this._masks = new Map(OWN_NAMES.map((name) => [name, random()]));
    this._helperWorld = random();
    /** Why quiet mode gave up for good, or null. */
    this.problem = null;
  }

  /** A client's session on a target. parentSessionId: the session it was announced on. */
  attached(sessionId, targetInfo, parentSessionId) {
    if (!targetInfo || !targetInfo.targetId) return;
    const { targetId, type, openerId } = targetInfo;
    const parent = this._sessions.get(parentSessionId);
    // a session opened through a browser session belongs to its own target's tab
    const tab = parent && parent.type !== "browser" ? parent.tab : this._tabOf(targetId) || targetId;
    const openerTab = openerId && this._tabOf(openerId);
    if (tab === targetId && openerTab && this._on.has(openerTab) && !this._on.has(tab)) this._on.set(tab, this._on.get(openerTab));
    const s = {
      id: sessionId,
      parentId: parentSessionId,
      targetId,
      type,
      tab, // targetId of the tab this frame or worker belongs to
      quiet: false,
      enabled: false, // the client asked for the Runtime domain
      real: false, // it is on in Brave
      worlds: new Set(), // isolated worlds every new document gets
      bindings: new Map(), // name → params as Brave got them: Runtime.disable forgets them
      contexts: new Map(), // ids the client knows → frameId
      documents: new Map(), // frameId → a token per document, so late answers about an old one are dropped
    };
    s.quiet = this._wanted(s);
    this._sessions.set(sessionId, s);
  }

  /** @returns {string[]} the sessions opened through it: they are gone too, which Brave doesn't say */
  detached(sessionId) {
    const s = this._sessions.get(sessionId);
    if (!s) return [];
    this._sessions.delete(sessionId);
    const others = [...this._sessions.values()];
    if (!others.some((o) => o.tab === s.tab)) this._on.delete(s.tab);
    return others.filter((o) => o.parentId === sessionId).map((o) => o.id);
  }

  /** Brave is gone, with every session and tab. */
  reset() {
    this._sessions.clear();
    this._on.clear();
  }

  isQuiet(sessionId) {
    const s = this._sessions.get(sessionId);
    return Boolean(s && s.quiet);
  }

  /**
   * Make a tab quiet, or not. isQuiet() answers accordingly at once; resolves
   * when Brave has followed (its Runtime domain closed, or open again), or
   * after SET_TIMEOUT_MS.
   */
  async set(tabTargetId, on) {
    this._on.set(tabTargetId, on);
    const followed = Promise.all([...this._sessions.values()].filter((s) => s.tab === tabTargetId).map((s) => this._follow(s)));
    let timer;
    await Promise.race([followed, new Promise((resolve) => { timer = setTimeout(resolve, SET_TIMEOUT_MS); })]);
    clearTimeout(timer);
  }

  /**
   * A client's command. {msg}: send this to Brave. {answer}: don't; the
   * client gets this result (or the one this promise resolves to).
   */
  command(msg) {
    const s = this._sessions.get(msg.sessionId);
    if (!s) return { msg };
    const p = this._maskScript(msg.method, msg.params || {});
    switch (msg.method) {
      case "Page.addScriptToEvaluateOnNewDocument":
        if (p.worldName) s.worlds.add(p.worldName);
        break;
      case "Runtime.addBinding":
        s.bindings.set(p.name, p);
        break;
      case "Runtime.removeBinding":
        s.bindings.delete(p.name);
        break;
      case "Runtime.enable":
        s.enabled = true;
        if (s.quiet) return { answer: this._guard(this._announceAll(s)).then(() => ({})) };
        s.real = true;
        break;
      case "Runtime.disable":
        s.enabled = false;
        s.contexts.clear();
        s.documents.clear();
        s.bindings.clear();
        if (s.quiet) return { answer: {} };
        s.real = false;
        break;
      case "Runtime.callFunctionOn":
        if (s.quiet && s.enabled) this._setContent(s, p);
        return { msg: { ...msg, params: this._maskCall(p, s.quiet) } };
    }
    return { msg: msg.params ? { ...msg, params: p } : msg };
  }

  _mask(text) {
    return text.replace(OWN_NAMES_RE, (name) => this._masks.get(name));
  }

  _maskScript(method, p) {
    const script = SCRIPT_PARAM[method];
    return script && typeof p[script] === "string" ? { ...p, [script]: this._mask(p[script]) } : p;
  }

  /**
   * Playwright calls a function in a page through its utility script, and the
   * source to run is an argument, the first string among them. The others are
   * data and stay as they are, but for the name of the function a binding's
   * result belongs to, when that is Playwright's own.
   */
  _maskCall(p, quiet) {
    const source = UTILITY_CALL_RE.test(p.functionDeclaration) && (p.arguments || []).find((a) => a && typeof a.value === "string");
    if (!source) return p;
    const value = this._mask(source.value);
    let args = p.arguments.map((a) => (a === source ? { ...a, value } : a));
    if (value !== source.value) args = JSON.parse(JSON.stringify(args).replace(BOUND_ARG, this._mask(BOUND_ARG)));
    if (quiet && value.includes(HIT_TARGET_FN)) args = JSON.parse(JSON.stringify(args).replace(HOVER_ARG, TAP_ARG));
    return { ...p, arguments: args };
  }

  /** Playwright starts waiting for the new document's load when it hears the line: say it before the script runs. */
  _setContent(s, p) {
    const line = SET_CONTENT_RE.exec(JSON.stringify(p.arguments || null));
    if (!line) return;
    this._emit(s.id, "Runtime.consoleAPICalled", {
      type: "debug",
      args: [{ type: "string", value: line[0] }],
      executionContextId: p.executionContextId ?? contextIdOf(p.objectId),
      timestamp: Date.now(),
    });
  }

  /** Brave's reply to a client's command, before the client gets it. */
  reply({ method, params, sessionId }, msg) {
    if (method !== "Page.createIsolatedWorld" || !msg.result) return;
    const s = this._sessions.get(sessionId);
    if (s && s.quiet && s.enabled) this._tell(s, msg.result.executionContextId, params.frameId, params.worldName || "", false);
  }

  /** An event from Brave: false when the client must not get it. */
  event(msg) {
    const s = this._sessions.get(msg.sessionId);
    if (!s) return true;
    const p = msg.params || {};
    switch (msg.method) {
      case "Runtime.executionContextCreated": {
        const { id, auxData } = p.context;
        if (s.contexts.has(id)) return false; // turned quiet just now: ours was first
        s.contexts.set(id, auxData && auxData.frameId);
        return true;
      }
      case "Runtime.executionContextDestroyed":
        s.contexts.delete(p.executionContextId);
        return true;
      case "Runtime.executionContextsCleared":
        s.contexts.clear();
        return true;
      case "Runtime.bindingCalled":
        for (const [name, mask] of this._masks) {
          p.name = p.name.replaceAll(mask, name);
          p.payload = p.payload.replaceAll(mask, name);
        }
        return true;
    }
    if (!s.quiet || !s.enabled) return true;
    switch (msg.method) {
      case "Page.frameAttached":
        this._guard(this._announce(s, p.frameId, false));
        break;
      case "Page.frameNavigated": {
        // a cross-site frame has a parentId, and is the top frame of its own session
        const top = !p.frame.parentId || p.frame.id === s.targetId;
        if (top) {
          s.contexts.clear();
          s.documents.clear();
          this._emit(s.id, "Runtime.executionContextsCleared", {});
        } else {
          this._destroy(s, p.frame.id);
        }
        this._guard(this._announce(s, p.frame.id, top));
        break;
      }
      case "Page.frameDetached":
        this._destroy(s, p.frameId);
        s.documents.delete(p.frameId);
        break;
    }
    return true;
  }

  /** The tab a known target belongs to, or undefined. */
  _tabOf(targetId) {
    for (const s of this._sessions.values()) if (s.targetId === targetId) return s.tab;
    return undefined;
  }

  _wanted(s) {
    if (this.problem) return false;
    return s.type === "service_worker" || (this._on.get(s.tab) ?? this._defaultOn);
  }

  /** Bring a session, and Brave, in line with what its tab should be. */
  async _follow(s) {
    const quiet = this._wanted(s);
    if (quiet === s.quiet) return;
    s.quiet = quiet;
    if (!s.enabled) return;
    if (!quiet) {
      // Brave announces everything again. A page that loads right now may use
      // the ids of the last one, so ours are taken back first.
      s.contexts.clear();
      s.documents.clear();
      this._emit(s.id, "Runtime.executionContextsCleared", {});
      s.real = true;
      await this._call("Runtime.enable", {}, s.id);
      return;
    }
    if (s.real) {
      s.real = false;
      await this._call("Runtime.disable", {}, s.id);
      await Promise.all([...s.bindings.values()].map((p) => this._call("Runtime.addBinding", p, s.id)));
    }
    await this._guard(this._announceAll(s)); // a document may have loaded just before the domain closed
  }

  /** An answer of a shape we don't expect must not take the broker down. */
  _guard(announcing) {
    return announcing.catch((e) => this._giveUp(`Brave answered in a way this relay doesn't know (${e.message})`));
  }

  _live(s) {
    return s.quiet && s.enabled && this._sessions.get(s.id) === s;
  }

  async _announceAll(s) {
    if (WORKER_TYPES.has(s.type)) {
      const id = this._contextIn(await this._call("Runtime.evaluate", { expression: "this" }, s.id), "result");
      if (id !== null && this._live(s)) this._tell(s, id);
      return;
    }
    const tree = await this._call("Page.getFrameTree", {}, s.id);
    if (!tree || !tree.result || !this._live(s)) return;
    const jobs = [];
    const walk = (node, top) => {
      jobs.push(this._announce(s, node.frame.id, top));
      for (const child of node.childFrames || []) walk(child, false);
    };
    walk(tree.result.frameTree, true);
    await Promise.all(jobs);
  }

  /** Tell the client the contexts of the document now in this frame. */
  async _announce(s, frameId, top) {
    const token = {};
    s.documents.set(frameId, token);
    const current = () => this._live(s) && s.documents.get(frameId) === token;
    const world = async (worldName) => {
      const r = await this._call("Page.createIsolatedWorld", { frameId, worldName, grantUniveralAccess: true }, s.id);
      const id = r && r.result && r.result.executionContextId;
      if (id && current() && worldName !== this._helperWorld) this._tell(s, id, frameId, worldName, false);
      return id;
    };
    const worlds = [...s.worlds].map(world);
    const id = top
      ? this._contextIn(await this._call("Runtime.evaluate", { expression: "this" }, s.id), "result")
      : await this._childMainContext(s, await (worlds[0] || world(this._helperWorld)), current);
    if (id !== null && current()) this._tell(s, id, frameId, "", true);
    await Promise.all(worlds);
  }

  /** The main world's context id of a child frame, by way of one of its isolated worlds. */
  async _childMainContext(s, isolatedId, current) {
    if (!isolatedId || !current()) return null;
    const doc = await this._call("Runtime.evaluate", { expression: "document", contextId: isolatedId }, s.id);
    const objectId = doc && doc.result && doc.result.result && doc.result.result.objectId;
    if (!objectId || !current()) return null;
    const node = await this._call("DOM.describeNode", { objectId }, s.id);
    if (!node || !node.result || !current()) return null;
    return this._contextIn(await this._call("DOM.resolveNode", { backendNodeId: node.result.node.backendNodeId }, s.id), "object");
  }

  /** The context id in a reply's remote object; null without one. Gives up when Brave's object ids have changed. */
  _contextIn(reply, key) {
    const objectId = reply && reply.result && reply.result[key] && reply.result[key].objectId;
    if (!objectId) return null;
    const id = contextIdOf(objectId);
    if (id === null) this._giveUp(`Brave's object ids look different now (${String(objectId).slice(0, 80)})`);
    return id;
  }

  _tell(s, id, frameId, name = "", isDefault = true) {
    if (s.contexts.has(id)) return;
    s.contexts.set(id, frameId);
    // with the domain closed Brave doesn't put them in a new document's window
    if (isDefault) for (const p of s.bindings.values()) this._call("Runtime.addBinding", p, s.id);
    const context = { id, origin: "", name, uniqueId: `${s.id}.${id}` };
    if (frameId) context.auxData = { isDefault, type: isDefault ? "default" : "isolated", frameId };
    this._emit(s.id, "Runtime.executionContextCreated", { context });
  }

  _destroy(s, frameId) {
    for (const [id, frame] of s.contexts) {
      if (frame !== frameId) continue;
      s.contexts.delete(id);
      this._emit(s.id, "Runtime.executionContextDestroyed", { executionContextId: id, executionContextUniqueId: `${s.id}.${id}` });
    }
  }

  /** Working tools come first: open the domain for real everywhere, and say so. */
  _giveUp(why) {
    if (this.problem) return;
    this.problem = why;
    this._log(`quiet mode is off, pages can tell that a debugger is attached: ${why}`);
    for (const s of this._sessions.values()) this._follow(s);
  }
}

module.exports = { QuietRuntime, contextIdOf, OWN_NAMES };
