// quiet-runtime.test.js — the CDP proxy's quiet mode, without a browser: a
// tab's Runtime domain is never enabled, and the client still hears about
// every execution context. The real-Brave proof is test/stealth.test.js.

const test = require("node:test");
const assert = require("node:assert");

const { QuietRuntime, contextIdOf, OWN_NAMES } = require("../src/broker/quiet-runtime.js");

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 20; i++) await tick(); }

/**
 * A renderer behind the pipe: frames with a main context each, isolated
 * worlds made on demand, object ids shaped like Brave's
 * ("<isolate>.<context>.<n>"). sent = every command the module sent itself.
 */
function fakeRenderer({ objectId = (ctx) => `-85393.${ctx}.1` } = {}) {
  let nextId = 1;
  const frames = new Map(); // frameId → {parentId, main, worlds: Map(name → id)}
  const sent = [];
  const gates = []; // resolvers of held calls
  const r = {
    frames,
    sent,
    hold: false,
    release() { for (const g of gates.splice(0)) g(); },
    doc(frameId, parentId) { // a new document in this frame
      frames.set(frameId, { parentId, main: nextId++, worlds: new Map() });
      return { id: frameId, ...(parentId ? { parentId } : {}), url: "https://x.test/" };
    },
    main: (frameId) => frames.get(frameId).main,
    methods: () => sent.map((m) => m.method),
    async call(method, params, sessionId) {
      sent.push({ method, params, sessionId });
      const reply = r.answer(method, params); // from the document that is there now, however late it arrives
      if (r.hold) await new Promise((res) => gates.push(res));
      return reply;
    },
    answer(method, params) {
      switch (method) {
        case "Page.getFrameTree": {
          const [root, ...rest] = [...frames.entries()].map(([id, f]) => ({ frame: { id, parentId: f.parentId } }));
          return { result: { frameTree: { ...root, childFrames: rest } } };
        }
        case "Page.createIsolatedWorld": {
          const f = frames.get(params.frameId);
          if (!f) return { error: { message: "No frame for given id found" } };
          if (!f.worlds.has(params.worldName)) f.worlds.set(params.worldName, nextId++);
          return { result: { executionContextId: f.worlds.get(params.worldName) } };
        }
        case "Runtime.evaluate": {
          if (params.contextId === undefined) {
            const root = [...frames.values()].find((f) => !f.parentId);
            return { result: { result: { objectId: objectId(root ? root.main : 1) } } };
          }
          return { result: { result: { objectId: `doc.${params.contextId}` } } };
        }
        case "DOM.describeNode": return { result: { node: { backendNodeId: Number(params.objectId.split(".")[1]) } } };
        case "DOM.resolveNode": {
          const f = [...frames.values()].find((x) => [...x.worlds.values()].includes(params.backendNodeId));
          return { result: { object: { objectId: objectId(f.main) } } };
        }
        default: return { result: {} };
      }
    },
  };
  return r;
}

function setup(opts = {}) {
  const renderer = fakeRenderer(opts.renderer);
  const events = []; // what the client is told
  const logs = [];
  const quiet = new QuietRuntime({
    call: (m, p, s) => renderer.call(m, p, s),
    emit: (sessionId, method, params) => events.push({ sessionId, method, params }),
    log: (m) => logs.push(m),
    defaultOn: opts.defaultOn,
  });
  /** An event from the browser, through the filter: recorded if the client sees it. */
  const event = (sessionId, method, params) => { if (quiet.event({ sessionId, method, params })) events.push({ sessionId, method, params }); };
  /** A client's command: what is forwarded (null = nothing) and the local answer, if any. */
  const command = async (sessionId, method, params) => {
    const r = quiet.command({ id: 1, method, params, sessionId });
    if (r.answer !== undefined) return { forwarded: null, answer: await r.answer };
    return { forwarded: r.msg };
  };
  const created = () => events.filter((e) => e.method === "Runtime.executionContextCreated").map((e) => e.params.context);
  const names = () => events.map((e) => e.method);
  return { quiet, renderer, events, logs, event, command, created, names };
}

const page = (id, extra = {}) => ({ targetId: id, type: "page", ...extra });

/** A quiet page session "S" on target "T" with one document, Playwright-style. */
async function quietPage(opts) {
  const h = setup(opts);
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  await h.command("S", "Page.addScriptToEvaluateOnNewDocument", { source: "", worldName: "util" });
  await h.command("S", "Runtime.enable", {});
  return h;
}

test("contextIdOf: the context is the middle part of Brave's object ids; anything else is null", () => {
  assert.strictEqual(contextIdOf("4644862481180342420.6.1"), 6);
  assert.strictEqual(contextIdOf("-8539310113019728829.12.3"), 12);
  for (const bad of ["", "7.1", "{\"injectedScriptId\":1,\"id\":2}", "a.b.c", undefined, null]) assert.strictEqual(contextIdOf(bad), null, String(bad));
});

test("a tab that is not quiet: Runtime.enable and every event go through untouched", async () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  const msg = { id: 1, method: "Runtime.enable", params: {}, sessionId: "S" };
  assert.deepStrictEqual(h.quiet.command(msg), { msg });
  h.event("S", "Runtime.executionContextCreated", { context: { id: 5, auxData: { frameId: "T", isDefault: true } } });
  h.event("S", "Runtime.consoleAPICalled", { type: "log" });
  h.event("S", "Page.frameNavigated", { frame: { id: "T" } });
  await settle();
  assert.deepStrictEqual(h.names(), ["Runtime.executionContextCreated", "Runtime.consoleAPICalled", "Page.frameNavigated"]);
  assert.deepStrictEqual(h.renderer.sent, []);
});

test("quiet: Runtime.enable never reaches Brave; the client gets every frame's contexts, then its answer", async () => {
  const h = setup();
  h.renderer.doc("T");
  h.renderer.doc("F", "T");
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  await h.command("S", "Page.addScriptToEvaluateOnNewDocument", { source: "", worldName: "util" });
  const r = await h.command("S", "Runtime.enable", {});
  assert.deepStrictEqual(r, { forwarded: null, answer: {} });
  assert.ok(!h.renderer.methods().includes("Runtime.enable"));
  const by = (frameId, isDefault) => h.created().find((c) => c.auxData.frameId === frameId && c.auxData.isDefault === isDefault);
  for (const f of ["T", "F"]) {
    assert.strictEqual(by(f, true).id, h.renderer.main(f), `${f}: main world`);
    assert.strictEqual(by(f, true).name, "");
    assert.strictEqual(by(f, false).id, h.renderer.frames.get(f).worlds.get("util"), `${f}: utility world`);
    assert.strictEqual(by(f, false).name, "util");
  }
  assert.strictEqual(h.created().length, 4);
});

test("quiet: a world the client makes itself is announced once, before its reply; the module's own helper world never is", async () => {
  const h = setup();
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  await h.command("S", "Runtime.enable", {}); // no world registered yet
  assert.deepStrictEqual(h.created().map((c) => c.auxData.isDefault), [true]);
  const params = { frameId: "T", worldName: "util", grantUniveralAccess: true };
  assert.deepStrictEqual((await h.command("S", "Page.createIsolatedWorld", params)).forwarded.params, params);
  h.quiet.reply({ method: "Page.createIsolatedWorld", params, sessionId: "S" }, { result: { executionContextId: 77 } });
  h.quiet.reply({ method: "Page.createIsolatedWorld", params, sessionId: "S" }, { result: { executionContextId: 77 } });
  assert.deepStrictEqual(h.created().filter((c) => c.name === "util").map((c) => c.id), [77]);
});

test("quiet: a main-frame navigation clears the contexts, then announces the new document's, registered worlds included", async () => {
  const h = await quietPage();
  h.events.length = 0;
  const frame = h.renderer.doc("T");
  h.event("S", "Page.frameNavigated", { frame });
  await settle();
  assert.deepStrictEqual(h.names().slice(0, 2), ["Runtime.executionContextsCleared", "Page.frameNavigated"]);
  assert.deepStrictEqual(h.created().map((c) => [c.name, c.id]).sort(), [["", h.renderer.main("T")], ["util", h.renderer.frames.get("T").worlds.get("util")]].sort());
});

test("quiet: a slow answer about a document that is already gone is dropped", async () => {
  const h = await quietPage();
  h.events.length = 0;
  h.renderer.hold = true;
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  await settle();
  const second = h.renderer.doc("T"); // navigated again before the first answers came
  h.event("S", "Page.frameNavigated", { frame: second });
  h.renderer.hold = false;
  h.renderer.release();
  await settle();
  assert.deepStrictEqual(h.created().filter((c) => c.auxData.isDefault).map((c) => c.id), [h.renderer.main("T")]);
});

test("quiet: child frames come and go with their contexts", async () => {
  const h = await quietPage();
  h.events.length = 0;
  h.renderer.doc("F", "T");
  h.event("S", "Page.frameAttached", { frameId: "F", parentFrameId: "T" });
  await settle();
  const first = h.created().map((c) => c.id);
  assert.strictEqual(first.length, 2);
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("F", "T") });
  await settle();
  const destroyed = () => h.events.filter((e) => e.method === "Runtime.executionContextDestroyed").map((e) => e.params.executionContextId);
  assert.deepStrictEqual(destroyed().sort(), [...first].sort());
  assert.ok(!h.names().includes("Runtime.executionContextsCleared"), "the main frame's contexts stay");
  const second = h.created().map((c) => c.id).slice(2);
  assert.ok(second.includes(h.renderer.main("F")));
  h.event("S", "Page.frameDetached", { frameId: "F" });
  assert.deepStrictEqual(destroyed().slice(2).sort(), [...second].sort());
});

test("quiet: a cross-site frame's own session treats its root frame as the main one (it has a parentId)", async () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  h.quiet.attached("I", { targetId: "F", type: "iframe" }, "S");
  h.renderer.doc("F");
  await h.command("I", "Runtime.enable", {});
  h.events.length = 0;
  h.event("I", "Page.frameNavigated", { frame: { ...h.renderer.doc("F"), parentId: "T" } });
  await settle();
  assert.deepStrictEqual(h.names(), ["Runtime.executionContextsCleared", "Page.frameNavigated", "Runtime.executionContextCreated"]);
});

test("turned on for a tab already in use: the domain is closed once, known contexts stay, bindings are put back", async () => {
  const h = setup();
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  await h.command("S", "Page.addScriptToEvaluateOnNewDocument", { source: "", worldName: "util" });
  await h.command("S", "Runtime.enable", {});
  await h.command("S", "Runtime.addBinding", { name: "report" });
  const mainId = h.renderer.main("T");
  h.renderer.frames.get("T").worlds.set("util", 900);
  h.event("S", "Runtime.executionContextCreated", { context: { id: mainId, name: "", auxData: { frameId: "T", isDefault: true } } });
  h.event("S", "Runtime.executionContextCreated", { context: { id: 900, name: "util", auxData: { frameId: "T", isDefault: false } } });
  h.events.length = 0;
  await h.quiet.set("T", true);
  await h.quiet.set("T", true);
  await settle();
  assert.strictEqual(h.renderer.methods().filter((m) => m === "Runtime.disable").length, 1);
  assert.deepStrictEqual(h.renderer.sent.filter((m) => m.method === "Runtime.addBinding").map((m) => m.params.name), ["report"]);
  assert.deepStrictEqual(h.names(), [], "nothing the client already knows is said again");
  // and it now works like any quiet tab
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  await settle();
  assert.ok(h.created().some((c) => c.id === h.renderer.main("T")));
});

test("turned on while the page can't answer (a dialog is open): set() goes on after a few seconds, and the contexts still come", async (t) => {
  const h = setup();
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  await h.command("S", "Runtime.enable", {});
  h.renderer.hold = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let done = false;
  h.quiet.set("T", true).then(() => { done = true; });
  await settle();
  assert.strictEqual(done, false);
  t.mock.timers.tick(5000);
  await settle();
  assert.strictEqual(done, true);
  h.renderer.hold = false;
  h.renderer.release();
  await settle();
  assert.deepStrictEqual(h.created().map((c) => c.id), [h.renderer.main("T")]);
});

test("turned on mid-navigation: a context Brave had no time to announce is found", async () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  await h.command("S", "Runtime.enable", {});
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  h.quiet.set("T", true); // before executionContextCreated arrived
  await settle();
  assert.deepStrictEqual(h.created().map((c) => c.id), [h.renderer.main("T")]);
});

test("turned off: the made-up contexts are gone for the client, and it hears all of Brave's, also when a new page reuses their ids", async () => {
  const h = await quietPage();
  const known = h.created().map((c) => c.id);
  h.events.length = 0;
  h.quiet.set("T", false);
  await settle();
  assert.strictEqual(h.renderer.methods().filter((m) => m === "Runtime.enable").length, 1);
  assert.deepStrictEqual(h.names(), ["Runtime.executionContextsCleared"]);
  for (const id of [...known, 555]) h.event("S", "Runtime.executionContextCreated", { context: { id, auxData: { frameId: "T" } } });
  assert.deepStrictEqual(h.created().map((c) => c.id), [...known, 555]);
});

test("a session that never asked for Runtime gets no context events, and turning quiet off opens nothing for it", async () => {
  const h = setup();
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  h.quiet.set("T", false);
  await settle();
  assert.deepStrictEqual(h.names(), ["Page.frameNavigated"]);
  assert.deepStrictEqual(h.renderer.sent, []);
});

test("Runtime.disable from the client: answered here, and its contexts are forgotten", async () => {
  const h = await quietPage();
  assert.deepStrictEqual(await h.command("S", "Runtime.disable"), { forwarded: null, answer: {} });
  h.events.length = 0;
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  await settle();
  assert.deepStrictEqual(h.names(), ["Page.frameNavigated"]);
  await h.command("S", "Runtime.enable");
  assert.strictEqual(h.created().length, 2, "enabling again announces them again");
});

test("inherited: a quiet tab's frames, workers and popups are quiet from their first command; other tabs are not", () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  h.quiet.attached("O", page("T2"));
  h.quiet.set("T", true);
  h.quiet.attached("I", { targetId: "F", type: "iframe" }, "S");
  h.quiet.attached("W", { targetId: "W1", type: "worker" }, "I");
  h.quiet.attached("P", page("T3", { openerId: "T" }));
  h.quiet.attached("S2", page("T")); // a second session on the same tab
  assert.deepStrictEqual(["S", "I", "W", "P", "S2", "O"].map((s) => h.quiet.isQuiet(s)), [true, true, true, true, true, false]);
  h.quiet.set("T", false);
  assert.deepStrictEqual(["S", "I", "W", "S2"].map((s) => h.quiet.isQuiet(s)), [false, false, false, false]);
});

test("a second session on a tab, opened through a browser session (Playwright's newCDPSession), is as quiet as the tab", () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  h.quiet.attached("O", page("T2"));
  h.quiet.set("T", true);
  h.quiet.attached("B", { targetId: "browser-1", type: "browser" });
  h.quiet.attached("S2", page("T"), "B");
  h.quiet.attached("O2", page("T2"), "B");
  assert.deepStrictEqual(["S2", "O2"].map((s) => h.quiet.isQuiet(s)), [true, false]);
  h.quiet.set("T2", true);
  assert.strictEqual(h.quiet.isQuiet("O2"), true, "and it follows the tab");
});

test("a frame inside a tab turned on later becomes quiet with it", async () => {
  const h = setup();
  h.renderer.doc("F");
  h.quiet.attached("S", page("T"));
  h.quiet.attached("I", { targetId: "F", type: "iframe" }, "S");
  await h.command("I", "Runtime.enable");
  h.quiet.set("T", true);
  await settle();
  assert.strictEqual(h.quiet.isQuiet("I"), true);
  assert.deepStrictEqual(h.renderer.sent.filter((m) => m.method === "Runtime.disable").map((m) => m.sessionId), ["I"]);
});

test("set() before the tab's session exists: the session is quiet when it attaches", () => {
  const h = setup();
  h.quiet.set("T", true);
  h.quiet.attached("S", page("T"));
  assert.strictEqual(h.quiet.isQuiet("S"), true);
});

test("defaultOn: every tab is quiet unless it is turned off", () => {
  const h = setup({ defaultOn: true });
  h.quiet.attached("S", page("T"));
  h.quiet.attached("O", page("T2"));
  h.quiet.set("T2", false);
  assert.deepStrictEqual([h.quiet.isQuiet("S"), h.quiet.isQuiet("O")], [true, false]);
});

test("a frame that goes away takes the sessions opened through it along (its workers)", () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  h.quiet.attached("I", { targetId: "F", type: "iframe" }, "S");
  h.quiet.attached("W", { targetId: "W1", type: "worker" }, "I");
  assert.deepStrictEqual(h.quiet.detached("W2"), []);
  assert.deepStrictEqual(h.quiet.detached("I"), ["W"]);
});

test("a worker's context is found from its global object", async () => {
  const h = setup();
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  h.quiet.attached("W", { targetId: "W1", type: "worker" }, "S");
  assert.deepStrictEqual(await h.command("W", "Runtime.enable", {}), { forwarded: null, answer: {} });
  assert.deepStrictEqual(h.renderer.methods(), ["Runtime.evaluate"]);
  assert.deepStrictEqual(h.created().map((c) => [c.id, c.auxData]), [[1, undefined]]);
});

test("service workers are always quiet: no tab owns them, and nothing here reads their console", async () => {
  const h = setup();
  h.quiet.attached("SW", { targetId: "X", type: "service_worker" });
  assert.strictEqual((await h.command("SW", "Runtime.enable", {})).forwarded, null);
});

test("quiet: Playwright's own names never reach the page, and a binding call comes back under its real name", async () => {
  const h = await quietPage();
  const sent = async (method, params) => (await h.command("S", method, params)).forwarded.params;
  const src = "globalThis.__pwClock; x.dispatchEvent(new Event('__playwright_mark_target__'))";
  const seen = [
    (await sent("Runtime.evaluate", { expression: src, contextId: 3 })).expression,
    (await sent("Runtime.callFunctionOn", { functionDeclaration: src, objectId: "1.2.3" })).functionDeclaration,
    (await sent("Page.addScriptToEvaluateOnNewDocument", { source: src })).source,
    (await sent("Runtime.addBinding", { name: "__playwright__binding__" })).name,
  ];
  for (const s of seen) assert.ok(!/__pw|playwright/i.test(s), s);
  assert.strictEqual(seen[0], seen[1], "the same name every time: scripts refer to each other's");
  h.event("S", "Runtime.bindingCalled", { name: seen[3], payload: "{}", executionContextId: 3 });
  assert.strictEqual(h.events.at(-1).params.name, "__playwright__binding__");
  // the caller's own data is not touched
  const args = [{ value: "text about __pwClock" }];
  assert.deepStrictEqual((await sent("Runtime.callFunctionOn", { functionDeclaration: "f", arguments: args })).arguments, args);
});

test("quiet: Playwright's page.setContent waits for a console line it prints itself; the client gets that one, before the script runs", async () => {
  const h = await quietPage();
  h.events.length = 0;
  const tag = "--playwright--set--content--frame@1f--2--";
  const params = { functionDeclaration: "f", objectId: "-5.31.7", arguments: [{ value: { html: "<p>" } }, { value: { o: [{ k: "tag", v: tag }] } }] };
  const { forwarded } = await h.command("S", "Runtime.callFunctionOn", params);
  assert.deepStrictEqual(forwarded.params, params);
  assert.deepStrictEqual(h.events, [{ sessionId: "S", method: "Runtime.consoleAPICalled", params: { type: "debug", args: [{ type: "string", value: tag }], executionContextId: 31, timestamp: h.events[0].params.timestamp } }]);
  h.quiet.set("T", false);
  h.events.length = 0;
  await h.command("S", "Runtime.callFunctionOn", params);
  assert.deepStrictEqual(h.events, [], "Brave reports it itself when the domain is open");
});

/** Playwright's call of a function in a page: the source is an argument of its utility script. */
const evaluate = (source, ...args) => ({
  functionDeclaration: "(utilityScript, ...args) => utilityScript.evaluate(...args)",
  arguments: [{ objectId: "1.3.1" }, { value: true }, { value: true }, { value: source }, { value: args.length }, ...args.map((value) => ({ value }))],
  objectId: "1.3.1",
});

test("names in a function's source are replaced too, and in its arguments when the source uses them; anyone else's text never is", async () => {
  const h = await quietPage();
  const call = async (...args) => (await h.command("S", "Runtime.callFunctionOn", evaluate(...args))).forwarded.params.arguments.map((a) => a.value);
  const name = (await h.command("S", "Runtime.addBinding", { name: "__pwWebSocketBinding" })).forwarded.params.name;
  const [, , , source, , arg] = await call("(a) => globalThis['__playwright__binding__controller__'].deliverBindingResult(a)", { o: [{ k: "name", v: "__pwWebSocketBinding" }] });
  assert.ok(!/__pw|__playwright/.test(source), source);
  assert.deepStrictEqual(arg, { o: [{ k: "name", v: name }] });
  const mine = ["(t) => { window.__pwaHook = t; }", "how to use __pwClock"];
  assert.deepStrictEqual((await call(...mine)).filter((v) => typeof v === "string"), mine);
  const answer = { o: [{ k: "result", v: "__pwClock back" }] };
  assert.deepStrictEqual((await call("(a) => globalThis['__playwright__binding__controller__'].deliverBindingResult(a)", answer)).at(-1), answer, "what an exposed function answers is the script's own");
});

test("names that only look like Playwright's are left alone: a site's own, and the marks its trace recorder needs back", async () => {
  const h = await quietPage();
  for (const source of ["window.__playwright_test = window.__pw_state", "\"__playwright\"", "el.setAttribute('__playwright_value_', v); el.setAttribute('__playwright_target__', id)"]) {
    assert.strictEqual((await h.command("S", "Runtime.evaluate", { expression: source })).forwarded.params.expression, source);
    assert.strictEqual((await h.command("S", "Runtime.callFunctionOn", evaluate(source))).forwarded.params.arguments[3].value, source);
  }
});

test("every name in this Playwright's page scripts is either hidden or known to stay as it is", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const lib = path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib");
  const found = new Set();
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) walk(path.join(dir, f.name));
      else if (f.name.endsWith(".js")) for (const m of fs.readFileSync(path.join(dir, f.name), "utf8").match(/__(?:pw|playwright)\w*/g) || []) found.add(m);
    }
  };
  for (const dir of ["server", "generated"]) walk(path.join(lib, dir));
  const stay = [
    /^__pw_/, // the recorder and page.pause(): a person's tools, never the relay's
    /^__playwright_(?:run|utility_world_+)$/, // Electron; the name of a world, not of anything in it
    // the trace recorder's marks in its snapshots: the trace viewer looks for these names
    /^__playwright_(?:snapshot_\w+|snapshotter_global_listeners_check__|bounding_rect__|checked_|current_src__|custom_elements__|dialog_open_|end_of_list_|popover_open_|scroll_left_|scroll_top_|selected_|shadow_root_|style_sheet_|target__|value_)$/,
  ];
  const visible = [...found].filter((n) => !stay.some((re) => re.test(n)));
  assert.deepStrictEqual(visible.sort(), [...OWN_NAMES].sort());
});

test("a binding call's payload names the binding: it comes back under its real name too", async () => {
  const h = await quietPage();
  const name = (await h.command("S", "Runtime.addBinding", { name: "__pwWebSocketBinding" })).forwarded.params.name;
  h.event("S", "Runtime.bindingCalled", { name, payload: JSON.stringify({ name, seq: 1 }), executionContextId: 3 });
  assert.deepStrictEqual(JSON.parse(h.events.at(-1).params.payload), { name: "__pwWebSocketBinding", seq: 1 });
});

test("the names are the same in a tab that isn't quiet: a function exposed before stealth_apply works after it", async () => {
  const h = setup();
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  await h.command("S", "Runtime.enable", {});
  const add = async () => (await h.command("S", "Runtime.addBinding", { name: "__playwright__binding__" })).forwarded.params.name;
  const before = await add();
  assert.ok(!/playwright/.test(before), before);
  await h.quiet.set("T", true);
  assert.deepStrictEqual([...new Set(h.renderer.sent.filter((m) => m.method === "Runtime.addBinding").map((m) => m.params.name))], [before], "put back under the same name");
  assert.strictEqual(await add(), before);
  assert.strictEqual((await h.command("S", "Runtime.removeBinding", { name: "__playwright__binding__" })).forwarded.params.name, before);
});

test("quiet: a hover isn't judged by the first point of the pointer's path", async () => {
  const setupCall = evaluate("([injected, node, { actionType, hitPoint, trial }]) => injected.setupHitTargetInterceptor(node, actionType, hitPoint, trial)",
    { a: [{ h: 0 }, { h: 1 }, { o: [{ k: "actionType", v: "hover" }, { k: "hitPoint", v: { o: [{ k: "x", v: 5 }, { k: "y", v: 6 }], id: 3 } }, { k: "trial", v: { v: "false" } }], id: 2 }], id: 1 });
  const h = await quietPage();
  const sent = async (p) => JSON.stringify((await h.command("S", "Runtime.callFunctionOn", p)).forwarded.params);
  assert.strictEqual(await sent(setupCall), JSON.stringify(setupCall).replace('"hover"', '"tap"'), "Playwright then listens to touches only");
  h.quiet.set("T", false);
  assert.strictEqual(await sent(setupCall), JSON.stringify(setupCall));
});

test("quiet: a new document gets the bindings again (Brave does that only with its Runtime domain on), before its contexts are announced", async () => {
  const h = await quietPage();
  await h.command("S", "Runtime.addBinding", { name: "report" });
  const call = h.renderer.call;
  const order = [];
  h.renderer.call = (method, params, s) => { if (method === "Runtime.addBinding") order.push([params, h.created().filter((c) => c.auxData.isDefault).length]); return call(method, params, s); };
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  await settle();
  assert.deepStrictEqual(order, [[{ name: "report" }, 1]], "once, while the client knows the old page's main context only");
});

test("two relays never use the same replacement names", async () => {
  const [a, b] = await Promise.all([quietPage(), quietPage()]);
  const name = async (h) => (await h.command("S", "Runtime.evaluate", { expression: "__pwClock" })).forwarded.params.expression;
  assert.notStrictEqual(await name(a), await name(b));
});

test("an object id this module can't read: it says so and opens Runtime for real, so the tools keep working", async () => {
  const h = setup({ renderer: { objectId: () => "{\"new\":\"format\"}" } });
  h.renderer.doc("T");
  h.quiet.attached("S", page("T"));
  h.quiet.attached("O", page("T2"));
  await h.command("O", "Runtime.enable");
  assert.strictEqual(h.quiet.problem, null);
  h.quiet.set("T", true);
  await h.command("S", "Runtime.enable", {});
  await settle();
  assert.match(h.quiet.problem, /object id/i);
  assert.strictEqual(h.logs.length, 1);
  assert.deepStrictEqual(h.renderer.sent.filter((m) => m.method === "Runtime.enable").map((m) => m.sessionId), ["S"]);
  assert.strictEqual(h.quiet.isQuiet("S"), false);
  h.quiet.set("T2", true);
  assert.strictEqual(h.quiet.isQuiet("O"), false, "and it stays off");
});

test("an answer of a shape this module doesn't expect gives up the same way: no unhandled rejection, and the client is answered", async () => {
  const h = setup();
  const call = h.renderer.call;
  h.renderer.call = async (method, ...rest) => (method === "Page.getFrameTree" ? { result: {} } : call(method, ...rest));
  h.quiet.attached("S", page("T"));
  h.quiet.set("T", true);
  assert.deepStrictEqual(await h.command("S", "Runtime.enable", {}), { forwarded: null, answer: {} });
  assert.match(h.quiet.problem, /frame/);
  assert.ok(h.renderer.methods().includes("Runtime.enable"));

  const g = await quietPage();
  g.renderer.call = async (method) => (method === "DOM.describeNode" ? { result: {} } : method === "Runtime.evaluate" ? { result: { result: { objectId: "1.2.3" } } } : { result: { executionContextId: 8 } });
  g.event("S", "Page.frameAttached", { frameId: "F", parentFrameId: "T" });
  await settle();
  assert.match(g.quiet.problem, /backendNodeId/);
});

test("a detached session: nothing more is sent or said for it", async () => {
  const h = await quietPage();
  h.events.length = 0;
  h.renderer.hold = true;
  h.event("S", "Page.frameNavigated", { frame: h.renderer.doc("T") });
  h.quiet.detached("S");
  const before = h.renderer.sent.length;
  h.renderer.release();
  await settle();
  assert.strictEqual(h.created().length, 0);
  assert.strictEqual(h.renderer.sent.length, before);
});

test("reset (Brave went away): sessions are forgotten, tabs' settings too; the default stays", async () => {
  const h = await quietPage({ defaultOn: false });
  h.quiet.reset();
  h.quiet.attached("S", page("T"));
  assert.strictEqual(h.quiet.isQuiet("S"), false);
});

test("a session this module was never told about is left alone", () => {
  const h = setup({ defaultOn: true });
  const msg = { id: 1, method: "Runtime.enable", sessionId: "browser" };
  assert.deepStrictEqual(h.quiet.command(msg), { msg });
  assert.strictEqual(h.quiet.event({ sessionId: "browser", method: "Runtime.executionContextCreated", params: { context: { id: 1 } } }), true);
  h.quiet.attached("Z", { type: "page" }); // no targetId: not something to track
  h.quiet.detached("nobody");
});
