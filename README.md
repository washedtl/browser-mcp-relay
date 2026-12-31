<div align="center">

<img src="docs/hero.png" alt="browser-mcp-relay Inspector showing the Tools catalog with lighthouse_audit selected" width="100%" />

# browser-mcp-relay

**Give your AI a real browser.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](#)
[![Tests](https://img.shields.io/badge/tests-1871%20passing-brightgreen.svg)](#)
[![Tools](https://img.shields.io/badge/tools-77%20%2851%20forwarded%20%2B%2026%20own%29-blue.svg)](docs/REFERENCE.md#tool-catalog)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-informational.svg)](docs/REFERENCE.md#platform-support)

</div>

---

## What this is

`browser-mcp-relay` is an [MCP](https://modelcontextprotocol.io/) server that gives your AI agent (Claude Code, Cursor or any other MCP client) a real Brave browser on your own computer. The agent opens pages, clicks, types, reads what is there, watches the network traffic and measures performance. It works on pages a plain web fetch can't reach: the ones that need JavaScript, a login or a few clicks first.

Your AI gets **77 commands** ("tools") for this. The relay runs on your machine: there is no account and no cloud browser, and the telemetry of the package it builds on is switched off.

**Contents:** [Features](#features) · [What your AI can do with it](#what-your-ai-can-do-with-it) · [Example use cases](#example-use-cases) · [Quick start](#quick-start) · [Before you hand it your logins](#before-you-hand-it-your-logins) · [Inspector](#the-inspector) · [How it works](#how-it-works-in-30-seconds) · [Cookie bridge](#cookie-bridge-optional) · [Limitations](#limitations)

## Features

- **One browser for all your agents.** Every session shares one Brave, each in its own window, and parallel subagents get a tab each. A session costs about 23 MB plus its tabs, instead of a browser of its own. *(broker mode)*
- **Logins stay.** The relay's Brave has a profile of its own, apart from the Brave you use every day, and keeps it, so you sign in once. For a login or a 2FA code your AI can bring the window to the front and let you do it, and the optional [cookie bridge](#cookie-bridge-optional) copies the logins of your everyday Chrome (Windows).
- **It clicks what it saw.** The agent works from a snapshot of the page in which each element has a reference (`e12`). When that element is gone, the click is refused instead of landing on its neighbour. *(broker mode)*
- **It sees behind the page.** `network_log` shows what one click sent and which function sent it, `script_search` finds the code, `site_report` tells what the site runs on, and `fingerprint_log` records which scripts inspect your browser, and what they look at.
- **Sites see an ordinary Brave.** No page is told that the browser is automated. For sites that look closer, your AI can turn on stealth: pages can't notice the debugger, and clicks, typing and scrolling take a person's time. [What it covers and what it doesn't](docs/REFERENCE.md#stealth-model). *(stealth: broker mode)*
- **Results that fit your AI's context.** A result over 30,000 characters is cut and the full text saved to a file *(broker mode)*, and 22 specialist tools stay hidden until they are needed.
- **It looks after itself.** A crashed Brave is started again by the next call. In broker mode idle tabs and windows close on their own.
- **You can watch.** The [Inspector](#the-inspector) is a local web page that shows your AI's calls as they happen. You turn it on with one setting.

Broker mode is the default on Windows. On macOS and Linux each session gets a browser of its own (legacy mode), and four things don't work there yet: saving a download, answering a `confirm()`, a screenshot of one element, and a tab for each subagent. See [Platform support](#platform-support).

## What your AI can do with it

| | Examples | Tools |
|---|---|---|
| 📸 **See a page** | Accessibility tree, text, HTML, screenshots of a page or one element, PDF, video | `a11y_*`, `content_*` |
| 🖱️ **Use a page** | Click, type, select, hover, drag, scroll, press keys, go back | `interaction_*`, `navigation_*` |
| 📝 **Forms, dialogs, files** | Fill 20 fields in one call, answer a `confirm()`, upload and download files | `form_fill`, `dialog_handle`, `file_upload`, `download_capture` |
| 📑 **Work in several tabs** | One tab for each parallel subagent; show you the window for a manual login | `tabs_*`, `browser_show` |
| 🌐 **Follow the traffic** | Requests, response bodies, WebSocket and EventSource messages, the code that sent a request | `network_log`, `capture_xhr`, `o11y_get-http-requests` |
| 🧭 **Find out how a site works** | Bot protection, hosting, framework, services, API routes; any string in the loaded JavaScript | `site_report`, `script_search` |
| 🕵️ **See how a site checks your browser** | Which script reads your screen, plugins, canvas, graphics card or fonts; all of a page's scripts as files, also the ones made on the fly | `fingerprint_log`, `scripts_save` |
| 🔬 **Measure and debug** | Lighthouse scores, Web Vitals, console errors, heap snapshots | `lighthouse_audit`, `o11y_*`, `memory_take-heap-snapshot` |
| 📱 **Test other conditions** | Phone viewport and user agent, slow network, blocked or mocked API answers | `emulate_device`, `interaction_resize-viewport`, `stub_*` |
| 🔍 **Extract data** | CSS selectors in, JSON out, also from pages behind your login | `extract_structured` |
| 🥷 **Look like a person** | Hide the debugger, move, type and scroll at a person's pace | `stealth_apply` |
| 🍪 **Manage sessions** | Export and import cookies, read and write `localStorage` | `cookies_*`, `storage_*` |
| ⚡ **Do many steps at once** | One script that calls other tools and returns only what matters | `execute` |

The full 77-tool catalog, with arguments and limits, is in [`docs/REFERENCE.md`](docs/REFERENCE.md#tool-catalog).

**22 specialist tools are hidden by default** to keep your AI's context lean: `debug` (JS debugger probes), `react` (component ↔ DOM lookup), `scenario` (saved multi-step scripts) and `trace` (OpenTelemetry trace ids). When a task would clearly benefit from one, your AI asks you first (clients with MCP elicitation also show you an approve/decline prompt), then turns it on with the `toolsets` tool. To keep a group on, set `BROWSER_RELAY_TOOLSETS=debug,react` (or `all`) in the relay's env or `local-config.json`. Details: [`docs/REFERENCE.md#toolsets`](docs/REFERENCE.md#toolsets).

## Example use cases

You don't call the tools yourself. Ask in plain words, and your AI picks them.

**Build and test your own site**

- *"Open localhost:3000, sign up with a test account and tell me what breaks."* It fills in the form, clicks through, and reads the console and the failed requests.
- *"Check the pricing page at 1920, 1440, 1024 and 390 pixels."* One screenshot for each width, and it looks at them.
- *"I just deployed. Run Lighthouse on the home page and tell me which scores are low."* It gets a score from 0 to 100 for performance, accessibility, best practices and SEO.
- *"What does the checkout show when the payment API answers 500?"* It mocks that answer in the browser; your server is not touched.
- *"This page gets slower the longer it is open. Is something leaking?"* It takes heap snapshots before and after.

**Find out how a site works**

- *"Which request does this button send, and where in the code is it built?"*
- *"What is this site built with, and which API gives it the search results?"*
- *"The export only has 50 rows. Is there an API behind this table that I can use instead?"*
- *"Which script on this page fingerprints my browser, and what does it look at?"* It records the page while it loads, and can save the scripts for a closer look.

**Do a job that lives in a browser**

- *"Go through my open orders in the supplier's portal and make me a table with the tracking numbers."* You log in once, in the window it shows you.
- *"Download this month's invoices from these three suppliers' sites."*
- *"Compare the specs of these five products and tell me where they differ."* Parallel subagents take a tab each.

**What it looks like:** *"What is nextjs.org built with?"* Your AI opens the page and calls `site_report`, which answers (shortened):

```jsonc
{
  "page": "https://nextjs.org/",
  "botProtection": [],
  "hosting": [
    { "name": "Vercel", "certainty": "sure",
      "evidence": ["response header of nextjs.org: x-vercel-id"] }
  ],
  "builtWith": [
    { "name": "Next.js", "certainty": "sure",
      "evidence": ["…", "in the page: window.__next_f"] }, …
  ],
  "apis": [
    { "route": "GET nextjs.org/api/get-session", "calls": 1, "status": [200] }, …
  ]
}
```

More, with the raw requests and answers: [worked examples](docs/REFERENCE.md#worked-examples).

## Quick start

You need **Node.js 20 or newer** and **Brave** installed: the relay drives your Brave and never downloads a browser of its own. Windows is the tested platform (see [Platform support](#platform-support)).

```bash
git clone https://github.com/washedtl/browser-mcp-relay.git
cd browser-mcp-relay
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install   # PowerShell: $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1; npm install
npm run setup
```

`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` stops a dependency from downloading ~1.2 GB of Playwright browsers (Chromium, Firefox, WebKit) that the relay never uses. Without it, `npm install` takes much longer, and fails where that download is blocked. Recording video needs one small part of it: `npx playwright install ffmpeg`. Everything else works without.

`npm install` ends with a count of known advisories in dependencies (none critical). Most come from the versions the relay pins (Lighthouse 11, `browser-devtools-mcp` 0.6.12), which have no compatible fix yet; [Limitations](docs/REFERENCE.md#limitations) says why those aren't a risk here. Don't run `npm audit fix --force`: it downgrades `browser-devtools-mcp` to 0.1.1 and breaks the relay.

The setup wizard:

1. Auto-detects your Brave install + profile dir
2. Asks for the mode: broker (the Windows default) or legacy standalone / pool
3. Writes a gitignored `local-config.json`
4. Runs a smoke test (spawns the relay with every toolset on, expects ≥60 tools; on Windows in broker mode, on a private pipe, and in legacy mode)
5. Prints a paste-ready snippet for your MCP client config

Close your MCP client (Claude Code writes to `~/.claude.json` while it runs), paste the printed snippet into its config file (`~/.claude.json` for Claude Code; `~/.cursor/mcp.json` for Cursor), then open the client again. **About five minutes on a clean machine, most of it `npm install`.**

> 💡 The wizard never modifies your client's config directly — it only prints a snippet. You stay in control of where it lands.

To re-verify anytime:

```bash
npm run smoke
# → [smoke] Brave: C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe
# → ✓ Relay healthy. 77 tools available (≥60). [broker, 6.0s]
# → ✓ Relay healthy. 77 tools available (≥60). [legacy, 2.6s]
```

The first run after `npm install` is slower (about 30-40 s per mode on a fresh clone), and so is the first connection from your client.

## Before you hand it your logins

- **Your AI acts as you.** On a site where you are signed in it can do what you can: buy, post, delete. Keep your client's approval prompts on for work on accounts that matter.
- **A web page can try to give your AI orders.** Text on a page reaches your AI. Be careful with unknown sites in a browser that is signed in to important ones.
- **Follow the rules of the sites you use it on.** Many have terms about automated access.

## The Inspector

Optional read-only web page with the relay's live state, the tool catalog and a real-time feed of your AI's calls. To turn it on, add this to the relay's `env` in your MCP client config, run `npm run broker:stop` (broker mode), restart the client and open `http://localhost:9091`:

```json
"BROWSER_RELAY_INSPECTOR_PORT": "9091"
```

In broker mode, one Inspector shows every session, plus a **Broker** section with sessions, tabs and Brave. `npm run inspector` opens the same pages on port 9090 without the feed.

| Page | What you see |
|---|---|
| **Pool overview** | Slot grid (claimed / idle / orphan), cookie freshness, vault summary |
| **Tools catalog** | All 77 tools with filter + per-tool detail |
| **Slot detail** | Live request/response feed with timing, args, and full payloads |
| **Activity history** | Cross-slot ring buffer of the last ~200 tool calls |
| **Settings** | Resolved config + paste-ready `local-config.json` snippet |

> ⚠️ **Treat the inspector port like it has your bearer tokens on it.** It binds to localhost only by default and has no auth. Tool-call payloads routinely contain auth tokens and authed-session URLs. Don't expose it via SSH tunnels or `0.0.0.0` unless you know what you're doing.

For inspector details (in-process vs standalone modes, security defenses, screenshot tour), see [`docs/REFERENCE.md#inspector`](docs/REFERENCE.md#inspector).

## How it works (in 30 seconds)

```
   Claude session 1 ──stdio──▶ shim ─┐
   Claude session 2 ──stdio──▶ shim ─┼─ named pipe ─▶ broker ──▶ ONE Brave, ONE profile
   Claude session N ──stdio──▶ shim ─┘                (51 forwarded + 26 own tools, one window per session)
```

**Broker mode is the default on Windows.** In 5 lines:

1. Each MCP session runs `node src/index.js`, which is now a ~23 MB shim.
2. The first shim starts a shared **broker** in the background, de-elevated when the session is elevated. The others join it over a per-user named pipe.
3. The broker runs one Brave on one persistent profile. Logins persist, and every session shares them live.
4. Each session gets its own window. Parallel subagents call `tabs_new` and pass the returned `tabId` so they don't share a tab.
5. If Brave crashes, the next call relaunches it. If the broker dies, the next call starts a new one. Both happen without restarting the client. Brave closes after 20 idle minutes, and the broker exits 10 minutes after its last session.

**Upgrading from v0.3:** nothing to change in your MCP config. On first start, the broker profile is seeded once from your freshest legacy profile (a pool slot, or v0.3's standalone `.browser-data`), so your logins carry over.

**Recovery:**
- `npm run broker:status` shows sessions, tabs and Brave.
- `npm run broker:stop` closes Brave cleanly and stops the broker. It stays stopped until a session's next tool call starts a fresh one, with that session's settings.
- The log is `%LOCALAPPDATA%\browser-mcp-relay\broker\broker.log`.
- **Fallback:** set `BROWSER_RELAY_MODE=legacy` (in the MCP server's `env`, or in `local-config.json`) to get the old one-relay-and-one-Brave-per-session model back. On macOS and Linux, legacy stays the default: the broker's unix-socket code ships but is untested.

The relay merges **51 upstream tools** from [`browser-devtools-mcp`](https://www.npmjs.com/package/browser-devtools-mcp) with **26 of its own** into a single 77-tool MCP. Your AI doesn't know or care where each tool comes from — to it, it's just one MCP server.

For the full architecture deep-dive, configuration env vars, modes, optional features (proxy whitelist, credential vault, autofill, cookie bridge), troubleshooting, and worked examples, see [`docs/REFERENCE.md`](docs/REFERENCE.md).

## Cookie bridge (optional)

The cookie bridge copies the logins (cookies) of the Chrome you use every day into the broker's Brave, so your AI is signed in where you are without logging in again there. It keeps up live: a new login, a rotated session or a logout in Chrome follows into Brave within seconds. It's **Chrome only** (Windows, broker mode) and **off until you install it**.

- **What syncs:** everything except a built-in denylist: banking, credit unions, payments, crypto, brokerages, insurance and payroll; email and identity (Google, Microsoft and Apple accounts, Proton, Yahoo, single sign-on providers); password managers; government, tax and health; cloud, hosting and domain-registrar consoles. An unknown domain that looks sensitive (a keyword such as `bank`, `pay`, `tax`, `health` or `wallet`, an IP address, a `.local` or single-label host) is **held** until you approve it.
- **The review page** (the extension's options page): nothing syncs until you click **Approve & start sync**. It lists what will sync and what's held back. You can turn any domain on or off there, including a denylisted one. A newly seen held domain waits there, with a badge on the extension icon.
- **Your always-allow list is the review page:** a held or denylisted domain you turn on there syncs, and stays on. The broker checks every cookie again against the same policy, and accepts the ones you turned on. `BROWSER_RELAY_BRIDGE_ALLOW` (comma-separated domains, in the MCP server's `env` or `local-config.json`) is a broker-side list only: the broker accepts those domains and their subdomains even when the keyword guard would hold them. The extension still holds them until you turn them on, so **the setting makes nothing sync on its own**. It never lifts a denylisted category.

**Install** (once, from the repo):

```bash
npm run bridge:install     # registers the native-messaging host for Chrome (HKCU) and prints these steps
```

1. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `<repo>/extensions/cookie-bridge`.
3. Check that the extension ID is `dfcccancdkogdddemhecnffcjllbjmba`.
4. Open the extension's options page (click its icon), review the lists, and click **Approve & start sync**.

**Stop, undo, uninstall:**
- **Pause sync** (on the review page) stops syncing. Nothing already in Brave is removed, and un-pausing resyncs.
- Turning a domain **off** on the review page removes that domain's bridge cookies from Brave while a broker runs.
- There is no separate "revoke approval" button: removing the extension (or clearing its data) resets the approval. That stops syncing, but it doesn't remove anything from Brave either.
- `npm run bridge:uninstall` removes the registry key and the two files `bridge:install` wrote.
- **`npm run bridge:uninstall -- --purge`** also takes the synced logins back out. Remove (or pause) the extension first, so it can't sync them straight back. The running broker then expires, in Brave, every cookie the bridge put there, and the bridge's state file and log are deleted. With no broker running, or the extension still connected, it changes nothing and says what to do.

Re-run `bridge:install` after moving the repo or switching Node installs. If the broker runs elevated (as administrator, e.g. `BROWSER_RELAY_BROKER_DEELEVATE=off`), the bridge can't connect to it: the extension's review page and `cookie-bridge.log` say so.

**Check it:** `npm run broker:status` has a `cookieBridge` block (`bridges` connected, `cookies`, `domains`, `managed`, `pendingDeletes`, `lastSyncAt`, and the `allow` list it read). These are counts only, never a value. The native host logs to `%LOCALAPPDATA%\browser-mcp-relay\broker\cookie-bridge.log`. The broker's lines in `broker.log` start with `cookie bridge:`. Next to `broker.key`, a `cookie-bridge-<hash>.json` keeps the identities (name, domain, path, flags; never a value) of the cookies the bridge put into Brave and of the deletions Brave may not have yet, so a deletion in Chrome reaches Brave even across broker restarts.

**Values stay out of tool results:** `cookies_export` returns the cookies the bridge has put into Brave with value `"[bridge-managed]"`, and `cookies_import` skips that placeholder. This is not a sandbox: a page script (`execute`, `document.cookie`) can still read any cookie that isn't HttpOnly.

**Risks you accept** by installing it:
- Brave stores the synced cookies with DPAPI only (no App-Bound Encryption like Chrome's), so any process running as you can decrypt them from the broker profile on disk.
- Any process running as you can drive the broker, or rewrite the native host's launcher or its HKCU registry key.
- Page scripts and `execute` can read synced values (non-HttpOnly cookies).
- Parent-domain cookies (e.g. `.amazon.com`) sync even where a subdomain is denied (`pay.amazon.com`).
- Powerful but allowed domains (code hosting, package registries, AI accounts) sync unless you untick them on the review page.

**Limits:**
- Cookies only: no localStorage, sessionStorage or IndexedDB. A site that keeps its login token there still needs a login in Brave.
- Google sign-ins may not transfer (device-bound sessions), and Google accounts are on the denylist anyway.
- One way, Chrome → Brave: a login made in Brave doesn't go back to Chrome.
- One Chrome profile at a time. Changes made while no broker runs are caught up by a full resync when one starts.

## Platform support

| | |
|---|---|
| 🪟 **Windows** | ✅ First-class — tested daily |
| 🍎 **macOS** | 🟡 Best-effort — written portably, not yet maintainer-verified |
| 🐧 **Linux** | 🟡 Best-effort — honors XDG, not yet maintainer-verified end-to-end |

## Limitations

- 📜 Upstream `browser-devtools-mcp` is **Elastic-2.0** licensed — permissive but not OSI-open-source. See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- 🦁 Requires Brave installed locally. Other Chromium browsers may work via `BROWSER_RELAY_BRAVE_PATH` but are untested.
- 🤝 **One broker serves every session** (broker mode): a hung tool or a crash affects all of them for a moment, and `execute` runs agent JavaScript inside that shared broker process. See [the known risks](docs/REFERENCE.md#broker-mode-known-risks).
- 🚧 Not in broker mode yet: the credential vault's autofill and authenticated proxies (`user:pass@`). Use `BROWSER_RELAY_MODE=legacy` if you need them.
- 🍪 The [cookie bridge](#cookie-bridge-optional) is Chrome → Brave, cookies only, Windows and broker mode only.

## Contributing

Bug reports and PRs welcome — see [`CONTRIBUTING.md`](./CONTRIBUTING.md). Adding a tool is one new file in `src/own-tools/` plus one registry entry; no upstream fork, no patch maintenance.

## License

MIT — see [`LICENSE`](./LICENSE). Direct-dependency licenses (including the Elastic-2.0 callout for upstream) are in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

## Credits

Built on top of [`browser-devtools-mcp`](https://www.npmjs.com/package/browser-devtools-mcp) by **Serkan Ozal** — the upstream that provides the 51 forwarded tools.

MCP itself is defined by Anthropic — see [modelcontextprotocol.io](https://modelcontextprotocol.io/).

---

<div align="center">

**Found a bug? [Open an issue](https://github.com/washedtl/browser-mcp-relay/issues).**

</div>
