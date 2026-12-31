// stealth-apply.test.js — the switch itself: whose tabs it hands to the
// broker's Stealth, and what it says. The effect on a real Brave is
// stealth-broker.test.js's and stealth.test.js's job.

const test = require("node:test");
const assert = require("node:assert");
const tool = require("../../src/own-tools/stealth-apply.js");

function setup({ tabs = [], problem = null } = {}) {
  const calls = [];
  const stealth = { problem, async set(connId, on, pages) { calls.push([connId, on, pages]); } };
  const registry = { listTabs: () => tabs };
  return { calls, run: (args = {}) => tool.handler(args, { stealth, registry, connId: "c1" }) };
}
const page = (url, closed = false) => ({ url: () => url, isClosed: () => closed });
const body = (r) => JSON.parse(r.content[0].text);

test("turns stealth on for the session's open tabs, skipping one that is opening or closed", async () => {
  const [main, sub] = [page("about:blank"), page("about:blank")];
  const { calls, run } = setup({ tabs: [{ tabKey: "main", page: main }, { tabKey: "t1", page: sub }, { tabKey: "t2", page: null }, { tabKey: "t3", page: page("x", true) }] });
  assert.deepStrictEqual(body(await run()), { stealth: "on", tabs: ["main", "t1"] });
  assert.deepStrictEqual(calls, [["c1", true, [main, sub]]]);
});

test("with no tab open it opens none: later tabs are covered", async () => {
  const { calls, run } = setup();
  assert.deepStrictEqual(body(await run()), { stealth: "on", tabs: [] });
  assert.deepStrictEqual(calls, [["c1", true, []]]);
});

test("pages that loaded before it was on are named: they need a reload", async () => {
  const { run } = setup({ tabs: [{ tabKey: "main", page: page("https://shop.example/") }, { tabKey: "t1", page: page("about:blank") }] });
  assert.match(body(await run()).note, /^Reload what is open in main:/);
  assert.strictEqual(body(await run({ off: true })).note, undefined);
});

test("off: true turns it off; an explicit null or false is on", async () => {
  const { calls, run } = setup();
  assert.strictEqual(body(await run({ off: true })).stealth, "off");
  assert.strictEqual(body(await run({ off: null })).stealth, "on");
  assert.strictEqual(body(await run({ off: false })).stealth, "on");
  assert.deepStrictEqual(calls.map((c) => c[1]), [false, true, true]);
});

test("quiet mode gave up on this Brave: an error with the reason, never \"on\"", async () => {
  const { run } = setup({ problem: "Brave's object ids look different now" });
  const r = await run();
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, /NOT on: Brave's object ids look different now/);
  assert.strictEqual((await run({ off: true })).isError, undefined);
});

test("legacy mode (no stealth in ctx): an error that says what to do, and that nothing changed", async () => {
  const r = await tool.handler({}, { stealth: null, registry: { listTabs: () => assert.fail("no tab is touched") }, connId: "legacy" });
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, /BROWSER_RELAY_MODE=broker/);
  assert.match(r.content[0].text, /Nothing was changed/);
});
