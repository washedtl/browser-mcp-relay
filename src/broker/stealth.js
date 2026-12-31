// stealth.js — which session's tabs are stealthed: quiet (quiet-runtime.js)
// and driven at a person's pace (human-input.js, wheel-scroll.js).
//
// BROWSER_RELAY_STEALTH=true makes that the default for every tab. A session
// decides for its own tabs, open ones and later ones, with stealth_apply.
// SessionRegistry runs apply() before it hands a tab out, so a new tab is
// quiet before its first navigation.

"use strict";

class Stealth {
  /**
   * @param {object} opts
   * @param {{set: (targetId: string, on: boolean) => Promise<void>, problem: string|null}} opts.quiet — the proxy's QuietRuntime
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

  /** Why quiet mode gave up on this Brave, or null. */
  get problem() {
    return this._quiet.problem;
  }

  /** Does this tab have stealth on? */
  covers(page) {
    return !this.problem && (this._pages.get(page) ?? this._defaultOn);
  }

  /** The session's choice, for the tabs it has open and every later one. */
  async set(connId, on, pages) {
    this._chosen.set(connId, on);
    await Promise.all(pages.map((page) => this.apply(connId, page)));
  }

  /** Bring one tab in line with its session's choice. Rejects when it can't: the tab must not be used without. */
  async apply(connId, page) {
    if (!this._chosen.has(connId)) return;
    const targetId = await this._targetIdOf(page);
    const on = this._chosen.get(connId);
    if (on === undefined || this._pages.get(page) === on) return; // undefined: the session left meanwhile
    this._pages.set(page, on);
    await this._quiet.set(targetId, on);
  }

  /** The session left. */
  forget(connId) {
    this._chosen.delete(connId);
  }
}

module.exports = { Stealth };
