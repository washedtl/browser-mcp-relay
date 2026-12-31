# browser-mcp-relay — Backlog

Open work, ranked by real-world leverage. Items are deferred not because they're unimportant but because they're either (a) not the highest-leverage thing to ship right now, (b) require an architectural pivot, or (c) need real-world signal we don't have yet.

This file is the canonical source for "what's known but not yet shipped." Items that get shipped move from here to the CHANGELOG.

## Contents

- [Stealth](#stealth)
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

## Stealth

What stealth does and doesn't cover: [Stealth model](REFERENCE.md#stealth-model).

### Open

- **Drags, touch and `interaction_scroll` with a `selector`** reach the page as Playwright sends them. Each needs its own idea of what a hand does.
- **A script's exposed functions and mocked WebSockets come a moment too late in a quiet tab**: Brave puts their binding into a new document only with its `Runtime` domain on, so the relay adds it after the page's first scripts. An init script that queues early calls until the binding is there would close the gap.
- **Legacy mode has no quiet tabs.** Playwright talks to Brave's debugging port directly there. It would need the broker's CDP proxy in between.
- **Snapshots and the other reading tools run in the page's own script world**, where a page can trap built-in functions. An isolated world (Playwright has one per frame) shows a page nothing; upstream's tools would have to use it.
- **How a form is filled in still looks suspicious to [one public test](https://deviceandbrowserinfo.com/are_you_a_bot_interactions)** in about half the runs, with the same steps each time. It doesn't say what it dislikes. Clicking each field before typing made no difference (human in 2 of 6 runs), and the length and speed of the pointer's path don't explain it either.
- **Clicks land in the middle of an element.** Playwright picks the point and checks that nothing covers it, so another point has to be checked too.

### Don't

These are tempting but counterproductive. Documented here so we don't accidentally implement them later.

- **Fake values** (plugins, languages, permissions, WebGL, audio; `puppeteer-extra-stealth` and the like). Removed in v0.7.0: the browser is real, and a patched value contradicts the ones that aren't patched, in workers for example.
- **Randomized canvas, audio or fonts.** Brave does its own per site and session. A second layer on top is a combination no other browser has.
- **A short `Runtime.enable` and `disable`** instead of never enabling it. A page that logs an error in a loop catches the gap (measured on Brave 157).
- **A TLS-mimicking proxy.** The handshake already is Brave's own.
- **Solving CAPTCHAs.** `browser_show` hands the window to the user.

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

**What:** Currently pinned at `lighthouse@^11.0.0` (11.7.1 is the last 11.x). v13.6.0 clears the advisories left in its tree: `@puppeteer/browsers` (`extract-zip`), `chromium-bidi`'s `zod@3` and `@sentry/node`'s `cookie<0.7.0`. 12.x is still in the affected range.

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
- **Stealth wins/losses** — are friends scraping sites that flag them? Concrete failure cases are 100x more useful for prioritizing stealth work than speculative planning.

The treadmill of "ship more features" feels productive but masks the higher-leverage move: **let it soak, gather signal, prioritize from data.**
