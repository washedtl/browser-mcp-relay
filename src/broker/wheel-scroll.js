// wheel-scroll.js — interaction_scroll in a stealthed tab: the page is
// scrolled with the mouse wheel first, so it gets wheel events like from a
// person, not a scroll position that jumps with nothing behind it.
//
// Upstream's tool still runs afterwards, for its result and for the last
// pixels. Only the page itself: with a `selector` (an element that scrolls)
// upstream's jump stays.

"use strict";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SPOTS = 12;
const SETTLE_POLL_MS = 60;
const SETTLE_POLLS = 40;

/**
 * Runs in the page: its scroll metrics, where the call leads (upstream's own
 * rules), and the first of `spots` (fractions of the window) where the wheel
 * scrolls the page and not something inside it.
 */
function look({ mode, dx, dy, x, y, spots }) {
  const el = document.scrollingElement || document.documentElement;
  const before = { x: el.scrollLeft, y: el.scrollTop, scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight, clientWidth: el.clientWidth, clientHeight: el.clientHeight };
  const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
  const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
  const wanted = {
    by: [before.x + dx, before.y + dy],
    to: [x ?? before.x, y ?? before.y],
    top: [before.x, 0],
    bottom: [before.x, maxY],
    left: [0, before.y],
    right: [maxX, before.y],
  }[mode];
  const to = { x: Math.max(0, Math.min(maxX, wanted[0])), y: Math.max(0, Math.min(maxY, wanted[1])) };
  const takesTheWheel = (n) => {
    if (/^(?:IFRAME|FRAME|OBJECT|EMBED|CANVAS)$/.test(n.tagName)) return true;
    const { overflowX, overflowY } = getComputedStyle(n);
    return (/auto|scroll/.test(overflowY) && n.scrollHeight > n.clientHeight) || (/auto|scroll/.test(overflowX) && n.scrollWidth > n.clientWidth);
  };
  const spot = spots.map(([fx, fy]) => ({ x: Math.round(innerWidth * fx), y: Math.round(innerHeight * fy) })).find((p) => {
    for (let n = document.elementFromPoint(p.x, p.y); n && n !== document.body && n !== el; n = n.parentElement) if (takesTheWheel(n)) return false;
    return true;
  });
  return { before, to, spot };
}

/** Turn the wheel to where the call leads. {before, to}, or null when there is nothing to turn or nowhere to do it. */
async function wheelScroll(page, { mode = "by", dx = 0, dy = 0, x, y }) {
  const spots = Array.from({ length: SPOTS }, () => [0.15 + 0.7 * Math.random(), 0.15 + 0.7 * Math.random()]);
  const { before, to, spot } = await page.evaluate(look, { mode, dx, dy, x, y, spots });
  const [byX, byY] = [to.x - before.x, to.y - before.y];
  if (!spot || (!byX && !byY)) return null;
  await page.mouse.move(spot.x, spot.y);
  await page.mouse.wheel(byX, byY);
  // smooth scrolling goes on for a moment, and the last notch may reach the page a frame late
  let last = null;
  for (let i = 0, still = 0; i < SETTLE_POLLS && still < 3; i++) {
    await sleep(SETTLE_POLL_MS);
    const now = await page.evaluate(() => `${scrollX},${scrollY}`);
    still = now === last ? still + 1 : 0;
    last = now;
  }
  return { before, to };
}

/**
 * Upstream's interaction_scroll, by wheel where `covers` says so.
 * @param {object} tool
 * @param {(page: object) => boolean} covers
 */
function withWheelScroll(tool, covers) {
  async function handle(ctx, args) {
    const turned = !args.selector && covers(ctx.page) ? await wheelScroll(ctx.page, args) : null;
    if (!turned) return tool.handle(ctx, args);
    const mode = args.mode || "by";
    // a second "by" would scroll again; an edge may have moved (a page that loads more), so those keep their mode
    const result = await tool.handle(ctx, mode === "by" ? { ...args, mode: "to", ...turned.to } : args);
    return { ...result, mode, before: turned.before };
  }
  return Object.create(tool, { handle: { value: handle } });
}

module.exports = { withWheelScroll };
