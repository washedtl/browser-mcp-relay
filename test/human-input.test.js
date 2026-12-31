// human-input.test.js — a quiet tab's mouse, keyboard and wheel, without a
// browser and on a clock of its own: what goes to Brave, in what order and
// how far apart. test/stealth.test.js has what a real page sees.

const test = require("node:test");
const assert = require("node:assert");

const { HumanInput } = require("../src/broker/human-input.js");

/** The module on a fake clock. sent: every message to Brave, own or the client's, with its time. */
function setup({ random = Math.random } = {}) {
  let clock = 0;
  const sent = [];
  const waits = []; // impossible ones: Node warns about a negative timeout
  const input = new HumanInput({
    random,
    now: () => clock,
    wait: async (ms) => { if (!(ms >= 0)) waits.push(ms); else clock += ms; },
    call: async (method, params, sessionId) => { sent.push({ at: clock, method, params, sessionId, own: true }); return { result: {} }; },
  });
  const answers = [];
  const handle = (method, params, sessionId = "S") => new Promise((resolve) => input.handle({ id: 1, method, params, sessionId }, {
    forward: (m) => { sent.push({ at: clock, method: m.method, params: m.params, sessionId: m.sessionId }); resolve("forwarded"); },
    answer: (result) => { answers.push(result); resolve("answered"); },
  }));
  const mouse = (type, x, y, extra = {}) => handle("Input.dispatchMouseEvent", { type, x, y, button: "none", buttons: 0, modifiers: 0, ...extra });
  return { input, sent, waits, answers, handle, mouse, clock: () => clock, pass: (ms) => { clock += ms; } };
}
const types = (sent) => sent.map((m) => m.params.type);

test("a far move becomes a path: many small steps that start where the pointer was and end exactly on the target", async () => {
  const h = setup();
  await h.mouse("mouseMoved", 100, 100);
  const from = h.sent.length;
  await h.mouse("mouseMoved", 700, 400);
  const path = h.sent.slice(from);
  assert.ok(path.length >= 10, `${path.length} moves`);
  assert.deepStrictEqual([path.at(-1).params.x, path.at(-1).params.y, path.at(-1).own], [700, 400, undefined], "the last one is the client's own");
  let prev = { x: 100, y: 100 };
  for (const { params: p } of path) {
    assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y), "whole pixels, as a mouse gives");
    assert.ok(Math.hypot(p.x - prev.x, p.y - prev.y) < 170, `a jump from ${prev.x},${prev.y} to ${p.x},${p.y}`);
    prev = p;
  }
  const ms = path.at(-1).at - path[0].at;
  assert.ok(ms >= 100 && ms <= 1000, `${ms} ms`);
  const off = path.map(({ params: p }) => Math.abs((p.x - 100) * 300 - (p.y - 100) * 600) / Math.hypot(600, 300));
  assert.ok(Math.max(...off) > 3, "not a straight line");
});

test("two paths between the same points differ", async () => {
  const run = async () => {
    const h = setup();
    await h.mouse("mouseMoved", 10, 10);
    await h.mouse("mouseMoved", 600, 500);
    return JSON.stringify(h.sent.map((m) => [m.params.x, m.params.y]));
  };
  assert.notStrictEqual(await run(), await run());
});

test("a move to where the pointer already is stays one event; a path never leaves the window's top or left", async () => {
  const h = setup();
  await h.mouse("mouseMoved", 3, 2);
  assert.ok(h.sent.every((m) => m.params.x >= 0 && m.params.y >= 0), JSON.stringify(h.sent.map((m) => m.params)));
  const n = h.sent.length;
  await h.mouse("mouseMoved", 3, 2);
  assert.strictEqual(h.sent.length, n + 1);
});

test("a move with a button down (a drag) is left as it is", async () => {
  const h = setup();
  await h.mouse("mouseMoved", 10, 10);
  await h.mouse("mousePressed", 10, 10, { button: "left", buttons: 1, clickCount: 1 });
  const n = h.sent.length;
  await h.mouse("mouseMoved", 500, 500, { button: "left", buttons: 1 });
  assert.strictEqual(h.sent.length, n + 1);
});

test("Playwright's click (move, press and release sent together): in order, held for a moment, at one whole-pixel point", async () => {
  const h = setup();
  const click = { button: "left", clickCount: 1 };
  await Promise.all([
    h.mouse("mouseMoved", 320.4, 200.6),
    h.mouse("mousePressed", 320.4, 200.6, { ...click, buttons: 1 }),
    h.mouse("mouseReleased", 320.4, 200.6, click),
  ]);
  const [move, press, release] = h.sent.slice(-3);
  assert.deepStrictEqual(types([move, press, release]), ["mouseMoved", "mousePressed", "mouseReleased"]);
  for (const m of [move, press, release]) assert.deepStrictEqual([m.params.x, m.params.y], [320, 201]);
  assert.ok(press.at - move.at >= 20, `${press.at - move.at} ms before the press`);
  assert.ok(release.at - press.at >= 40 && release.at - press.at <= 160, `held ${release.at - press.at} ms`);
  assert.strictEqual(press.params.clickCount, 1);
});

test("a key is held for a moment, and the next one doesn't follow at once", async () => {
  const h = setup();
  const key = (type, code) => h.handle("Input.dispatchKeyEvent", { type, code, key: code });
  await Promise.all([key("keyDown", "Enter"), key("keyUp", "Enter"), key("rawKeyDown", "Tab"), key("keyUp", "Tab")]);
  assert.deepStrictEqual(types(h.sent), ["keyDown", "keyUp", "rawKeyDown", "keyUp"]);
  const [d1, u1, d2, u2] = h.sent.map((m) => m.at);
  for (const held of [u1 - d1, u2 - d2]) assert.ok(held >= 30 && held <= 120, `held ${held} ms`);
  assert.ok(d2 - u1 >= 10, `${d2 - u1} ms between keys`);
});

test("a first key or a release with no press before it: no wait at all, never a negative one", async () => {
  const h = setup();
  await h.mouse("mouseWheel", 0, 0, { deltaX: 0, deltaY: 5000 }); // time passes
  await h.handle("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyA", key: "a" });
  await h.mouse("mouseReleased", 5, 5, { button: "left" });
  assert.deepStrictEqual(h.waits, []);
});

test("filled text is typed: one key at a time, Shift held for capitals and symbols, then the client is answered", async () => {
  const h = setup();
  assert.strictEqual(await h.handle("Input.insertText", { text: "Hi, B2!" }), "answered");
  assert.deepStrictEqual(h.answers, [{}]);
  const keys = h.sent.map((m) => [m.params.type, m.params.key, m.params.code, m.params.modifiers]);
  assert.deepStrictEqual(keys, [
    ["rawKeyDown", "Shift", "ShiftLeft", 8],
    ["keyDown", "H", "KeyH", 8], ["keyUp", "H", "KeyH", 8],
    ["keyUp", "Shift", "ShiftLeft", 0],
    ["keyDown", "i", "KeyI", 0], ["keyUp", "i", "KeyI", 0],
    ["keyDown", ",", "Comma", 0], ["keyUp", ",", "Comma", 0],
    ["keyDown", " ", "Space", 0], ["keyUp", " ", "Space", 0],
    ["rawKeyDown", "Shift", "ShiftLeft", 8],
    ["keyDown", "B", "KeyB", 8], ["keyUp", "B", "KeyB", 8],
    ["keyUp", "Shift", "ShiftLeft", 0],
    ["keyDown", "2", "Digit2", 0], ["keyUp", "2", "Digit2", 0],
    ["rawKeyDown", "Shift", "ShiftLeft", 8],
    ["keyDown", "!", "Digit1", 8], ["keyUp", "!", "Digit1", 8],
    ["keyUp", "Shift", "ShiftLeft", 0],
  ]);
  assert.deepStrictEqual(h.sent.filter((m) => m.params.type === "keyDown").map((m) => m.params.text).join(""), "Hi, B2!");
  assert.ok(h.sent.every((m) => m.sessionId === "S"));
});

test("every printable US key has the code and Windows key code Playwright uses for it", () => {
  const path = require("node:path");
  const { USKeyboardLayout } = require(path.join(path.dirname(require.resolve("playwright-core/package.json")), "lib", "server", "usKeyboardLayout.js"));
  const { KEYS } = require("../src/broker/human-input.js");
  let n = 0;
  for (const [code, def] of Object.entries(USKeyboardLayout)) {
    if (def.location === 3 || (def.key.length !== 1)) continue; // keypad, named keys
    for (const [key, shift] of [[def.key, false], [def.shiftKey, true]]) {
      if (!key) continue;
      n++;
      assert.deepStrictEqual(KEYS.get(key), { code, keyCode: def.keyCode, shift }, key);
    }
  }
  assert.strictEqual(KEYS.size, n);
  assert.strictEqual(KEYS.size, 95, "all printable ASCII");
});

test("a character no US key types is put in on its own; the keys around it are still typed", async () => {
  const h = setup();
  await h.handle("Input.insertText", { text: "é😀a" });
  assert.deepStrictEqual(h.sent.map((m) => m.params.text ?? m.params.type), ["é", "😀", "a", "keyUp"]);
});

test("long text and text with line breaks arrive in one go, like a paste; nothing is typed for empty text", async () => {
  for (const text of ["x".repeat(81), "one\ntwo", ""]) {
    const h = setup();
    assert.strictEqual(await h.handle("Input.insertText", { text }), "forwarded");
    assert.deepStrictEqual(h.sent.map((m) => m.params), [{ text }]);
  }
});

test("typing never takes long enough to run into a tool's time limit", async () => {
  const h = setup({ random: () => 0.999 });
  await h.handle("Input.insertText", { text: "Ab".repeat(40) });
  assert.ok(h.clock() < 4000, `${h.clock()} ms for 80 characters`);
});

test("a long wheel scroll is notches that add up to exactly what was asked, both ways", async () => {
  for (const [deltaX, deltaY] of [[0, 730], [0, -1000], [250, 0], [0, 25_050], [-300, 900]]) {
    const h = setup();
    await h.mouse("mouseMoved", 50, 50);
    const n = h.sent.length;
    await h.mouse("mouseWheel", 50, 50, { deltaX, deltaY });
    const wheel = h.sent.slice(n);
    const sum = (k) => wheel.reduce((a, m) => a + m.params[k], 0);
    assert.deepStrictEqual([sum("deltaX"), sum("deltaY")], [deltaX, deltaY]);
    assert.ok(wheel.length > 1 && wheel.length <= 41, `${wheel.length} events for ${deltaX},${deltaY}`);
    assert.strictEqual(wheel.at(-1).own, undefined, "the client's own is the last");
    assert.ok(wheel.slice(1).every((m, i) => m.at - wheel[i].at >= 10), "spread out in time");
  }
});

test("one wheel notch or less goes through as it is", async () => {
  const h = setup();
  await h.mouse("mouseWheel", 0, 0, { deltaX: 0, deltaY: 60 });
  assert.deepStrictEqual(h.sent.map((m) => m.params.deltaY), [60]);
});

test("other input (touch, drag, IME) keeps its place in the queue and its content", async () => {
  const h = setup();
  await Promise.all([h.mouse("mouseMoved", 400, 400), h.handle("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [] })]);
  assert.strictEqual(h.sent.at(-1).method, "Input.dispatchTouchEvent");
});

test("tabs don't wait for each other", async () => {
  const h = setup();
  let release;
  const slow = new HumanInput({ random: Math.random, now: () => 0, wait: () => new Promise((r) => { release = r; }), call: async () => ({ result: {} }) });
  const seen = [];
  const go = (sessionId, params) => slow.handle({ method: "Input.dispatchMouseEvent", params, sessionId }, { forward: (m) => seen.push(m.sessionId), answer() {} });
  go("A", { type: "mouseReleased", x: 0, y: 0 });
  go("A", { type: "mousePressed", x: 0, y: 0 });
  go("B", { type: "mouseWheel", x: 0, y: 0, deltaX: 0, deltaY: 1 });
  await new Promise((r) => setImmediate(r));
  assert.ok(seen.includes("B"), "B is not behind A's wait");
  if (release) release();
  assert.ok(h.input);
});

test("a tab that is gone: forget() drops its state, and a command that fails doesn't stop the next", async () => {
  const input = new HumanInput({ call: async () => { throw new Error("gone"); }, wait: async () => {}, now: Date.now });
  const seen = [];
  const h = (params) => input.handle({ method: "Input.dispatchMouseEvent", params, sessionId: "S" }, { forward: (m) => seen.push(m.params.type), answer() {} });
  h({ type: "mouseMoved", x: 500, y: 500, buttons: 0 });
  h({ type: "mousePressed", x: 500, y: 500 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(seen, ["mouseMoved", "mousePressed"]);
  input.forget("S");
  input.forget("never seen");
});

test("a command without params is Brave's to refuse: sent on as it came", async () => {
  const h = setup();
  assert.strictEqual(await h.handle("Input.dispatchMouseEvent", undefined), "forwarded");
  assert.strictEqual(await h.handle("Input.insertText", undefined), "forwarded");
  assert.deepStrictEqual(h.sent.map((m) => m.params), [undefined, undefined]);
});

test("a click lands inside an element of one pixel: half pixels go down, as its edge does", async () => {
  const h = setup();
  await h.mouse("mousePressed", 300.5, 20.5);
  await h.mouse("mouseReleased", 300.7, 0);
  assert.deepStrictEqual(h.sent.map((m) => [m.params.x, m.params.y]), [[300, 20], [301, 0]]);
});

/** keyboard.type(): the client sends each key after the answer to the one before. */
async function type(h, n) {
  const start = h.clock();
  for (let i = 0; i < n; i++) for (const type of ["keyDown", "keyUp"]) await h.handle("Input.dispatchKeyEvent", { type, code: "KeyA", key: "a" });
  return h.clock() - start;
}

test("a long run of keys has a person's pace for a few seconds, then the client's; after a pause it starts over", async () => {
  const h = setup();
  const short = await type(h, 10);
  assert.ok(short >= 450, `${short} ms for 10 keys`);
  assert.ok((await type(h, 1000)) < 3000);
  assert.strictEqual(await type(h, 10), 0);
  h.pass(1000);
  assert.ok((await type(h, 10)) >= 450);
});

test("the same for a long run of moves (mouse.move with steps); every click is a new one", async () => {
  const h = setup();
  for (let i = 0; i < 200; i++) await h.mouse("mouseMoved", 100 + 5 * i, 300);
  assert.ok(h.clock() < 4000, `${h.clock()} ms for 200 steps`);
  assert.deepStrictEqual(h.sent.at(-1).params.x, 1095);
  for (let i = 0; i < 20; i++) {
    const from = h.sent.length;
    const [x, next] = i % 2 ? [900, 100] : [100, 900];
    await h.mouse("mousePressed", x, 300);
    await h.mouse("mouseReleased", x, 300);
    await h.mouse("mouseMoved", next, 300);
    assert.ok(h.sent.length - from > 8, `click ${i}: ${h.sent.length - from} events`);
  }
});
