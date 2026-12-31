// _tabs.js — helpers for tabs_list / tabs_select / tabs_close. Tabs come
// from ctx.registry.listTabs(connId) ([{ tabKey, page }], the calling
// connection's tabs only), which never creates a tab or launches a browser.
// No registry (no browser running in legacy mode) means no tabs.

async function connectionTabs({ registry, connId }) {
  return registry ? registry.listTabs(connId) : [];
}

const unknownTabId = (tabKey) => `unknown tabId ${JSON.stringify(tabKey)}; ` + (hasOwnContext(tabKey)
  ? "the recording's tab was closed, or the relay's broker restarted: call fingerprint_log with action: \"start\" again"
  : "call tabs_new or tabs_list");

/** The tab args.tabId names → { tab } or { error } (prefixed with the tool name). */
async function pickTab(tool, args, ctx) {
  if (typeof args.tabId !== "string" || args.tabId === "") {
    return { error: `${tool}: tabId is required (from tabs_new / tabs_list)` };
  }
  const tab = (await connectionTabs(ctx)).find((t) => t.tabKey === args.tabId);
  return tab ? { tab } : { error: `${tool}: ${unknownTabId(args.tabId)}` };
}

// tabIds are unique per process (one broker, or one legacy relay), and start
// at a random number: after a broker restart a counter from 0 handed a
// subagent's old tabId to its sibling's new tab.
let lastTabNumber = require("node:crypto").randomInt(1000, 1_000_000);

// The tabs fingerprint_log opens. Their name is what gives them a browser
// context of their own, so they also have it when they reopen after a reset.
const RECORDED = "rec";
const newTabId = (kind = "t") => `${kind}${++lastTabNumber}`;
const hasOwnContext = (tabKey) => tabKey.startsWith(RECORDED);

// Legacy mode (registry.scope "context"): upstream runs in its own process,
// so its tools can't take tabId. tabs_new / tabs_select results say so; in
// broker mode this is undefined and JSON.stringify drops the field.
function legacyNote(registry) {
  return registry && registry.scope === "context"
    ? "legacy mode: only relay tools take tabId; upstream navigation_/content_/a11y_/interaction_ tools act on main."
    : undefined;
}

/** page.url() can throw on a crashed / closed page; a tab may have no page. */
function safeUrl(page) {
  try { return page.url(); } catch { return ""; }
}

module.exports = { connectionTabs, pickTab, unknownTabId, newTabId, hasOwnContext, RECORDED, legacyNote, safeUrl };
