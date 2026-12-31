// stealth-sessions.test.js — src/broker/stealth.js: which session's tabs are
// quiet. The proxy's quiet mode is a fake here (quiet-runtime.test.js and
// stealth.test.js cover it).

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { Stealth } = require("../src/broker/stealth.js");

function setup({ defaultOn = false } = {}) {
  const calls = [];
  const quiet = { problem: null, async set(targetId, on) { calls.push([targetId, on]); } };
  const stealth = new Stealth({ quiet, defaultOn, targetIdOf: async (page) => page.targetId });
  return { calls, quiet, stealth };
}
const page = (targetId) => ({ targetId });

test("a session that never chose follows the broker's setting, and its tabs are left alone", async () => {
  for (const defaultOn of [false, true]) {
    const { calls, stealth } = setup({ defaultOn });
    const t1 = page("t1");
    await stealth.apply("c1", t1);
    assert.strictEqual(stealth.covers(t1), defaultOn);
    assert.deepStrictEqual(calls, []);
  }
});

test("set() covers the session's open tabs, apply() its later ones, and no other session's", async () => {
  const { calls, stealth } = setup();
  const [t1, t2, t3, t4] = ["t1", "t2", "t3", "t4"].map(page);
  await stealth.set("c1", true, [t1, t2]);
  await stealth.apply("c1", t3);
  await stealth.apply("c2", t4);
  assert.deepStrictEqual(calls, [["t1", true], ["t2", true], ["t3", true]]);
  assert.deepStrictEqual([t1, t2, t3, t4].map((p) => stealth.covers(p)), [true, true, true, false]);
});

test("a tab already in the session's state is not set again; one that isn't is", async () => {
  const { calls, stealth } = setup();
  const t1 = page("t1");
  await stealth.set("c1", true, [t1]);
  await stealth.apply("c1", t1);
  await stealth.set("c1", false, [t1]);
  assert.deepStrictEqual(calls, [["t1", true], ["t1", false]]);
});

test("a session can turn it off where the broker's setting has it on", async () => {
  const { calls, stealth } = setup({ defaultOn: true });
  const [t1, t2] = [page("t1"), page("t2")];
  await stealth.set("c1", false, [t1]);
  assert.deepStrictEqual(calls, [["t1", false]]);
  assert.deepStrictEqual([stealth.covers(t1), stealth.covers(t2)], [false, true]);
});

test("a tab that can't be switched is an error, not a tab used without stealth", async () => {
  const { stealth } = setup();
  await stealth.set("c1", true, []);
  const gone = { get targetId() { throw new Error("no such target"); } };
  await assert.rejects(stealth.apply("c1", gone), /no such target/);
  await assert.rejects(stealth.apply("c1", gone), /no such target/, "and again on the next call");
});

test("once quiet mode has given up, no tab is covered, and problem says why", async () => {
  const { stealth, quiet } = setup({ defaultOn: true });
  quiet.problem = "Brave changed";
  assert.strictEqual(stealth.covers(page("t1")), false);
  assert.strictEqual(stealth.problem, "Brave changed");
});

test("forget() drops a session's choice", async () => {
  const { calls, stealth } = setup();
  await stealth.set("c1", true, []);
  stealth.forget("c1");
  await stealth.apply("c1", page("t1"));
  assert.deepStrictEqual(calls, []);
});
