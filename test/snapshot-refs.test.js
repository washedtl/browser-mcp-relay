// snapshot-refs.test.js — a snapshot ref acts on the element the snapshot
// showed, or is refused (src/broker/snapshot-refs.js).
//
// Real upstream tools against a throwaway Brave: which element a ref reaches
// is decided between upstream, Playwright and the page, so a fake page would
// prove nothing. SERIAL_FILES (scripts/run-tests.js) runs it on its own.

"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const up = require("../src/broker/upstream-inproc.js");
const { launchTempBrave, braveAvailable } = require("./fixtures/temp-brave.js");

const { REF_ARGS } = require("../src/broker/snapshot-refs.js");

const z = createRequire(require.resolve("browser-devtools-mcp/package.json"))("zod");

test.describe("snapshot refs", { skip: braveAvailable() ? false : "Brave not installed" }, () => {
  let brave;
  let upstream;
  let ctx;

  test.before(async () => {
    brave = await launchTempBrave({ label: "refs" });
    upstream = await up.loadUpstream({ cdpUrl: brave.cdpUrl });
    ctx = await upstream.createContext("refs:1");
  });
  test.after(async () => {
    if (ctx) await ctx.close();
    if (brave) await brave.close();
  });

  const call = (name, args = {}) => {
    const entry = upstream.tools.find((e) => e.name === name);
    return upstream.execute(ctx, entry.tool, z.object(entry.inputShape).parse(args));
  };
  const open = (html) => ctx.page.goto(`data:text/html,${encodeURIComponent(`<!doctype html><title>t</title><body>${html}`)}`);
  const snapshot = async (args) => (await call("a11y_take-aria-snapshot", args)).output;
  const click = (selector) => call("interaction_click", { selector, timeoutMs: 1500 });
  const clicked = () => ctx.page.evaluate(() => window.clicked ?? null);
  const change = (fn, arg) => ctx.page.evaluate(fn, arg);
  /** The refs of every `role "name"` line, in the order the snapshot shows them. */
  const refsOf = (tree, line) => tree.split("\n").filter((l) => l.includes(line)).map((l) => /\[ref=(e\d+)\]/.exec(l)[1]);

  const button = (name, id) => `<button onclick="window.clicked='${id}'">${name}</button>`;
  const row = (id) => `<li id="${id}">Row ${id} ${button("Delete", id)}</li>`;
  const ROWS = `<ul>${["A", "B", "C"].map(row).join("")}</ul>`;

  test("a ref still clicks its own element after an earlier look-alike is removed", async () => {
    await open(ROWS);
    const [, b] = refsOf(await snapshot(), 'button "Delete"');
    await change(() => document.getElementById("A").remove());
    await click(b);
    assert.strictEqual(await clicked(), "B");
  });

  test("a ref still clicks its own element after a look-alike is added before it", async () => {
    await open(ROWS);
    const [a] = refsOf(await snapshot(), 'button "Delete"');
    await change((html) => document.querySelector("ul").insertAdjacentHTML("afterbegin", html), row("NEW"));
    for (const given of [`@${a}`, `ref=${a}`]) {
      await click(given);
      assert.strictEqual(await clicked(), "A");
      await change(() => { window.clicked = null; });
    }
  });

  test("a ref whose element is gone is refused, and nothing is clicked", async () => {
    await open(ROWS);
    const [a] = refsOf(await snapshot(), 'button "Delete"');
    await change(() => document.getElementById("A").remove());
    await assert.rejects(click(a), new RegExp(`Ref ${a} \\(button "Delete"\\)[^]*a11y_take-aria-snapshot`));
    assert.strictEqual(await clicked(), null);
  });

  test("a ref to the only element of its name is refused once another takes its place", async () => {
    await open(`<div id="box">${button("OK", "first dialog")}</div>`);
    const [ok] = refsOf(await snapshot(), 'button "OK"');
    await change((html) => { document.getElementById("box").innerHTML = html; }, button("OK", "second dialog"));
    await assert.rejects(click(ok), /Ref e1 \(button "OK"\)/);
    assert.strictEqual(await clicked(), null);
  });

  test("a ref whose element was renamed is refused", async () => {
    await open(`${button("Follow", "x")}`);
    const [follow] = refsOf(await snapshot(), 'button "Follow"');
    await change(() => { document.querySelector("button").textContent = "Unfollow"; });
    await assert.rejects(click(follow), /Ref e1 \(button "Follow"\)/);
    assert.strictEqual(await clicked(), null);
  });

  test("a ref whose element has another role now is refused, whatever its name", async () => {
    await open(button("Menu", "x"));
    const [menu] = refsOf(await snapshot(), 'button "Menu"');
    await change(() => { document.querySelector("button").setAttribute("role", "checkbox"); });
    await assert.rejects(click(menu), /Ref e1 \(button "Menu"\) has another role or name now/);
    assert.strictEqual(await clicked(), null);
  });

  test("a ref from before a navigation is refused, even when the new page has the same element", async () => {
    await open(button("Pay", "old page"));
    const [pay] = refsOf(await snapshot(), 'button "Pay"');
    await open(button("Pay", "new page"));
    await assert.rejects(click(pay), /Ref e1 \(button "Pay"\)[^]*navigat/);
    assert.strictEqual(await clicked(), null);
  });

  test("a ref from a snapshot of one section acts inside that section", async () => {
    await open(`<div id="top">${button("Save", "top 1")}${button("Save", "top 2")}</div><div id="low">${button("Save", "low 1")}${button("Save", "low 2")}</div>`);
    const refs = refsOf(await snapshot({ selector: "#low" }), 'button "Save"');
    assert.strictEqual(refs.length, 2);
    await click(refs[1]);
    assert.strictEqual(await clicked(), "low 2");
  });

  test("a ref to an element with no name is not taken for the first of its role", async () => {
    await open(`<input aria-label="Email"><input id="bare">`);
    const [, bare] = refsOf(await snapshot(), "textbox");
    await call("interaction_fill", { selector: bare, value: "hello" });
    assert.deepStrictEqual(await change(() => [...document.querySelectorAll("input")].map((i) => i.value)), ["", "hello"]);
  });

  test("a ref from a snapshot cut by maxDepth is not taken for a deeper look-alike", async () => {
    await open(`<ul><li>${button("Go", "deep")}</li></ul>${button("Go", "shallow")}`);
    for (const args of [{ maxDepth: 0 }, { maxDepth: 1, compact: true }, { maxDepth: 0, interactiveOnly: true }]) {
      const refs = refsOf(await snapshot(args), 'button "Go"');
      await click(refs.at(-1));
      assert.strictEqual(await clicked(), "shallow", JSON.stringify(args));
    }
  });

  test("a ref that is not in the latest snapshot is refused at once", async () => {
    await open(ROWS);
    await snapshot();
    const started = Date.now();
    await assert.rejects(click("e99"), /Ref e99 [^]*a11y_take-aria-snapshot/);
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  });

  test("an element that could not be clicked when the snapshot was taken can be once it is ready, and its replacement cannot", async () => {
    const off = (id) => `<button style="pointer-events:none" onclick="window.clicked='${id}'">Pay</button>`;
    await open(`<div>${button("Pay", "first")}${off("second")}</div>`);
    const [first, second] = refsOf(await snapshot(), 'button "Pay"');
    await change(() => { document.querySelectorAll("button")[1].style.pointerEvents = ""; });
    await click(second);
    assert.strictEqual(await clicked(), "second");
    await change((html) => { window.clicked = null; document.querySelector("div").innerHTML = html; }, button("Pay", "another"));
    for (const ref of [first, second]) await assert.rejects(click(ref), /Ref e\d \(button "Pay"\) is no longer on the page/);
    assert.strictEqual(await clicked(), null);
  });

  test("a ref is good again once its element has its name back", async () => {
    await open(`${button("Copy", "copy")}${button("Other", "other")}`);
    const tree = await snapshot();
    const rename = (name) => change((n) => { document.querySelector("button").textContent = n; }, name);
    await rename("Copied!");
    await click(refsOf(tree, 'button "Other"')[0]);
    await rename("Copy");
    await click(refsOf(tree, 'button "Copy"')[0]);
    assert.strictEqual(await clicked(), "copy");
  });

  test("the only field without a name is not taken for another one after it is gone", async () => {
    // as a dialog that hides the page behind it does
    await open(`<main aria-hidden="true"><input aria-label="Search"></main><div role="dialog" aria-label="D"><input></div>`);
    const [field] = refsOf(await snapshot(), "textbox");
    await change(() => { document.querySelector("[role=dialog]").remove(); document.querySelector("main").removeAttribute("aria-hidden"); });
    await assert.rejects(call("interaction_fill", { selector: field, value: "secret", timeoutMs: 1500 }), /Ref e1 \(textbox\)/);
    assert.strictEqual(await change(() => document.querySelector("input").value), "");
  });

  test("a click still waiting when the page navigates does not land on the new page", async () => {
    await open(`<button disabled>Pay</button>${button("Other", "old page")}`);
    const [pay] = refsOf(await snapshot(), 'button "Pay"');
    const waiting = assert.rejects(click(pay), /Timeout/);
    await new Promise((r) => setTimeout(r, 300));
    await call("navigation_go-to", { url: `data:text/html,${encodeURIComponent(button("Delete everything", "new page"))}` });
    await waiting;
    assert.strictEqual(await clicked(), null);
  });

  test("after the page was closed and opened again, an old ref says to take a new snapshot", async () => {
    const own = await upstream.createContext("refs:2");
    try {
      const tool = (name) => upstream.tools.find((e) => e.name === name).tool;
      await own.page.setContent(button("Buy", "x"));
      await upstream.execute(own, tool("a11y_take-aria-snapshot"), {});
      await own.page.close();
      await assert.rejects(upstream.execute(own, tool("interaction_click"), { selector: "e1", timeoutMs: 1500 }), /Ref e1 \(button "Buy"\)[^]*a11y_take-aria-snapshot/);
    } finally {
      await own.close();
    }
  });

  test("a ref used in a script after the page was closed says that it was", async () => {
    const own = await upstream.createContext("refs:6");
    try {
      const tool = (name) => upstream.tools.find((e) => e.name === name).tool;
      await own.page.setContent(button("Buy", "x"));
      await upstream.execute(own, tool("a11y_take-aria-snapshot"), {});
      const code = 'await page.close(); await callTool("interaction_click", { selector: "e1" });';
      const error = await upstream.execute(own, tool("execute"), { code }).then((r) => JSON.stringify(r), (e) => e.message);
      assert.match(error, /has been closed/);
    } finally {
      await own.close();
    }
  });

  test("a frame that never loads does not slow a snapshot or a click", async () => {
    const server = http.createServer((req, res) => {
      if (req.url !== "/") return; // never answered
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><body>${button("Go", "1")}${button("Go", "2")}<iframe src="/frame"></iframe>`);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      await ctx.page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "domcontentloaded" });
      const started = Date.now();
      const [, second] = refsOf(await snapshot(), 'button "Go"');
      await click(second);
      const took = Date.now() - started;
      assert.strictEqual(await clicked(), "2");
      assert.ok(took < 3000, `took ${took} ms`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a page that stops answering right after a snapshot does not hold up the other tools", async () => {
    const own = await upstream.createContext("refs:3");
    try {
      const tool = (name) => upstream.tools.find((e) => e.name === name).tool;
      await own.page.setContent(button("Go", "x"));
      // busy from the moment upstream has read the page: its last look is at the computed styles
      await own.page.evaluate(() => {
        const read = window.getComputedStyle;
        window.getComputedStyle = (...args) => {
          window.getComputedStyle = read;
          setTimeout(() => { for (const end = Date.now() + 6000; Date.now() < end;); });
          return read(...args);
        };
      });
      const taken = upstream.execute(own, tool("a11y_take-aria-snapshot"), { cursorInteractive: true }); // ends once the page answers again
      await new Promise((r) => setTimeout(r, 500));
      const started = Date.now();
      await upstream.execute(own, tool("o11y_get-console-messages"), {});
      assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
      await taken;
      await upstream.execute(own, tool("interaction_click"), { selector: "e1", timeoutMs: 8000 }); // the refs work once it answers
      assert.strictEqual(await own.page.evaluate(() => window.clicked), "x");
    } finally {
      await own.close();
    }
  });

  test("an element that cannot be clicked for a moment is waited for", async () => {
    // a closing menu or dialog leaves pointer-events:none on <body> while it animates
    await open(ROWS);
    const [, b] = refsOf(await snapshot(), 'button "Delete"');
    await change(() => {
      document.body.style.pointerEvents = "none";
      setTimeout(() => { document.body.style.pointerEvents = ""; }, 400);
    });
    await click(b);
    assert.strictEqual(await clicked(), "B");
  });

  test("cursorInteractive refs: each acts on its own element, and is refused once that is gone", async () => {
    const card = (id, text = "Delete") => `<p id="${id}">Row ${id} <span class="card" style="cursor:pointer;display:inline-block;width:60px;height:20px" onclick="window.clicked='${id}'">${text}</span></p>`;
    for (const text of ["Delete", ""]) {
      await open(`<span class="card">not clickable</span>${["A", "B", "C"].map((id) => card(id, text)).join("")}`);
      const refs = refsOf(await snapshot({ cursorInteractive: true }), "- clickable");
      assert.strictEqual(refs.length, 3);
      for (const [i, id] of ["A", "B", "C"].entries()) {
        await click(refs[i]);
        assert.strictEqual(await clicked(), id, `text ${JSON.stringify(text)}`);
      }
      await change(() => { window.clicked = null; document.getElementById("A").remove(); document.getElementById("B").remove(); });
      for (const ref of refs.slice(0, 2)) await assert.rejects(click(ref), /Ref e\d+ \(clickable[^]*is no longer on the page/);
      assert.strictEqual(await clicked(), null);
      const [inC] = refsOf(await snapshot({ cursorInteractive: true, selector: "#C" }), "- clickable");
      await click(inC);
      assert.strictEqual(await clicked(), "C");
    }
  });

  test("callTool inside execute follows the same rule", async () => {
    await open(ROWS);
    const [a, b] = refsOf(await snapshot(), 'button "Delete"');
    const run = async (code) => call("execute", { code });
    const ok = await run(`await page.evaluate(() => document.getElementById("A").remove()); await callTool("interaction_click", { selector: "${b}" });`);
    assert.ok(!ok.error, ok.error);
    assert.strictEqual(await clicked(), "B");
    const refused = await run(`await callTool("interaction_click", { selector: "${a}" });`);
    assert.match(refused.error, new RegExp(`Ref ${a} \\(button "Delete"\\)`));
    // a snapshot taken by the script is the latest one from then on
    const inner = await run(`const s = await callTool("a11y_take-aria-snapshot", { selector: "#C" }); await callTool("interaction_click", { selector: "e1" }); return s.output;`);
    assert.ok(!inner.error, inner.error);
    assert.deepStrictEqual(refsOf(inner.result, 'button "Delete"'), ["e1"], inner.result);
    assert.strictEqual(await clicked(), "C");
  });

  test("cursorInteractive refs on pages with look-alikes upstream doesn't list", async () => {
    const icon = (id, style = "", text = "") => `<p id="${id}"><span class="i" style="cursor:pointer;display:inline-block;width:20px;height:20px;${style}" onclick="window.clicked='${id}'">${text}</span></p>`;
    const pages = {
      "a wrapper with the same text": [`<div id="A" onclick="window.clicked='A'"><div>Open report</div></div>`, ["A"]],
      "a hidden one": [icon("A") + icon("B") + icon("C", "visibility:hidden"), ["A", "B"]],
      "one that isn't clickable": [icon("A", "", "Delete") + icon("B", "", "Delete") + `<p><span class="i">Delete</span></p>`, ["A", "B"]],
      "a button with the same test id": [`<button data-testid="del">Delete</button><div id="A" data-testid="del" style="cursor:pointer" onclick="window.clicked='A'">Delete</div>`, ["A"]],
    };
    for (const [what, [html, ids]] of Object.entries(pages)) {
      await open(html);
      const refs = refsOf(await snapshot({ cursorInteractive: true }), "- clickable");
      assert.strictEqual(refs.length, ids.length, what);
      for (const [i, id] of ids.entries()) {
        await click(refs[i]);
        assert.strictEqual(await clicked(), id, what);
      }
    }
  });

  test("two snapshots at once: the refs are the later one's, each on its own element", async () => {
    // the first has more to do, so it ends last
    for (let i = 0; i < 4; i++) {
      await open(`<div id="top">${button("Save", "top")}</div><div id="low">${button("Save", "low")}</div>`);
      let last;
      const take = async (args) => { await snapshot(args); last = args.selector.slice(1); };
      await Promise.all([take({ selector: "#top", cursorInteractive: true }), take({ selector: "#low" })]);
      await click("e1");
      assert.strictEqual(await clicked(), last);
    }
  });

  test("a ref from a snapshot inside an iframe is refused, not looked up in the main page", async () => {
    for (const first of [() => {}, snapshot]) {
      await open(`${button("Pay", "main page")}<iframe srcdoc="<button>Pay</button>"></iframe>`);
      await first();
      const [pay] = refsOf(await snapshot({ selector: "iframe >> internal:control=enter-frame >> body" }), 'button "Pay"');
      await assert.rejects(click(pay), /Ref e1 \(button "Pay"\) could not be tied/);
      assert.strictEqual(await clicked(), null);
    }
  });

  test("an element that is hidden for a moment is waited for", async () => {
    const ways = [["aria-hidden", (m) => m.setAttribute("aria-hidden", "true")], ["display", (m) => { m.style.display = "none"; }], ["visibility", (m) => { m.style.visibility = "hidden"; }]];
    for (const [what, hide] of ways) {
      await open(`<main>${button("Save", what)}${button("Other", "other")}</main>`);
      const [save] = refsOf(await snapshot(), 'button "Save"');
      await change(`(${hide})(document.querySelector("main")); setTimeout(() => { document.querySelector("main").removeAttribute("aria-hidden"); document.querySelector("main").style = ""; }, 400);`);
      await click(save);
      assert.strictEqual(await clicked(), what);
    }
    // the button stays and its label goes away: a spinner; or what is hidden is around a shadow root
    await open(`<button onclick="window.clicked='label'"><span>Save</span></button><div></div>`);
    await change(() => {
      const root = document.querySelector("div").attachShadow({ mode: "open" });
      root.innerHTML = "<button>Inner</button>";
      root.querySelector("button").onclick = () => { window.clicked = "inner"; };
    });
    const tree = await snapshot();
    const briefly = (hide) => change(`(${hide})(true); setTimeout(() => (${hide})(false), 400);`);
    await briefly((on) => { document.querySelector("span").style.display = on ? "none" : ""; });
    await click(refsOf(tree, 'button "Save"')[0]);
    assert.strictEqual(await clicked(), "label");
    await briefly((on) => { document.querySelector("div").ariaHidden = on ? "true" : null; });
    await click(refsOf(tree, 'button "Inner"')[0]);
    assert.strictEqual(await clicked(), "inner");
  });

  test("a snapshot during which the page goes to another one is of the new page, with refs that work", async () => {
    await open(button("Old", "old"));
    await snapshot();
    const world = await (await ctx.page._connection.toImpl(ctx.page).mainFrame()._utilityContext()).injectedScript();
    await world.evaluate((injected) => { injected.ariaSnapshot = () => new Promise(() => {}); }); // the page goes away before this ends
    const taking = snapshot();
    await new Promise((r) => setTimeout(r, 200));
    await open(button("New", "new"));
    await click(refsOf(await taking, 'button "New"')[0]);
    assert.strictEqual(await clicked(), "new");
  });

  test("a snapshot that could not be read twice is Playwright's own, and its refs are refused", async () => {
    await open(button("Go", "x"));
    await snapshot();
    const world = await (await ctx.page._connection.toImpl(ctx.page).mainFrame()._utilityContext()).injectedScript();
    await world.evaluate((injected) => {
      const { ariaSnapshot } = injected;
      let calls = 0;
      injected.ariaSnapshot = (...args) => {
        if (++calls <= 2) throw new Error("not now");
        return ariaSnapshot.apply(injected, args);
      };
    });
    const [go] = refsOf(await snapshot(), 'button "Go"');
    await assert.rejects(click(go), /could not be tied/);
    assert.strictEqual(await clicked(), null);
  });

  test("a snapshot has the page's own time limit, and none when that is 0", async () => {
    const own = await upstream.createContext("refs:5");
    try {
      const take = () => upstream.execute(own, upstream.tools.find((e) => e.name === "a11y_take-aria-snapshot").tool, {});
      own.page.setDefaultTimeout(0);
      await own.page.setContent(button("Go", "x"));
      assert.match((await take()).output, /button "Go" \[ref=e1\]/);
      own.page.setDefaultTimeout(1000);
      const world = await (await own.page._connection.toImpl(own.page).mainFrame()._utilityContext()).injectedScript();
      await world.evaluate((injected) => { injected.ariaSnapshot = () => new Promise(() => {}); });
      const started = Date.now();
      await assert.rejects(take(), /does not answer/);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    } finally {
      await own.close();
    }
  });

  test("refs that upstream numbered differently from the page's elements are refused, not shifted", async () => {
    await open(ROWS);
    const { setRefMap } = ctx;
    ctx.setRefMap = function (refs) {
      const [first] = Object.keys(refs).filter((r) => refs[r].name === "Delete");
      delete refs[first];
      return setRefMap.call(this, refs);
    };
    let second;
    try {
      [, second] = refsOf(await snapshot(), 'button "Delete"');
    } finally {
      ctx.setRefMap = setRefMap;
    }
    await assert.rejects(click(second), /could not be tied/);
    assert.strictEqual(await clicked(), null);
  });

  test("refs are refused when Playwright's text and tree differ", async () => {
    await open(ROWS);
    const world = await (await ctx.page._connection.toImpl(ctx.page).mainFrame()._utilityContext()).injectedScript();
    await world.evaluate((injected) => {
      const { ariaSnapshot } = injected;
      injected.ariaSnapshot = (...args) => ariaSnapshot.apply(injected, args).replace(/^.*\n/, "");
    });
    const refs = refsOf(await snapshot(), 'button "Delete"');
    await assert.rejects(click(refs[1]), /could not be tied/);
    assert.strictEqual(await clicked(), null);
  });

  test("cursorInteractive: rows that move while the snapshot is taken don't get each other's refs", async () => {
    const icon = (id) => `<p id="${id}"><span class="i" style="cursor:pointer;display:inline-block;width:20px;height:20px" onclick="window.clicked='${id}'"></span></p>`;
    await open(["A", "B", "C"].map(icon).join(""));
    await change(() => { // row A goes away in the middle of upstream's scan
      const read = window.getComputedStyle;
      window.getComputedStyle = (el, ...rest) => {
        if (el.closest("#C")) document.getElementById("A")?.remove();
        return read(el, ...rest);
      };
    });
    const refs = refsOf(await snapshot({ cursorInteractive: true }), "- clickable");
    assert.strictEqual(refs.length, 3);
    for (const [i, ref] of refs.entries()) {
      await click(ref).catch((e) => assert.match(e.message, /could not be tied|no longer on the page/));
      assert.ok([null, "ABC"[i]].includes(await clicked()), `ref ${i} clicked ${await clicked()}`);
      await change(() => { window.clicked = null; });
    }
    // row A goes away just before the scan and another takes its place just after: the page looks the same before and after
    await open(["A", "B", "C"].map(icon).join(""));
    await change((html) => {
      const read = window.getComputedStyle;
      const find = document.body.querySelectorAll;
      document.body.querySelectorAll = function (...args) {
        document.getElementById("A")?.remove();
        return find.apply(this, args);
      };
      window.getComputedStyle = (el, ...rest) => {
        if (el.matches("#C .i") && !document.getElementById("N")) document.body.insertAdjacentHTML("afterbegin", html);
        return read(el, ...rest);
      };
    }, icon("N"));
    const [b, c] = refsOf(await snapshot({ cursorInteractive: true }), "- clickable");
    for (const [ref, id] of [[b, "B"], [c, "C"]]) {
      await click(ref).catch((e) => assert.match(e.message, /could not be tied/));
      assert.ok([null, id].includes(await clicked()), `${id}'s ref clicked ${await clicked()}`);
      await change(() => { window.clicked = null; });
    }
  });

  test("a page keeps the elements of the last two snapshots only, and none of one that failed or was inside an iframe", async () => {
    const cdp = await ctx.page.context().newCDPSession(ctx.page);
    try {
      await open(Array.from({ length: 2000 }, (_, i) => `<button>${i}</button>`).join(""));
      await snapshot({ cursorInteractive: true });
      await assert.rejects(snapshot({ selector: "text=1999", cursorInteractive: true })); // upstream's scan takes CSS only
      await change(() => { document.body.innerHTML = `<button>x</button><iframe srcdoc="<p>${"<b>x</b>".repeat(2000)}</p>"></iframe>`; });
      await new Promise((r) => setTimeout(r, 200));
      await snapshot({ selector: "iframe >> internal:control=enter-frame >> body" });
      await change(() => { document.querySelector("iframe").contentDocument.body.innerHTML = ""; });
      await snapshot({ cursorInteractive: true });
      await snapshot({ selector: "iframe >> internal:control=enter-frame >> body" });
      await snapshot({ cursorInteractive: true });
      for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
      const { nodes } = await cdp.send("Memory.getDOMCounters");
      assert.ok(nodes < 1000, `${nodes} nodes`);
    } finally {
      await cdp.detach();
    }
  });

  test("a page doesn't keep the elements of a snapshot that ran out of time", async () => {
    const own = await upstream.createContext("refs:7");
    const cdp = await own.page.context().newCDPSession(own.page);
    try {
      const take = () => upstream.execute(own, upstream.tools.find((e) => e.name === "a11y_take-aria-snapshot").tool, {});
      await own.page.setContent("<button>x</button>".repeat(2000));
      const world = await (await own.page._connection.toImpl(own.page).mainFrame()._utilityContext()).injectedScript();
      await world.evaluate((injected) => {
        const { ariaSnapshot } = injected;
        injected.ariaSnapshot = (...args) => {
          injected.ariaSnapshot = ariaSnapshot;
          for (const end = Date.now() + 1200; Date.now() < end;);
          return ariaSnapshot.apply(injected, args);
        };
      });
      own.page.setDefaultTimeout(600);
      await assert.rejects(take(), /does not answer/);
      own.page.setDefaultTimeout(30_000);
      await own.page.evaluate(() => { document.body.innerHTML = "<button>x</button>"; });
      for (let i = 0; i < 2; i++) await take();
      for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
      const { nodes } = await cdp.send("Memory.getDOMCounters");
      assert.ok(nodes < 1000, `${nodes} nodes`);
    } finally {
      await own.close();
    }
  });

  test("elements inside an iframe are not counted: upstream's snapshot doesn't list them", async () => {
    await open(`<iframe srcdoc="<button>Delete</button><button>Delete</button>"></iframe>${ROWS}`);
    const refs = refsOf(await snapshot(), 'button "Delete"');
    assert.strictEqual(refs.length, 3);
    await change(() => document.getElementById("A").remove());
    await click(refs[2]);
    assert.strictEqual(await clicked(), "C");
  });

  test("drag takes two refs", async () => {
    await open(`${["left", "right"].map((id) => `<button id="${id}" style="position:absolute;top:50px;left:${id === "left" ? 10 : 300}px" onmousedown="window.from=this.id" onmouseup="window.to=this.id">Box</button>`).join("")}`);
    const [left, right] = refsOf(await snapshot(), 'button "Box"');
    await call("interaction_drag", { sourceSelector: right, targetSelector: left });
    assert.deepStrictEqual(await change(() => [window.from, window.to]), ["right", "left"]);
  });

  test("an annotated screenshot labels the element each ref acts on", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    try {
      await open(`<style>button{display:block;height:40px}</style>${["A", "B", "C"].map((id) => `<button id="${id}">Delete</button>`).join("")}`);
      const [a, b, c] = refsOf(await snapshot(), 'button "Delete"');
      await change(() => document.getElementById("A").remove());
      const { annotations } = await call("content_take-screenshot", { outputPath: dir, annotate: true });
      const tops = await change(() => ["B", "C"].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().y)));
      assert.deepStrictEqual(annotations.map((n) => [n.ref, n.role, n.name, n.box.y]), [[b, "button", "Delete", tops[0]], [c, "button", "Delete", tops[1]]], `${a} is gone, so it gets no label`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every other annotated screenshot labels the right elements too", async () => {
    // the picture's labels, as upstream hands them to the page
    const drawn = [];
    const { evaluate } = ctx.page;
    ctx.page.evaluate = function (fn, arg) {
      if (arg?.data) drawn.push(arg.data.map((l) => [l.number, l.y]));
      return evaluate.call(this, fn, arg);
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    const html = `<!doctype html><style>input{display:block;height:30px;margin:10px}</style><body><input aria-label="Email"><input>`;
    const url = `data:text/html,${encodeURIComponent(html)}`;
    try {
      const shot = { outputPath: dir };
      await call("navigation_go-to", { url, includeScreenshot: true, screenshotOptions: shot });
      const tops = await change(() => [...document.querySelectorAll("input")].map((i) => Math.round(i.getBoundingClientRect().y)));
      const right = [[1, tops[0]], [2, tops[1]]];
      assert.deepStrictEqual(drawn.pop(), right, "a navigation's own screenshot");
      await call("navigation_go-to", { url, includeSnapshot: false, includeScreenshot: true, screenshotOptions: shot });
      assert.deepStrictEqual(drawn.pop(), right, "a navigation without a snapshot: not the labels of the page before");
      const { annotations } = await call("content_take-screenshot", { ...shot, annotate: true, annotateContent: true });
      assert.deepStrictEqual(drawn.pop(), right, "annotateContent");
      assert.deepStrictEqual(annotations.map((a) => a.role), ["textbox", "textbox"]);
    } finally {
      delete ctx.page.evaluate;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("elements that go away while an annotated screenshot is taken don't hold it up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    try {
      await open(`<div>${Array.from({ length: 8 }, (_, i) => `<button>B${i}</button>`).join("")}</div><p id="z"><button>Z</button></p>`);
      const shot = async () => {
        const started = Date.now();
        const { annotations } = await call("content_take-screenshot", { outputPath: dir, annotate: true });
        return { labels: annotations?.length, ms: Date.now() - started };
      };
      await snapshot();
      await change(() => { const list = document.querySelector("div"); const html = list.innerHTML; setTimeout(() => { list.innerHTML = html; }, 25); });
      const rerendered = await shot();
      await snapshot();
      const [beside] = await Promise.all([shot(), snapshot({ selector: "#z" })]);
      assert.ok(rerendered.ms < 3000 && beside.ms < 3000, `${rerendered.ms} and ${beside.ms} ms`);
      assert.strictEqual(beside.labels, 9, "a snapshot taken meanwhile costs no labels");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a page that reloads while an annotated screenshot is taken doesn't hold it up for every label", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    const listening = () => ctx.page.mainFrame()._eventEmitter.listenerCount("navigated");
    const server = http.createServer((req, res) => {
      if (req.url === "/nothing") { res.statusCode = 204; return res.end(); }
      res.setHeader("content-type", "text/html");
      const busy = req.url === "/busy" ? "<script>for (const end = Date.now() + 2500; Date.now() < end;);</script>" : "";
      res.end(`<!doctype html><body>${busy}${Array.from({ length: 12 }, (_, i) => `<button>B${i}</button>`).join("")}`);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const shotDuring = async (navigate) => {
        await ctx.page.goto(`http://127.0.0.1:${server.address().port}/`);
        await snapshot();
        await change(navigate);
        const started = Date.now();
        const { annotations = [] } = await call("content_take-screenshot", { outputPath: dir, annotate: true });
        return { labels: annotations.length, ms: Date.now() - started };
      };
      const reloaded = await shotDuring(() => { setTimeout(() => location.reload(), 15); });
      assert.ok(reloaded.labels < 12 && reloaded.ms < 5000, `${reloaded.labels} labels in ${reloaded.ms} ms`); // 2 s for the label being read, and for the one that stays
      const busy = await shotDuring(() => { setTimeout(() => { location.href = "/busy"; }, 15); });
      assert.ok(busy.labels < 12 && busy.ms < 8000, `${busy.labels} labels in ${busy.ms} ms, on a page that doesn't answer at first`);
      const before = listening();
      const same = await shotDuring(() => { setTimeout(() => { location.hash = "here"; }, 15); });
      assert.strictEqual(same.labels, 12, "a #hash is not another page");
      const nothing = await shotDuring(() => { setTimeout(() => { location.href = "/nothing"; }, 5); });
      assert.strictEqual(nothing.labels, 12, "the page stays when the other one has no content");
      assert.strictEqual(listening(), before, "no listener stays on the page");
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a page that changes before an annotated screenshot reads its labels does not give old refs a new meaning", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><body>${req.url === "/new" ? `${button("Delete account", "deleted")}<p id="cart">Cart</p>` : button("Save draft", "saved")}`);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      await ctx.page.goto(`http://127.0.0.1:${server.address().port}/old`);
      const [save] = refsOf(await snapshot(), 'button "Save draft"');
      await change(() => { setTimeout(() => { location.href = "/new"; }, 300); });
      await call("content_take-screenshot", { outputPath: dir, annotate: true, selector: "#cart" }); // waits for it, before it reads the labels
      await assert.rejects(click(save), /Ref e1 \(button "Save draft"\) is from before the page navigated/);
      assert.strictEqual(await clicked(), null);
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an annotated screenshot does not give old refs a new meaning", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmr-refs-"));
    try {
      await open(button("Pay", "old page"));
      const [pay] = refsOf(await snapshot(), 'button "Pay"');
      await open(button("Delete everything", "new page"));
      await assert.rejects(call("content_take-screenshot", { outputPath: dir, annotate: true }), /a11y_take-aria-snapshot/);
      await assert.rejects(click(pay), /Ref e1 \(button "Pay"\)/);
      assert.strictEqual(await clicked(), null);
      for (const fresh of [{ annotateContent: true }, { annotateCursorInteractive: true }]) { // these take a new snapshot
        await open(button("Next", "next"));
        const { annotations } = await call("content_take-screenshot", { outputPath: dir, annotate: true, ...fresh });
        assert.deepStrictEqual(annotations.map((a) => a.name), ["Next"]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a script gets upstream's own map of the refs", async () => {
    await open(button("Go", "x"));
    const { result } = await call("execute", { code: 'return (await callTool("a11y_take-aria-snapshot", {})).refs;' });
    assert.strictEqual(result.e1.role, "button");
    assert.match(result.e1.selector, /^getByRole\(/);
  });

  test("a script's page.evaluate still refuses a second argument", async () => {
    const answer = await call("execute", { code: "return await page.evaluate((a, b) => [a, b], 1, 2);" }).then((r) => JSON.stringify(r), (e) => e.message);
    assert.match(answer, /Too many arguments/);
  });

  test("Playwright's own refs still work in a script", async () => {
    await open(button("Pay", "paid"));
    await snapshot();
    const r = await call("execute", { code: `const [, ref] = /button "Pay" \\[ref=(\\w+)\\]/.exec(await page.locator("body").ariaSnapshot({ mode: "ai" })); await page.locator("aria-ref=" + ref).click({ timeout: 1500 });` });
    assert.ok(!r.error, r.error);
    assert.strictEqual(await clicked(), "paid");
  });

  test("a click on a page that doesn't answer ends", async () => {
    const own = await upstream.createContext("refs:4");
    try {
      const tool = (name) => upstream.tools.find((e) => e.name === name).tool;
      await own.page.setContent(button("Go", "x"));
      await upstream.execute(own, tool("a11y_take-aria-snapshot"), {});
      await own.page.evaluate(() => { setTimeout(() => { for (const end = Date.now() + 8000; Date.now() < end;); }); });
      const started = Date.now();
      await assert.rejects(upstream.execute(own, tool("interaction_click"), { selector: "e1", timeoutMs: 500 }), /Timeout/);
      assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    } finally {
      await own.close();
    }
  });

  test("an error names the ref that was given", async () => {
    await open(`<p>${"<b>x</b>".repeat(5)}</p>${button("A", "a")}<div style="position:fixed;inset:0"></div>`);
    const [a] = refsOf(await snapshot(), 'button "A"');
    await assert.rejects(click(a), new RegExp(`Timeout[^]*aria-ref=${a}@`));
  });

  test("names that upstream reads only in part, or gives no ref, do not shift the others", async () => {
    // it reads \\ for a name that starts with a quote, no name for /a/ and a very long one, and gives "x: y" no ref
    const names = ['"One"', '"Two: 2"', '"Three"', "/a/", "/api/{id}/", "x".repeat(901), "Four: 4", "Four"];
    await open(names.map((n, i) => button(n.replaceAll('"', "&quot;"), i)).join(""));
    const refs = refsOf(await snapshot(), "- button");
    const hits = [];
    for (const ref of refs) {
      await click(ref);
      hits.push(names[Number(await clicked())]);
    }
    assert.deepStrictEqual(hits, ['"One"', '"Three"', "/a/", "x".repeat(901), "Four"]);
  });

  test("a snapshot with an empty selector is one of the whole page", async () => {
    await open(ROWS);
    await click(refsOf(await snapshot({ selector: "" }), 'button "Delete"')[1]);
    assert.strictEqual(await clicked(), "B");
  });

  test("a page that writes ref-like text cannot redirect a ref", async () => {
    await open(`<button onclick="window.clicked='real'">Buy &quot; [ref=e1] [ref=e2] [ref=e3]</button>${button("Other", "other")}${button("Third", "third")}`);
    const tree = await snapshot();
    const [third] = tree.split("\n").filter((l) => l.includes('button "Third"')).map((l) => /\[ref=(e\d+)\]/.exec(l)[1]);
    await click(third);
    assert.strictEqual(await clicked(), "third");
    await change(() => { window.clicked = null; });
    await click("e1");
    assert.strictEqual(await clicked(), "real");
  });

  test("REF_ARGS names every upstream tool that takes a ref, and only those", () => {
    // upstream's handler is under the relay's own wrappers (Object.create)
    const handlers = (tool) => (tool && tool.handle ? tool.handle.toString() + handlers(Object.getPrototypeOf(tool)) : "");
    const taking = upstream.tools
      .filter((e) => Object.keys(e.inputShape).some((k) => /selector$/i.test(k)))
      .filter((e) => /resolveSelectorOrRef|captureScreenshot/.test(handlers(e.tool)))
      .map((e) => [e.tool.name(), Object.keys(e.inputShape).filter((k) => /selector$/i.test(k))]);
    assert.ok(taking.length > 5, "the scan of upstream's handlers found nothing");
    assert.deepStrictEqual(Object.fromEntries(taking.sort()), Object.fromEntries(Object.entries(REF_ARGS).sort()));
  });
});
