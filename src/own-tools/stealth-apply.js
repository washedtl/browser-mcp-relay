// stealth_apply — switch the session's tabs to "stealth": no debugger for the
// page to notice, and clicks, typing and scrolling at a person's pace. The
// work is done in the broker's CDP proxy (src/broker/stealth.js); nothing is
// injected into the page and no value is faked, because a made-up value that
// contradicts the rest of the browser gives more away than the real one.
//
// navigator.webdriver needs no switch: every Brave the relay starts has it
// false (buildBraveArgs, cdp-bridge.js).

"use strict";

const LEGACY =
  "stealth_apply needs the shared broker (BROWSER_RELAY_MODE=broker, the default on Windows): in legacy mode upstream talks to Brave directly, " +
  "with nothing between them that could hide the debugger. navigator.webdriver is already false in both modes. Nothing was changed.";

module.exports = {
  name: "stealth_apply",
  description:
    "Make this session's tabs, open and later ones, look like a browser nobody automates: pages can't detect the attached debugger, and clicks, typing and " +
    "scrolling happen at a person's pace. Call it BEFORE opening a site that blocks bots. While on, o11y_get-console-messages stays empty; `off: true` ends it.",
  needsPage: false,
  inputSchema: {
    type: "object",
    properties: {
      off: { type: "boolean", default: false, description: "Turn stealth off again for this session." },
    },
  },
  async handler({ off = false }, { stealth, registry, connId }) {
    if (!stealth) return { content: [{ type: "text", text: LEGACY }], isError: true };
    const open = (await registry.listTabs(connId)).filter((t) => t.page && !t.page.isClosed());
    await stealth.set(connId, !off, open.map((t) => t.page));
    if (!off && stealth.problem) {
      return { content: [{ type: "text", text: `Stealth is NOT on: ${stealth.problem}. Pages can detect the debugger. Update browser-mcp-relay.` }], isError: true };
    }
    const result = { stealth: off ? "off" : "on", tabs: open.map((t) => t.tabKey) };
    const loaded = open.filter((t) => t.page.url() !== "about:blank").map((t) => t.tabKey);
    if (!off && loaded.length) result.note = `Reload what is open in ${loaded.join(", ")}: those pages loaded without stealth and may have noticed the debugger already.`;
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
};
