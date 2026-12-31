// snapshot-refs.js — a snapshot ref (e1, e2, ...) acts on the element the
// snapshot showed, or the call is refused.
//
// Upstream keeps a ref as role + name + "the nth of those" and looks it up
// again on the whole page when the ref is used. So the click went to another
// element, without an error, when the page had changed (rows A, B, C each
// with a "Delete": row A goes away, B's ref deletes C) and also when it had
// not: a ref from a snapshot of one section counted from the top of the page,
// one from a maxDepth snapshot didn't count the elements cut off, one to a
// field without a name was the first field on the page.
//
// Here the elements are kept as the snapshot is taken: Playwright's printed
// tree has them, and for the cursorInteractive entries upstream's own scan
// says which it means. Each gets a mark ("e2@7": ref e2 of snapshot 7), and
// the selector "aria-ref=e2@7" finds it for as long as it is in the page with
// the same role and name. A tool that is given a ref gets that selector
// instead. All of it is in Playwright's isolated world, out of the page's reach.
//
// Limits:
// - A page that reuses one element for another row (a list keyed by index, a
//   recycled row) keeps the ref on that element.
// - A cursorInteractive entry's name is its text, so the ref to a card with a
//   countdown goes stale as it ticks.
// - Of two snapshots of one tab taken at the same time, the refs are those of
//   the one that ends last.
// - Refs of a snapshot inside an iframe are refused: the tools look in the
//   main page.
// - Legacy mode runs upstream in a child process, which this doesn't reach.

"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

/** The upstream tools that take a ref, and in which arguments. */
const REF_ARGS = Object.freeze({
  "content_take-screenshot": ["selector"],
  "interaction_click": ["selector"],
  "interaction_drag": ["sourceSelector", "targetSelector"],
  "interaction_fill": ["selector"],
  "interaction_hover": ["selector"],
  "interaction_press-key": ["selector"],
  "interaction_scroll": ["selector"],
  "interaction_select": ["selector"],
});

const ANSWER_MS = 2_000; // a page in a loop or behind an alert doesn't answer
const NO_ANSWER = new Error("the page does not answer");
const TAKE_A_NEW_ONE = "Take a new snapshot (a11y_take-aria-snapshot) and use its refs, or use a CSS selector.";
const PROBLEMS = Object.freeze({
  navigated: "is from before the page navigated",
  untied: "could not be tied to one element",
  gone: "is no longer on the page",
  renamed: "has another role or name now",
});

const REF_RE = /^(?:@|ref=)?(e\d+)$/i; // as upstream's parseRef
const STATE = Symbol("browser-mcp-relay.snapshotRefs");
const WRAPPED = Symbol("browser-mcp-relay.snapshotRefs.wrapped");
const currentCall = new AsyncLocalStorage(); // {maxDepth, taken, refs, labels, asked} of the running tool call
let snapshots = 0;

/** Runs once in a document, on Playwright's InjectedScript. On its own, so that what it leaves there keeps no snapshot's elements alive. */
function install(injected) {
  if (injected.snapshotRefs) return;
  const { getAriaRole, getElementAccessibleName, normalizeWhiteSpace } = injected.utils;
  const ariaName = (el) => normalizeWhiteSpace(getElementAccessibleName(el, false) || "");
  const textName = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim().slice(0, 80); // upstream's getName
  const taken = new Map(); // snapshot → what `print` and `scan` found, until `hold` or `drop`
  let held = new Map(); // mark → {element, role, name, nameOf}
  let last = held; // the same of the snapshot before, for a call that still runs with its refs
  const itemOf = (mark) => held.get(mark) || last.get(mark);

  /** The snapshot's text, as Playwright prints it. */
  function print(id, element) {
    const text = injected.ariaSnapshot(element, { mode: "default" });
    taken.set(id, { text, root: injected._lastAriaSnapshotForQuery.root });
    return text;
  }

  /**
   * Before upstream's scan without `entries`, after it with what it found: an
   * element is the one it saw when it stood at that place before and after,
   * and the scan went through as many as there were before.
   */
  function scan(id, rootSelector, entries) {
    const all = [...(rootSelector == null ? document.body : document.querySelector(rootSelector)).querySelectorAll("*")];
    const snapshot = taken.get(id);
    if (entries) snapshot.scanned = entries.map(({ at, of }) => (all[at] === snapshot.before[at] && of === snapshot.before.length ? all[at] : null));
    else snapshot.before = all;
  }

  const drop = (id) => taken.delete(id);

  /**
   * Ties `refs` ({mark, role, name}, in order) to elements. The nth ref to a
   * "button Delete" is the nth such line of the text; when there are not
   * equally many of both, they stay untied.
   */
  function hold(id, refs, maxDepth = Infinity) {
    const { text, root, scanned = [] } = taken.get(id);
    drop(id);
    last = held;
    held = new Map();
    const [ELEMENT] = Object.getOwnPropertySymbols(root); // Playwright's key for a node's element
    const nodes = [];
    const walk = (node, depth) => {
      if (typeof node === "string") return;
      nodes.push({ node, depth });
      for (const child of node.children) walk(child, depth + 1);
    };
    for (const child of root.children) walk(child, 0);
    const lines = text.split("\n").filter((line) => !/^\s*- (text: |\/)/.test(line)); // the others print one node each
    if (nodes.length !== lines.length) throw new Error("the text has other lines than the tree");

    const group = (map, key, item) => { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); };
    const found = new Map();
    lines.forEach((line, i) => {
      const [, role, name = ""] = /^\s*-\s*(\w+)(?:\s+"([^"]*)")?/.exec(line) || []; // as upstream reads it; no match for a line printed in quotes as a whole
      const { node, depth } = nodes[i];
      if (role && depth <= maxDepth) group(found, `${role.toLowerCase()} ${name}`, { element: node[ELEMENT], role: node.role, name: node.name, nameOf: ariaName });
    });
    const wanted = new Map();
    const isScanned = ({ role }) => role === "clickable" || role === "focusable";
    for (const ref of refs) if (!isScanned(ref)) group(wanted, `${ref.role} ${ref.name || ""}`, ref.mark);
    for (const [key, marks] of wanted) {
      const items = found.get(key);
      if (items?.length === marks.length) marks.forEach((mark, i) => held.set(mark, items[i]));
    }
    refs.filter(isScanned).forEach(({ mark, name = "" }, i) => {
      if (scanned[i]) held.set(mark, { element: scanned[i], name, nameOf: textName });
    });
  }

  function status(mark) {
    const item = itemOf(mark);
    if (!item) return "untied";
    const { element, role, name, nameOf } = item;
    if (!element.isConnected) return "gone";
    if (role && getAriaRole(element) !== role) return "renamed";
    const now = nameOf(element);
    if (now === name) return "held";
    return now ? "renamed" : "nameless"; // it has none while it, or what names it, is hidden
  }

  const engine = injected._engines.get("aria-ref");
  injected._engines.set("aria-ref", {
    queryAll(scope, selector) {
      const [, mark, label] = /^(e\d+@\d+)(\/label)?$/.exec(selector) || [];
      if (!mark) return engine.queryAll(scope, selector);
      // upstream waits 2 s for each label's element: one that is gone has no box, which it takes for an answer
      if (label) return [itemOf(mark)?.element || document.createElement("i")];
      return status(mark) === "held" ? [itemOf(mark).element] : [];
    },
  });
  injected.snapshotRefs = { print, scan, drop, hold, status };
}

/** `promise`, or NO_ANSWER after `ms` (0: no limit, as in Playwright). */
function within(ms, promise) {
  if (!ms) return promise;
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(NO_ANSWER), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const isolatedWorld = async (frame) => (await frame._utilityContext()).injectedScript();
/** Runs `fn(injected, arg)` in the frame's isolated world. */
const inFrame = (frame, fn, arg) => within(ANSWER_MS, isolatedWorld(frame).then((injected) => injected.evaluate(fn, arg)));

function mainFrame(page) {
  try {
    return page._connection.toImpl(page).mainFrame();
  } catch {
    return undefined; // the page was closed
  }
}

/** Playwright's locator.ariaSnapshot(), when a tool call takes a snapshot: prints it and keeps its tree in one step. */
const keepTheTree = (ariaSnapshot) => async function printAndKeep(options) {
  const call = currentCall.getStore();
  if (!call) return ariaSnapshot.call(this, options); // a script in `execute`; upstream's tools pass no options
  for (let tries = 2; tries; tries--) { // again when the page goes to another one meanwhile
    const handle = await this.elementHandle(); // waits for it, as ariaSnapshot does
    let taken;
    try {
      const element = this._frame._connection.toImpl(handle);
      taken = { id: ++snapshots, frame: element._frame };
      const text = await within(this._frame._timeout({}), (async () => {
        await (await isolatedWorld(taken.frame)).evaluate(install);
        return element.evaluateInUtility(([injected, el, snapshot]) => injected.snapshotRefs.print(snapshot, el), taken.id);
      })());
      if (text === "error:notconnected") continue;
      call.taken = taken;
      return text;
    } catch (e) {
      if (e !== NO_ANSWER) continue;
      call.taken = taken; // the page may still print it, so it has to be dropped
      throw e;
    } finally {
      handle.dispose().catch(() => {});
    }
  }
  return ariaSnapshot.call(this); // Playwright's own; its refs are refused
};

/** Playwright's page.evaluate(), when upstream scans for cursorInteractive elements: has the scan say where in the page each one is. */
const keepTheScanned = (evaluate) => async function scanAndKeep(fn, arg) {
  const { taken } = currentCall.getStore() ?? {};
  if (!taken || !arg?.nativeTags) return evaluate.apply(this, arguments);
  const scan = (entries) => inFrame(taken.frame, (injected, args) => injected.snapshotRefs.scan(...args), [taken.id, arg.rootSel, entries]).catch(() => {}); // untied then
  await scan();
  const source = String(fn).replace("candidates.push({", "candidates.push({at:i,").replace("out.push({", "out.push({at:c.at,of:all.length,");
  const entries = await evaluate.call(this, Object.assign(() => {}, { toString: () => source }), arg);
  await scan(entries.map(({ at, of }) => ({ at, of })));
  return entries;
};

function wrapOnce(proto, name, wrapper) {
  if (!proto[name][WRAPPED]) proto[name] = Object.assign(wrapper(proto[name]), { [WRAPPED]: true });
}

const markOf = (state, ref) => `${ref}@${state.id}`;

/** Per-session: ties the refs of every snapshot upstream takes to their elements. */
function bindSnapshotRefs(ctx) {
  const { setRefMap, getRefMap } = ctx;
  if (typeof setRefMap !== "function" || typeof getRefMap !== "function") return;
  wrapOnce(Object.getPrototypeOf(ctx.page.locator("body")), "ariaSnapshot", keepTheTree);
  wrapOnce(Object.getPrototypeOf(ctx.page), "evaluate", keepTheScanned);
  ctx.setRefMap = function setAndHold(refs) {
    setRefMap.call(this, refs);
    const call = currentCall.getStore() ?? {};
    const { id, frame } = call.taken ?? { id: ++snapshots };
    const state = { id, page: ctx.page, refs: { ...refs } };
    // a screenshot first asks for the refs; when it then takes a snapshot of its own, it labels from the very object it passes here
    call.labels = Object.assign(call.asked ? refs : {}, labelsFor(state, Object.keys(refs)));
    call.refs = state.refs;
    const entries = Object.entries(state.refs).map(([ref, { role, name }]) => ({ mark: markOf(state, ref), role, name }));
    state.untied = !frame || frame !== mainFrame(ctx.page);
    state.ready = state.untied || inFrame(frame, (injected, args) => injected.snapshotRefs.hold(...args), [id, entries, call.maxDepth])
      .catch((e) => { state.untied = e !== NO_ANSWER; });
    ctx[STATE] = state;
  };
  ctx.getRefMap = function labelsOrRefs() {
    const call = currentCall.getStore();
    if (!call) return getRefMap.call(this);
    call.asked = true;
    return call.labels ?? {};
  };
}

/** How it is with each ref now: "held", "nameless" (the tool waits for it) or one of PROBLEMS. Undefined for a page that doesn't answer. */
async function statusOf(ctx, refs) {
  const state = ctx[STATE];
  await state.ready;
  if (state.page !== ctx.page) return refs.map(() => "navigated");
  if (state.untied) return refs.map(() => "untied");
  return inFrame(mainFrame(state.page), (injected, marks) => marks.map((mark) => injected.snapshotRefs?.status(mark) ?? "navigated"), refs.map((ref) => markOf(state, ref))).catch(() => undefined);
}

/** The selector for the element `value` means: a ref is looked up, anything else goes through as it came. */
async function resolveRef(ctx, value) {
  const ref = REF_RE.exec(value.trim())?.[1].toLowerCase();
  if (!ref) return value;
  const state = ctx[STATE];
  const entry = state?.refs[ref];
  if (!entry) throw new Error(`Ref ${ref} is not in this tab's latest snapshot. ${TAKE_A_NEW_ONE}`);
  const [status] = (await statusOf(ctx, [ref])) ?? []; // without an answer too, the selector finds that element or none, so the tool can wait for the page
  if (PROBLEMS[status]) throw new Error(`Ref ${ref} (${entry.role}${entry.name ? ` "${entry.name}"` : ""}) ${PROBLEMS[status]}. ${TAKE_A_NEW_ONE}`);
  return `aria-ref=${markOf(state, ref)}`;
}

/**
 * What an annotated screenshot draws. Upstream looks a label's element up by
 * role, name and number, but one of a CSS entry ("clickable") by its selector.
 */
const labelsFor = (state, refs) =>
  Object.fromEntries(refs.map((ref) => [ref, { role: "clickable", name: state.refs[ref].name, selector: `aria-ref=${markOf(state, ref)}/label`, nth: undefined }]));

/** The labels of the latest snapshot. Without one, undefined: upstream then takes its own. */
async function latestLabels(ctx) {
  const state = ctx[STATE];
  const refs = Object.keys(state?.refs ?? {});
  if (!refs.length) return undefined;
  const statuses = await statusOf(ctx, refs);
  const usable = refs.filter((_, i) => !PROBLEMS[statuses?.[i]]);
  // upstream would take a new snapshot here, and e1 would silently mean something else from then on
  if (!usable.length) throw new Error(`Nothing to label: none of the latest snapshot's elements is on the page now. ${TAKE_A_NEW_ONE}`);
  return labelsFor(state, usable);
}

/** Upstream's tool, given the element itself for each ref in its arguments. */
function withSnapshotRefs(tool) {
  const name = tool.name();
  async function handle(ctx, args) {
    const given = { ...args };
    for (const key of REF_ARGS[name] || []) {
      if (typeof given[key] === "string") given[key] = await resolveRef(ctx, given[key]);
    }
    const call = { refs: ctx[STATE]?.refs };
    if (name === "a11y_take-aria-snapshot" && !args.interactiveOnly) call.maxDepth = args.maxDepth; // upstream ignores it with interactiveOnly
    if (name === "content_take-screenshot" && args.annotate && !args.annotateContent && !args.annotateCursorInteractive) {
      call.labels = await latestLabels(ctx); // with those two options upstream takes a new snapshot
    }
    const frame = ctx.page.mainFrame();
    /**
     * Another document has none of the labels' elements, and upstream would wait 2 s for each: it skips the ones taken away here.
     * One stays: with none, upstream would take a snapshot of the new page, and e1 would silently mean something else.
     */
    const onNavigated = (e) => { // as in trackInFlightRequests: not for a new #hash
      if (e.newDocument && !e.error) for (const ref of Object.keys(call.labels ?? {}).slice(1)) delete call.labels[ref];
    };
    frame._eventEmitter.on("navigated", onNavigated);
    try {
      const result = await currentCall.run(call, () => tool.handle(ctx, given));
      for (const a of result?.annotations || []) a.role = call.refs[a.ref].role;
      return result;
    } finally {
      frame._eventEmitter.off("navigated", onNavigated);
      if (call.taken) inFrame(call.taken.frame, (injected, id) => injected.snapshotRefs.drop(id), call.taken.id).catch(() => {});
    }
  }
  return Object.create(tool, { handle: { value: handle } });
}

module.exports = { REF_ARGS, bindSnapshotRefs, withSnapshotRefs };
