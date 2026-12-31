// stealth.js — which session's tabs are stealthed: quiet (quiet-runtime.js)
// and driven at a person's pace (human-input.js, wheel-scroll.js).
//
// BROWSER_RELAY_STEALTH=true makes that the default for every tab. A session
// decides for its own tabs, open ones and later ones, with stealth_apply.
// SessionRegistry runs apply() before it hands a tab out, so a new tab is
// quiet before its first navigation.
//
// When quiet mode has given up (a Brave update it can't follow), a session
// with stealth on gets an error instead of a tab: going on would show the
// debugger to a site the session meant to hide it from.

"use strict";

class Stealth {
  /**
   * @param {object} opts
   * @param {{set: (targetId: string, on: boolean) => Promise<void>, problem: string|null}} opts.quiet — the proxy's QuietRuntime; problem: why it gave up
   * @param {(page: object) => Promise<string>} opts.targetIdOf
   * @param {boolean} [opts.defaultOn] — for sessions that never chose; `quiet` was made with the same
   */
  constructor({ quiet, targetIdOf, defaultOn = false }) {
    this._quiet = quiet;
    this._targetIdOf = targetIdOf;
    this._defaultOn = defaultOn;
    this._chosen = new Map(); // connId → true/false
    this._pages = new WeakMap(); // page → true/false, as last set
  }

  /** Does this tab have stealth on? */
  covers(page) {
    return !this._quiet.problem && (this._pages.get(page) ?? this._defaultOn);
  }

  /** Throws when the session has stealth on and it doesn't work. For a tool that opens a tab of its own. */
  check(connId) {
    this._mustWork(this._chosen.get(connId) ?? this._defaultOn);
  }

  /** The session's choice, for the tabs it has open and every later one. */
  async set(connId, on, pages) {
    this._mustWork(on);
    this._chosen.set(connId, on);
    await Promise.all(pages.map((page) => this.apply(connId, page)));
  }

  /** What a session chose at a broker before this one: it has no tab open yet. */
  remember(connId, on) {
    this._chosen.set(connId, on);
  }

  /** Bring one tab in line with its session's choice. Rejects when it can't: the tab must not be used without. */
  async apply(connId, page) {
    this.check(connId);
    if (!this._chosen.has(connId)) return;
    const targetId = await this._targetIdOf(page);
    const on = this._chosen.get(connId);
    if (on === undefined || this._pages.get(page) === on) return; // undefined: the session left meanwhile
    this._pages.set(page, on);
    await this._quiet.set(targetId, on);
    this._mustWork(on);
  }

  _mustWork(on) {
    if (!on || !this._quiet.problem) return;
    throw new Error(`Stealth doesn't work with this Brave: ${this._quiet.problem}. Pages can detect the debugger. ` +
      "Update browser-mcp-relay, or call stealth_apply with off: true to go on without stealth.");
  }

  /** The session left. */
  forget(connId) {
    this._chosen.delete(connId);
  }
}

module.exports = { Stealth };
