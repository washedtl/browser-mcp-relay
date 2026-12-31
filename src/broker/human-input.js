// human-input.js — a quiet tab's clicks, typing and wheel, at a person's pace
// (stealth_apply; part of cdp-proxy.js).
//
// Playwright's input is real input to the page (isTrusted, every event of a
// click), but no hand makes it: the pointer jumps to the middle of the button
// in one event, the button is down for 0.4 ms, a filled field gets its whole
// text in one input event with no keys, and a wheel scroll of any length is
// one event (measured). For a quiet tab the client's Input.* commands wait in
// a queue per session, in order, and are sent like this:
//   mouse move      a curved path from where the pointer was, over 0.1-0.8 s
//   press, release  a moment after arriving; held for 50-120 ms
//   key             held for 35-90 ms, a gap before the next
//   filled text     typed key by key, up to MAX_TYPED characters; longer or
//                   multi-line text arrives in one go, as a paste does
//   wheel           notches of 100 px (several at once for a long way)
// A long run of keys or moves (keyboard.type, mouse.move with steps) goes on
// at the client's pace after RUN_MS: tools have time limits.
// Drags (moves with a button down), touch and IME input are only kept in
// order. The page sees the same end result: positions (to the nearest whole
// pixel), distances and text are the client's.

"use strict";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STEP_MS = 10; // between two points of a path (Windows timers make it ~16)
const NOTCH_PX = 100;
const MAX_NOTCHES = 40;
const MAX_TYPED = 80;
// Tools give a fill 5-10 s: all of a text's keys fit in about this.
const TYPING_BUDGET_MS = 2500;
const RUN_MS = 2500;
const PAUSE_MS = 300; // a run ends when nothing more of it comes for this long

/** Printable US keys: character → {code, keyCode, shift}. */
const KEYS = new Map();
const addKey = (code, keyCode, plain, shifted) => {
  KEYS.set(plain, { code, keyCode, shift: false });
  if (shifted) KEYS.set(shifted, { code, keyCode, shift: true });
};
for (const c of "abcdefghijklmnopqrstuvwxyz") addKey(`Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0), c, c.toUpperCase());
[...")!@#$%^&*("].forEach((shifted, n) => addKey(`Digit${n}`, 48 + n, String(n), shifted));
addKey("Space", 32, " ");
for (const [code, keyCode, plain, shifted] of [
  ["Backquote", 192, "`", "~"], ["Minus", 189, "-", "_"], ["Equal", 187, "=", "+"], ["BracketLeft", 219, "[", "{"],
  ["BracketRight", 221, "]", "}"], ["Backslash", 220, "\\", "|"], ["Semicolon", 186, ";", ":"], ["Quote", 222, "'", "\""],
  ["Comma", 188, ",", "<"], ["Period", 190, ".", ">"], ["Slash", 191, "/", "?"],
]) addKey(code, keyCode, plain, shifted);

const SHIFT = 8; // CDP's modifier bit

class HumanInput {
  /**
   * @param {object} opts
   * @param {(method: string, params: object, sessionId: string) => Promise<object|null>} opts.call — a command of our own on a client's session
   * @param {() => number} [opts.random] — test seam, like now and wait
   */
  constructor({ call, random = Math.random, now = Date.now, wait = sleep }) {
    this._call = call;
    this._random = random;
    this._now = now;
    this._wait = wait;
    this._sessions = new Map(); // sessionId → {tail, x, y, pressedAt, keyDownAt, keyUpAt}
  }

  /**
   * One Input.* command of a client, after every earlier one of its session.
   * @param {object} msg
   * @param {{forward: (msg: object) => void, answer: (result: object) => void}} to — send it on, or answer the client when it was carried out here
   */
  handle(msg, { forward, answer }) {
    let s = this._sessions.get(msg.sessionId);
    if (!s) this._sessions.set(msg.sessionId, (s = { id: msg.sessionId, tail: Promise.resolve(), x: null, y: null, pressedAt: 0, keyDownAt: 0, keyUpAt: 0, keys: { from: 0, last: -Infinity }, moves: { from: 0, last: -Infinity } }));
    s.tail = s.tail.then(async () => {
      const params = await this._prepare(s, msg).catch(() => msg.params);
      if (params === null) answer({});
      else forward({ ...msg, params });
    });
  }

  forget(sessionId) {
    this._sessions.delete(sessionId);
  }

  _between(min, max) {
    return min + this._random() * (max - min);
  }

  _own(s, method, params) {
    return this._call(method, params, s.id).catch(() => null); // the tab may be closing
  }

  /** Wait until ms after `since`. */
  _until(since, ms) {
    return this._wait(Math.max(0, since + ms - this._now()));
  }

  /** Is this one still at a person's pace? run: the session's keys or its moves. */
  _paced(run) {
    const now = this._now();
    if (now - run.last > PAUSE_MS) run.from = now;
    return now - run.from < RUN_MS;
  }

  /** What leads up to the client's command. Its params as they should be sent, or null when it has been carried out. */
  async _prepare(s, { method, params: p }) {
    if (method === "Input.insertText") return (await this._type(s, p.text)) ? null : p;
    if (method === "Input.dispatchKeyEvent") {
      const paced = this._paced(s.keys);
      if (p.type === "keyUp") {
        if (paced) await this._until(s.keyDownAt, this._between(35, 90));
        s.keyUpAt = this._now();
      } else if (p.type !== "char") {
        if (paced) await this._until(s.keyUpAt, this._between(15, 45));
        s.keyDownAt = this._now();
      }
      s.keys.last = this._now();
      return p;
    }
    if (method !== "Input.dispatchMouseEvent") return p;
    // half pixels go down, as an element's far edge isn't part of it
    const at = { ...p, x: -Math.round(-p.x), y: -Math.round(-p.y) };
    if (p.type === "mouseWheel") return this._wheel(s, at);
    if (p.type === "mouseMoved" && !p.buttons) {
      if (this._paced(s.moves)) await this._path(s, at);
      s.moves.last = this._now();
    }
    if (p.type === "mousePressed") {
      s.moves.last = -Infinity;
      await this._wait(this._between(25, 80));
      s.pressedAt = this._now();
    }
    if (p.type === "mouseReleased") await this._until(s.pressedAt, this._between(50, 120));
    s.x = at.x;
    s.y = at.y;
    return at;
  }

  /** The moves before the last one: a bent line, slow at both ends. */
  async _path(s, to) {
    const near = (v) => Math.max(0, v + this._between(-300, 300));
    const from = s.x === null ? { x: near(to.x), y: near(to.y) } : { x: s.x, y: s.y };
    const [dx, dy] = [to.x - from.x, to.y - from.y];
    const distance = Math.hypot(dx, dy);
    if (distance < 3) return;
    const duration = (100 + 90 * Math.log2(1 + distance / 25)) * this._between(0.85, 1.2);
    const bend = this._between(0.05, 0.18) * (this._random() < 0.5 ? -1 : 1);
    const start = this._now();
    for (let t = 0; t < 1; t = (this._now() - start) / duration) {
      const eased = t * t * t * (10 - 15 * t + 6 * t * t);
      const off = 4 * eased * (1 - eased) * bend; // sideways: none at the ends, most in the middle
      const x = Math.max(0, Math.round(from.x + dx * eased - dy * off));
      const y = Math.max(0, Math.round(from.y + dy * eased + dx * off));
      if (x !== s.x || y !== s.y) this._own(s, "Input.dispatchMouseEvent", { ...to, x, y });
      s.x = x;
      s.y = y;
      await this._wait(this._between(STEP_MS * 0.7, STEP_MS * 1.6));
    }
  }

  /** All notches but the last, which is the client's own command. */
  async _wheel(s, p) {
    const [dx, dy] = [p.deltaX || 0, p.deltaY || 0];
    const far = Math.max(Math.abs(dx), Math.abs(dy));
    const size = NOTCH_PX * Math.ceil(far / NOTCH_PX / MAX_NOTCHES);
    const before = Math.ceil(far / size) - 1; // notches sent here
    if (!(before > 0)) return p;
    const notch = { deltaX: Math.round((dx / far) * size), deltaY: Math.round((dy / far) * size) };
    for (let i = 0; i < before; i++) {
      this._own(s, "Input.dispatchMouseEvent", { ...p, ...notch });
      await this._wait(this._between(20, 65));
    }
    return { ...p, deltaX: dx - notch.deltaX * before, deltaY: dy - notch.deltaY * before };
  }

  /** Type a filled-in text. False when it is one to paste. */
  async _type(s, text) {
    if (!text || text.length > MAX_TYPED || /[\n\r\t]/.test(text)) return false;
    const pace = Math.min(1, TYPING_BUDGET_MS / (text.length * 110)); // 110 ms: hold and gap at their usual longest
    const done = [];
    const key = (type, name, { code, keyCode }, modifiers, extra) => done.push(this._own(s, "Input.dispatchKeyEvent", {
      type, key: name, code, windowsVirtualKeyCode: keyCode, modifiers, ...extra,
    }));
    const shiftKey = { code: "ShiftLeft", keyCode: 16 };
    let shifted = false;
    const shift = async (down) => {
      if (down === shifted) return;
      shifted = down;
      key(down ? "rawKeyDown" : "keyUp", "Shift", shiftKey, down ? SHIFT : 0, { location: 1 });
      await this._wait(this._between(10, 30) * pace);
    };
    for (const char of text) {
      const k = KEYS.get(char);
      await shift(Boolean(k && k.shift));
      if (k) {
        const modifiers = k.shift ? SHIFT : 0;
        key("keyDown", char, k, modifiers, { text: char, unmodifiedText: char });
        await this._wait(this._between(25, 60) * pace);
        key("keyUp", char, k, modifiers);
      } else {
        done.push(this._own(s, "Input.insertText", { text: char })); // no such key: as an IME puts it in
      }
      await this._wait(this._between(15, 50) * pace);
    }
    await shift(false);
    s.keyUpAt = this._now();
    await Promise.all(done); // the page has all of it when the client goes on
    return true;
  }
}

module.exports = { HumanInput, KEYS };
