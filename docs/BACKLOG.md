# browser-mcp-relay — Backlog

Open work, ranked by real-world leverage. Items are deferred not because they're unimportant but because they're either (a) not the highest-leverage thing to ship right now, (b) require an architectural pivot, or (c) need real-world signal we don't have yet.

This file is the canonical source for "what's known but not yet shipped." Items that get shipped move from here to the CHANGELOG.

## Contents

- [Stealth — Tier 2 (opinionated)](#stealth--tier-2-opinionated)
- [Stealth — Tier 3 (architectural)](#stealth--tier-3-architectural)
- [Stealth — Tier 4 (anti-patterns)](#stealth--tier-4-anti-patterns)
- [Tooling / DX](#tooling--dx)
- [Documentation](#documentation)
- [Distribution](#distribution)
- [Real-world signal first](#real-world-signal-first)

---

## Upstream issues to file

### F1-20 (workaround SHIPPED v0.3.6, upstream fix still pending)

**Bug:** `browser-devtools-mcp`'s bundled `HttpResourceType` enum is missing `ping`, `prefetch`, `signedexchange`, `cspviolationreport`, `preflight`, `fedcm`. Playwright's `request.resourceType()` returns these for real-world page traffic (Amazon's `<a ping="...">` beacons, `<link rel="prefetch">`, etc.). Upstream's zod validation rejects → `o11y_get-http-requests` returns an error instead of the request data.

**Workaround in relay:** `scripts/patch-bdmcp-bundle.js` patches the upstream bundle on disk at relay startup (idempotent, runs at every spawn — re-applies after `npm install` overwrites the file). See `src/index.js:spawnUpstream` for the call site.

**TODO:** file an upstream issue (its GitHub repository was no longer public on 2026-12-31, so there is no place for one now). The fix is one line: extend the `HttpResourceType` enum to include the 6 missing values. Once shipped + bumped in our `package.json` dep range, we can delete `scripts/patch-bdmcp-bundle.js` and its tests.

### Defects the relay works around (three found 2026-11-10, two 2026-12-30, none filed yet)

Each has a contract test (`test/upstream-contract.test.js`; the `ok` filter's is in `test/patch-bdmcp-bundle.test.js`) that fails when upstream changes the code its workaround depends on, which is the signal to look at the workaround again.

| Defect in `browser-devtools-mcp` | Still in 0.9.1? | Workaround (in `src/broker/upstream-inproc.js` unless named) |
|---|---|---|
| `content_take-screenshot` with a `selector` returns the viewport: `captureScreenshot` passes the element to `page.screenshot()` as `element`, an option Playwright does not have. The fix upstream is `scopedElement.screenshot(…)` | Yes | `screenshotTheElement` |
| The count of requests in flight only grows: a request cut off by a navigation gets no end event, and an EventSource has no end. Every navigation then waits out the 5 s network-idle limit | Yes (same `++` / `--` code) | `trackInFlightRequests` |
| `content_take-screenshot` and the navigation tools return `_artifacts` without declaring it in their output schema, so a nested call from `execute` fails its strict parse | Yes (still returned, still not declared, the parse still strict) | `nestedTool` |
| A ref is looked up again by role, name and position when it is used (`getLocatorFromRef`), so it can act on another element: after the page changed, and also for refs from a section or `maxDepth` snapshot and to elements without a name. The fix upstream is to keep the elements of the snapshot (Playwright's `ariaSnapshot({ mode: "ai" })` and `aria-ref=` do, for elements that can be clicked) | Yes (same lookup) | `src/broker/snapshot-refs.js` (broker mode only) |
| `o11y_get-http-requests` with `ok: false` returns the successful requests: the filter is `filter = req.ok`, whatever `ok` was asked for | Yes | `scripts/patch-bdmcp-bundle.js` (both modes) |

### Legacy mode: two of the relay's own tools fail next to the upstream child (found 2026-12-31)

- `download_capture`: `saveAs failed: ENOENT` once a forwarded tool has run on the session (3 of 3 tries; 2 of 2 worked before one had). Both processes are attached to the same Brave.
- `dialog_handle`: a `confirm()` is answered "no" whatever `action` says (2 of 2 tries).

Broker mode is not affected. The README names both under Features.

## Stealth — Tier 2 (SHIPPED in v0.3.5 — 2026-05-10)

The four stealth-fingerprint patches in Tier 2 shipped together. The fifth Tier 2 item (humanlike interaction tools) was different scope and ship-gated separately as Tier 2.5 below.

| Patch | Ship | Status |
|---|---|---|
| HTTP-side `Sec-CH-UA-*` via `userAgentMetadata` (T2-A) | v0.3.5 | ✅ shipped |
| Chrome runtime expansion — `loadTimes` / `csi` / `app` (T2-B) | v0.3.5 | ✅ shipped |
| Full permissions overrides — 17 permission types (T2-C) | v0.3.5 | ✅ shipped |
| WebGL renderer + vendor override — UA-aware (T2-D) | v0.3.5 | ✅ shipped |

See `src/own-tools/stealth-apply.js` + `src/own-tools/emulate-device.js` (T2-A's `synthesizeUserAgentMetadata`) for the implementations.

## Stealth — Tier 2.5 (deferred with explicit ship gate)

### `humanlike_click` + `humanlike_type` tools

**What:** New first-party tools with humanlike interaction timing — Bezier-curve mouse paths with realistic dwell, gaussian-distributed keystroke delays, occasional typo + correction patterns.

**Why deferred:** "How human is human enough" is itself an arms race. Worth a focused session against a specific site that's flagging current `interaction_click` / `interaction_fill`. Without that signal, we'd be optimizing against an imagined adversary, AND uniform-Bezier-curve clicks are themselves detectable — the patch only works if it matches the target's specific tolerance window.

**Ship gate (must be met before implementation):**
1. A specific target site is flagging the relay via behavioral analysis (verifiable: scrape with `interaction_click` → site flags us → capture detection JS via `capture_xhr` → identify the timing-side check).
2. Capture the target's tolerance window — what kinds of timing distributions does IT consider human? (Some sites accept anything > 50 ms between keystrokes; others require gaussian distributions; PerimeterX deployments measure full-trajectory entropy.)
3. Design the humanizer to match THAT target's tolerance, not "humanlike in general."

**Effort:** ~200 LOC + a configurable tolerance profile system. Probably 1 focused session.

**Bypass:** If you just need a specific site to work and you've identified the friction, you can manually call `interaction_click` with a custom delay loop in JS via `execute` — that's already possible without new tools.

---

## Stealth — Tier 3 (architectural)

Big lifts. Different scope from JS patches.

### Real-Brave-attach mode (CloakBrowser pattern)

**What:** A new mode where the relay does NOT launch its own Brave via `launchPersistentContext`. Instead it connects via `chromium.connectOverCDP` to a Brave the user is already running interactively. Eliminates the entire "Playwright launched it" fingerprint surface.

**Why this is the real win:** No JS-side patches can defeat detection of CDP-injected runtime artifacts. Detached-CDP-attach (where Brave was started by the user with `--remote-debugging-port=N` themselves) avoids those artifacts entirely.

**Why deferred:** Big architectural pivot. Requires:
- New mode in `index.js` that skips `launchBrave` and just connects via CDP
- User must launch Brave themselves with the right flags + a fresh user-data-dir (or accept profile-lock contention with their main browsing session)
- New documentation explaining the trade-off (no auto-launch convenience, no auto-cleanup on shutdown)
- The attach pattern itself is proven: CloakBrowser-style tools attach to a manually launched Brave with an authed session

**Ship gate:** A specific use case where Tier 1+2 stealth is provably insufficient AND attached-mode provides relief. Walmart B2C-authed scraping is the canonical example.

**Effort:** ~200 LOC + new docs. Probably 1 focused session.

### `rebrowser-patches` integration

**What:** Patch the chromium binary at startup to remove the most-detectable runtime artifacts that JS-side patches CAN'T reach (CDP runtime symbols on `window`, the iframe `contentWindow` Proxy trap that exposes attached debuggers).

**Why deferred:** Wrong audience. browser-mcp-relay is for friends running on their own Brave install — we can't ship a patched chromium. Doing so would also fork the upstream, breaking the "no fork" architectural property the README highlights.

**Ship gate:** Probably never for this project. If a friend genuinely needs binary-patched chromium, they're outside the scope where browser-mcp-relay is the right tool. Point them at `rebrowser-patches` directly.

---

## Stealth — Tier 4 (anti-patterns)

These are tempting but counterproductive. Documented here so we don't accidentally implement them later.

### `puppeteer-extra-stealth` integration

**Don't.** The library packs 25+ evasions, but:

- Most overlap with Brave Shields' built-in anti-fingerprinting → creates **new** inconsistencies (patches fighting patches)
- The "puppeteer-stealth fingerprint" itself is signature-detected by sophisticated vendors now (the stealth library has its own tells in how it mutates objects)
- Adds a heavy dep with regular churn

If we want broader coverage, copy specific evasions selectively into our stealth-apply.js, vetted against Brave's behavior.

### Canvas randomization

**Don't.** Brave Shields already randomizes canvas output per-session. Adding our own randomization on top creates fingerprint inconsistencies that score WORSE than either alone.

### Battery API spoofing

**Don't.** The Battery API is deprecated in Chromium and isn't actually used by major anti-bot vendors anymore (they moved to it being a low-weight signal years ago). Ship effort would catch a ~5% case at best.

### Font enumeration spoofing

**Don't.** High effort, marginal gain. Real fingerprint diversity comes from the OS-installed fonts; spoofing them creates a "perfectly-uniform fingerprint" tell.

### `event.isTrusted` faking

**Impossible.** Synthetic events from CDP fundamentally have `isTrusted=false`. Any patch that tries to fake this gets caught the moment it's proxy-detected. **Press-and-hold CAPTCHAs and similar will detect us regardless** — this is by browser design. The only solution is real hardware events (out of scope) or routing the user through them manually.

Per the LightningATC dossier (`recon_lightningatc_session_2026_05_10_pickup.md`): *"never auto-solve captchas/press-and-hold (`event.isTrusted=false` = instant flag)."* This is a known wall.

---

## Tooling / DX

Lower-priority items not specifically about stealth.

### macOS + Linux CI matrix

**What:** Extend `.github/workflows/clean-clone.yml` to a 3-OS matrix (`windows-latest`, `macos-latest`, `ubuntu-latest`).

**Why deferred:** README says Mac/Linux are "best-effort, not maintainer-verified." Code is portable but no end-to-end Mac/Linux testing has happened. Adding CI without first verifying locally produces noise — every Mac/Linux test that fails is "unknown — could be code, could be runner."

**Ship gate:** First a real Mac/Linux pass on the maintainer's hands. Then enable CI to keep it green going forward.

### Inspector "Activity" page virtual scrolling

**What:** The activity feed is currently capped at 200 events (ring buffer). For long-running sessions, you can't review history past that cap. Virtual scrolling + persisting events to disk would lift the cap.

**Why deferred:** 200-event window covers ~2-3 minutes of normal MCP traffic. Most use cases don't need more.

**Ship gate:** Someone asks for it. Until then, the export-to-JSON endpoint (added in PR #8) covers offline analysis.

### Auto-update version-check stderr line

**What:** On relay start, fetch the latest tag from npm registry / GitHub releases and stderr-log if the local version is behind.

**Why deferred:** Adds a network dependency for a localhost tool. Privacy-first. The friend onboarding doc tells people how to upgrade; that's enough.

**Ship gate:** Probably never. Document upgrade in REFERENCE.md instead.

### `lighthouse@13` upgrade

**What:** Currently pinned at `lighthouse@^11.0.0` (11.7.1 is the last 11.x). v13.6.0 clears the advisories left in its tree: `@puppeteer/browsers` (`extract-zip`, `basic-ftp` via `proxy-agent`), `chromium-bidi`'s `zod@3` and `@sentry/node`'s `cookie<0.7.0`. 12.x is still in the affected range.

**Why deferred:** lighthouse 13 needs Node ≥ 22.19; the relay supports Node ≥ 20. The API `lighthouse_audit` uses (`lighthouse(url, flags, config)`, `desktopConfig`) is unchanged, but the `pwa` category is gone (its `VALID_CATS` still lists it) and puppeteer-core jumps from 22 to 25. Broker mode also calls `lighthouse(url, flags, config, page)` with a page of Lighthouse's own puppeteer-core, connected with `puppeteer.connect({browserWSEndpoint})` (the broker has no CDP port): check both against 25. None of the flagged code runs here: Lighthouse attaches to the relay's Brave over CDP.

**Ship gate:** When the relay's Node floor reaches 22.19, OR when one of those advisories becomes reachable.

### `browser-devtools-mcp` 0.9.x upgrade

**What:** The relay pins `browser-devtools-mcp@0.6.12`. npm has 0.9.1, which adds three tool groups (`db_*`, `log_*`, `request_*`: 42 tools) and removes none.

**Why deferred:** Broker mode imports upstream's bundled chunks by export name, creates each session's context with upstream's factory, fills its own registry for `execute`'s `callTool`, and changes these, which an upgrade can move: on the session context, the in-flight request count (replaced), the response-body reader `_safeReadResponseBody` (wrapped with a size limit), the `browserContext` field (made an accessor, so one tab's request mocks stay in that tab), `_attachPageListeners` (wrapped, to reach each page the context opens), and `setRefMap` / `getRefMap` (wrapped, to tie each ref to its element); Playwright's `page.screenshot` on each of those pages, and its `locator.ariaSnapshot` and `page.evaluate` (wrapped; the last two act only while a tool takes a snapshot); and each upstream tool in the registry (wrapped, so a nested result holds only what the tool declares, and a ref argument reaches its element; `execute` itself is added as it is). `test/upstream-contract.test.js` checks each against 0.6.12 without a browser, and the tool counts in the docs and tests are pinned to it. 0.9.1 still has the five defects the relay works around ([the table above](#defects-the-relay-works-around-three-found-2026-11-10-two-2026-12-30-none-filed-yet), from reading its bundle, not from running it), so an upgrade removes none of the workarounds.

**Ship gate:** Someone needs a 0.9.x tool or fix. Then: bump on a branch, bring the contract test up to date, measure navigation time and result sizes again, and decide which of the new groups are hidden by default.

### Saved results: size cap, token-based limit

**What:** A result over the size limit is saved under `results/` in the broker home ([Results in broker mode](REFERENCE.md#results-in-broker-mode) has the numbers). Files past the keep time are removed only when the next result is saved, the folder has no size cap, and each save lists the folder to find the old ones. The limit counts characters, so a page mostly in Chinese, Japanese or Korean text can still pass the client's token limit.

**Why deferred:** Not seen to matter yet: a save happens only for an oversized result, and a day of them is small next to the browser profile.

**Ship gate:** The folder is seen above a few hundred MB, a cut result is slow because of the folder listing, or a real page passes the client's limit after the cut.

---

## Documentation

### Reference architecture diagram

**What:** A hand-drawn (or PIL-generated) architecture diagram showing the multi-layer flow: MCP client → relay node → upstream BDMCP child → Brave subtree → CDP back to relay's own-tools.

**Why deferred:** The ASCII diagram in REFERENCE.md does the job. A polished SVG is nice-to-have but isn't blocking comprehension.

### Per-tool worked examples

**What:** REFERENCE.md has 3 worked examples (`lighthouse_audit`, `cookies_export`, `extract_structured`). Could expand to ~10-15 covering the full first-party catalog.

**Why deferred:** The current 3 cover the most common patterns. Adding more is busywork unless they unlock specific use cases.

### Friend-onboarding video

**What:** 2-minute screen recording of `git clone → npm install → npm run setup → relay attached to Cursor → first tool call works`.

**Why deferred:** Costs ~30 minutes to record well. README simplification + clean-clone CI mostly covers the same ground.

**Ship gate:** Friend onboarding starts hitting issues that are easier to show than describe.

---

## Distribution

### npm package publish

**What:** Publish `browser-mcp-relay` to npm so friends can `npx browser-mcp-relay setup` instead of `git clone`.

**Why deferred:** Git-clone is the dominant install pattern for this audience. npm-publishing means owning a public package name + semver discipline at a higher cost than tag-based releases.

**Ship gate:** A friend wants to install but doesn't have git. Until then, the README's clone instructions are fine.

### Single-binary distribution

**What:** Bundle the relay as a single executable via `pkg` or `bun build --compile`.

**Why deferred:** Adds a build step, breaks the "just a Node script" simplicity. Worth it only if friends without Node want to use this — and that audience is probably better served by a hosted tool, not a binary.

---

## Real-world signal first

The honest meta-thing: **most items in this backlog should not be shipped without real-world signal first.** A week of friends actually using v0.3.3+ generates more useful priority data than any planning session.

Specific signal to watch for:

- **Inspector traffic logs** — which tools are actually called? If 50 of them have zero invocations after 2 weeks, the right move is deprecation, not more polish.
- **Issue reports** — what breaks for friends? The `windows-only CI + clean-clone smoke` setup catches install-time regressions; only friends running real workflows surface in-flight bugs.
- **Performance** — does relay startup feel slow? Does Brave-launch latency matter? `npm run smoke` reports timing; a week of real use generates the distribution.
- **Stealth wins/losses** — are friends scraping sites that flag them? Concrete failure cases are 100x more useful for prioritizing Tier 2/3 stealth work than speculative planning.

The treadmill of "ship more features" feels productive but masks the higher-leverage move: **let it soak, gather signal, prioritize from data.**
