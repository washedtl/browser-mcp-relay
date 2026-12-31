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

const GAVE_UP = /Brave changed.*off: true/s;

test("once quiet mode has given up, a session with stealth on gets an error instead of a tab, until it turns stealth off", async () => {
  const { stealth, quiet } = setup();
  const [t1, t2] = [page("t1"), page("t2")];
  await stealth.set("c1", true, [t1]);
  quiet.problem = "Brave changed";
  assert.strictEqual(stealth.covers(t1), false);
  await assert.rejects(stealth.apply("c1", t1), GAVE_UP, "a tab it already has");
  await assert.rejects(stealth.apply("c1", t2), GAVE_UP, "and a new one");
  await stealth.apply("c2", page("t3")); // never asked for stealth
  await stealth.set("c1", false, [t1]);
  await stealth.apply("c1", t1);
});

test("where the broker's setting has it on, that goes for a session that never chose too", async () => {
  const { stealth, quiet } = setup({ defaultOn: true });
  quiet.problem = "Brave changed";
  await assert.rejects(stealth.apply("c1", page("t1")), GAVE_UP);
  await stealth.set("c1", false, []);
  await stealth.apply("c1", page("t1"));
});

test("check(): the same error for a call that has no tab yet, before it opens one", async () => {
  const { stealth, quiet } = setup();
  await stealth.set("c1", true, []);
  stealth.check("c1");
  quiet.problem = "Brave changed";
  assert.throws(() => stealth.check("c1"), GAVE_UP);
  stealth.check("c2");
});

test("stealth can't be turned on after quiet mode gave up: an error, and the session goes on as it was", async () => {
  const { calls, stealth, quiet } = setup();
  quiet.problem = "Brave changed";
  await assert.rejects(stealth.set("c1", true, [page("t1")]), GAVE_UP);
  await stealth.apply("c1", page("t1"));
  assert.deepStrictEqual(calls, []);
});

test("quiet mode gives up while a tab is being switched on: an error, not \"on\"", async () => {
  const { stealth, quiet } = setup();
  quiet.set = async () => { quiet.problem = "Brave changed"; };
  await assert.rejects(stealth.set("c1", true, [page("t1")]), GAVE_UP);
});

test("forget() drops a session's choice", async () => {
  const { calls, stealth } = setup();
  await stealth.set("c1", true, []);
  stealth.forget("c1");
  await stealth.apply("c1", page("t1"));
  assert.deepStrictEqual(calls, []);
});
