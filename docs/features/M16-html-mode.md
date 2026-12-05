# M16: HTML mode (mirror the tab's DOM instead of pixels)

**Priority:** idea · **Status:** Phase 1 (read-only mirror) and Phase 2 (taps, scrolling, typing) built 2026-11-30; the phone checks of both exits are next (council plan 2026-11-30: Sol 6.2 + Fable 5.2, chaired by Opus 5.5)

Problem: the phone sees a JPEG/H.264 picture of the tab. Text is soft, scrolling and zoom are remote, and a static page still costs ~81 KB × 15 fps. HTML mode mirrors the tab's live DOM into the phone and renders it natively, while the laptop tab stays the only place page JavaScript runs.

## Decisions

- **Mirror, not reader mode.** A read-only mirror is the cheap first step, and a reader mode shares almost no code with it.
- **Page JS never runs on the phone.** The phone builds the mirror with DOM APIs from data. Taps go back to the laptop as `{node, action}` and become trusted `pg.mouse` input there.
- **No new REPL calls per tick.** The DOM take piggybacks on the existing `frameLoop` exec (`repl-driver.ts:717`), which already returns page state and dialogs in one round trip. It stays on the low `queue.frame` lane, so input still jumps ahead.
- **Binary stream, keyed like H.264.** Snapshots and patches travel in the existing 24-byte frame header as new `BinKind`s. The snapshot is a keyframe and patches are deltas. A second keyed `FramePump` per socket reuses ack, backpressure and `needKey` recovery (`frame-pump.ts:10`).
- **Resources: bridge-minted capability URLs.** The bridge rewrites every URL in a batch to `/res/<runKey>/<id>` and serves only registered ids. It is not an open proxy and needs no cookie on the phone.
- **REPL only.** The CDP driver does not implement it, so `capabilities.dom` stays off there. The frame source (`--frames=repl|cdp`) does not matter.

## Live REPL facts (probed 2026-11-30)

| API | Result | Consequence |
|---|---|---|
| `context().request`, `page.route`, `exposeBinding`, `addInitScript`, `evaluateHandle`, CDP session | missing | Re-inject the helper after navigation (detected by the doc id); no push from the page. |
| REPL global `fetch(url)` | sends the profile's cookies, no CORS; cross-origin SVG returned 200 with bytes | Logged-in media fallback without in-page fetch. |
| `page.evaluate` returning a Promise | waits (1.5 s tested) | A long-poll is possible later; v1 polls. |
| `page.on('framenavigated')` | fires; `'console'` is not supported | |
| `frames()`, `mainFrame().evaluate` | exist (`childFrames` missing) | Same-origin iframes possible in Phase 3. |
| 2 MB string from `evaluate` | ~100 ms inside the REPL | Still measure end to end over stdio (Phase 0). |

## Plan

### Phase 0: spike (nothing merged)

- [x] `apps/bridge/scripts/dom-spike/` (`helper.mjs` is the in-page dirty-set helper prototype; `run.ts` drives it on `McpStdioClient`). Outlook replaced Gmail, because this profile is not signed in to Gmail.
- [x] **Go: every criterion met** (2026-11-30, 390×844, 150 ms takes, 10 s per phase):

  | Site | JPEG q60 | Snapshot gzip (raw) | Snapshot round trip | Idle | Scrolling | Take p50 / p95 | Replay check |
  |---|---|---|---|---|---|---|---|
  | Wikipedia article | 91 KB/frame ≈ 1.37 MB/s | 92 KB (602 KB) | 94 ms | 0 B/s | 3.3 KB/s | 43 / 204 ms | 0 diffs |
  | MDN article | 91 KB ≈ 1.36 MB/s | 18 KB (102 KB) | 37 ms | 0 B/s | 0.2 KB/s | 50 / 119 ms | 0 diffs |
  | Jira issue | 93 KB ≈ 1.40 MB/s | 301 KB (1.6 MB) | 200 ms | 0 B/s | 0.1 KB/s ¹ | 42 / 77 ms | 0 diffs |
  | Outlook inbox | 123 KB ≈ 1.85 MB/s | 80 KB (517 KB) | 112 ms | 4.2 KB/s | 33 KB/s | 87 / 247 ms | 0 diffs |

  - In-page serialisation takes 1–8 ms. Over stdio, a 1 MB REPL result costs 15–21 ms and 5 MB costs about 105 ms, so result size is not a blocker.
  - Bandwidth is 40×–10,000× below JPEG.
  - "Replay check" applies every patch to a Node-side mirror, then compares it with a fresh snapshot taken in the same synchronous call.
  - ¹ Jira scrolls an inner container, not the window. The helper must track element scroll (Phase 2 scroll sync).
  - **Findings folded into Phase 1:**
    - The helper must call `observer.takeRecords()` at the start of every take; records queued since the last microtask are otherwise lost.
    - MDN has 24 open shadow roots (header web components), so open shadow DOM moves up from Phase 3 to Phase 1.
    - Stylesheet links (MDN 18, Jira 5) stay URLs served through `/res`. Inline and adopted CSS is up to 220 KB raw per page, so it should be deduplicated by hash early.
- [x] **Phone check** (`serve.mjs` + `iphone-check.html`, which posts its results back). Run 2026-11-30 on the real phone, Chrome 158 on Android (not an iPhone).
  - **11/11 pass:** the parent builds the `sandbox="allow-same-origin"` frame with DOM APIs; inline `onclick`/`onerror` and `javascript:` links stay dead; `DecompressionStream` gzip works; parent listeners get `click`, `pointerdown`/`touchstart`, page scroll, inner-box scroll (capture), long-press selection and pinch (visual viewport scale); the opaque `allow-scripts` fallback frame with a hashed script relays taps through a `MessageChannel`.
  - **Not exercised:** the tapped-link `preventDefault` check (the link was never tapped). Phase 1 makes links inert anyway.
  - **Decision:** Phase 2 input uses parent listeners on the script-less frame. The opaque-frame fallback stays documented for iOS WebKit, which is still untested.

### Phase 1: read-only mirror (M16a)

- [x] **Toggle:** `--dom` / `TETHER_DOM=1` (`config.ts`, `cli.ts`, `.env.example`, `start -i`) gates `capabilities.dom`. On the phone, **Settings → View: Picture | HTML** (`tether.view.v1`) defaults to Picture and is locked with a hint when the capability is missing. HTML mode is Phone display only; Desktop display stays Picture in v1.
- [x] **Protocol** (`frame.ts`, `messages.ts`, `docs/PROTOCOL.md`):
  ```ts
  BinKind = { VideoFrame: 1, DomSnapshot: 2, DomPatch: 3 } // seq = dom rev; KeyFrame flag on snapshots; payload = gzip(JSON)
  type ViewMode = 'frames' | 'dom';
  Capabilities.dom?: boolean;
  'view.start': [{ …; mode?: ViewMode }, { …; mode?: ViewMode }];
  'view.mode':  [{ mode: ViewMode }, { streamId: number; mode: ViewMode }];
  interface DomNode { i: number; n: string; a?: Record<string, string>; v?: string; c?: DomNode[]; box?: [number, number] }
  interface DomSnapshot { doc: number; url: string; root: DomNode; styles: string[]; scroll: { x: number; y: number } }
  type DomOp = { o: 'kids'; i: number; ids: number[]; add?: DomNode[] } | { o: 'attr'; i: number; k: string; v: string | null }
    | { o: 'text'; i: number; v: string } | { o: 'css'; i: number; v: string } | { o: 'scroll'; i: number; x: number; y: number };
  // client → bridge: { t: 'dom.ack'; streamId; seq }
  // bridge → client: { t: 'dom.state'; streamId; status: 'live' | 'unavailable'; reason?: 'too_large' | 'churn' | 'timeout' }
  ```
- [x] **In-page helper** (`apps/bridge/src/browser/dom-helper.ts`): one self-contained function injected with `toString()`, like `matchSitePatch` (`repl-driver.ts:164`).
  - Node ids live in a `WeakMap`. A new document gets a new `doc` id.
  - The MutationObserver only fills a dirty set. `take(ack)` reads the current DOM and emits one `kids` op per dirty parent: ordered child ids plus new subtrees. Storms coalesce, and op-ordering bugs cannot happen.
  - `<style>` and readable `adoptedStyleSheets` are read from `cssRules` and re-emitted when the rule count changes. `<link rel=stylesheet>` stays a URL.
  - Open shadow roots are serialised as a `#shadow` child (MDN has 24). Canvas, video and iframes become `box` placeholders. Scripts, `on*`, `<noscript>`, password values and hidden inputs are never serialised.
  - It returns a JSON string. Any doubt (ack mismatch, new doc, batch over cap) returns a snapshot instead.
  - Seed caps: 512 KiB per snapshot and 128 KiB per patch (gzip), then tune from Phase 0.
- [x] **Driver** (`driver.ts`, `repl-driver.ts`): optional `setDomDemand?()`, `requestDomSnapshot?()` and a `dom` event.
  - `frameLoop` runs while `demand || domDemand`. With only DOM demand it skips the screenshot and adds one `MARK` line from `__tether.domTake(pg, ack, snap)` to the same exec.
  - Skip the take while `hasDialog` (evaluate hangs, `:742`). Re-install when the helper is missing, as `patchStale` does (`:395`).
  - DOM-only pacing: 120 ms while changing, 400 ms after five empty takes, immediately after input.
  - A slow take must never trigger the screenshot-stall reload.
- [x] **Hub** (`hub.ts`, `client-session.ts`):
  - Add `s.mode` and a keyed `s.domPump`. A dropped delta sets `needKey`, which calls `requestDomSnapshot()`, as H.264 does (`hub.ts:1052`).
  - `refreshDemand` splits frame and DOM demand, so DOM-only viewers cause no screenshots.
  - `onDom` must clear `freshStream`, set `keyboardReady` and set the frame viewport. Today only `onFrame` does (`hub.ts:954`), and `acceptsInput` refuses input until it does (`hub.ts:748`).
  - `view.mode` resets that socket's pumps and re-sends `view.started`.
  - Reset on resize, tab/profile switch, stop and reconnect. `dom.state unavailable` makes the phone switch to Picture with a toast.
- [x] **Resources** (`server/resources.ts`, `server/dom-rewrite.ts`, route in `http.ts`):
  - The bridge registers every absolute URL in a batch (attributes, `srcset`, CSS `url()` resolved against the sheet's URL) and rewrites it to `/res/<runKey>/<id>`.
  - Fetch order: (1) Node `fetch` with the page's `Referer`/UA, http(s) only, refusing private addresses at connect time and on redirect; (2) on 401/403/login redirect, the REPL's own `fetch()` (cookies, no CORS), low lane, limited concurrency.
  - LRU cache per run. Headers: `Content-Security-Policy: sandbox`, `nosniff`, an image/font/css MIME allowlist, and CORS `*` for fonts.
  - `/res` still goes through `checkUpgrade` (tailnet identity). The `runKey` replaces the Bearer token, which `<img>` cannot send.
  - Exclude `/res/` in `sw.js` and in the `vite.config.ts` dev proxy.
  - `data:` URLs over the cap become placeholders in v1. `blob:` images no longer do: see the Teams note below.
- [x] **Client** (`apps/client/src/domview/{DomView.tsx,dom-apply.ts,sanitize.ts}`, `connection.ts`, `app.tsx`, `SettingsSheet.tsx`, `state/settings.ts`):
  - `connection.ts` dispatches on `header.kind`. `app.tsx` mounts `DomView` or `FrameCanvas`, never both.
  - `dom-apply` is pure over a `Document`: `createElement`/`setAttribute` only, never `innerHTML`. It drops `script`, `on*`, `javascript:`, `base`, `meta[http-equiv]`, `object`/`embed`, `form` actions and `target`.
  - The iframe is a fixed `srcdoc` shell with `sandbox="allow-same-origin"`, a deny-by-default CSP meta and no navigation, sized to the tab viewport from `view.started`. In Phone display the laptop tab is already phone-sized, so layout matches.
  - `DomView` sets `conn.paintedStreamId`, `conn.keyboard.painted` and `onFirstFrame`, as `FrameCanvas` does, and acks after applying.
- [x] **Tests:**
  - `fake-repl.mjs`: answer `domTake` from a per-tab script; new controls `dom-mutate`, `dom-navigate`, `dom-big`, `delete-helper`.
  - Driver: one MCP call per tick; a snapshot after navigate and after `delete-helper`; no take during a dialog; backoff.
  - Hub: a DOM viewer creates no frame demand; a dropped patch leads to a snapshot request; `view.mode` round trip; input accepted after the first snapshot; a second viewer in Picture mode still gets frames.
  - `http.test.ts`: unknown or expired id → 404, wrong `runKey`, private destination and redirect to one refused, MIME refusal, headers.
  - Client: `dom-apply` and `sanitize` under `node --test` with `linkedom` (devDependency), including script/`on*`/`javascript:` injection in snapshots and patches.
  - Frame mode byte-identical with `--dom` off.
- [ ] **Exit:** an article and a Jira issue read crisply; the switch is instant; an article renders in under 1 s; patch-to-apply p95 is under 350 ms.
- **Built 2026-11-30** (headless checks on this Mac; the phone check is the open exit item):
  - Wikipedia article over the real bridge (`--dom`, REPL frames): first snapshot 440 ms after `view.start` (247 KB gzip, 16k nodes), scroll patches with no gaps, 109/109 images and every stylesheet through `/res`. MDN renders with 37 open shadow roots and its web fonts.
  - Replay check, new helper → the phone's `DomMirror`: 25 takes while scrolling (Wikipedia 31k nodes, MDN) and on a ticking clock page (time.is) all equal a fresh snapshot.
  - Changes against the plan: an extra op `{o:'styles', v}` carries the document's adopted stylesheets (site patches live there); `view.mode {mode:'dom'}` on a socket that mirrors already asks for a fresh snapshot (the phone's recovery from a broken chain); a node that is detached and comes back is sent again whole (mutations of detached subtrees are not observed); custom elements that attach a shadow root after they were sent get a `kids` op with their `#shadow`.
  - Resources: Wikimedia answered 429 to a burst of 60 Node fetches, so Node fetches are limited to 6 per host and a 429 also goes to the browser's `fetch()`. The REPL has no `AbortController`; its fetch is bounded by a timer.
  - A canvas/video/iframe placeholder offers "tap for picture" (switches View to Picture), as planned for "Not in scope".
  - First phone test (ChatGPT, Pearson, a university site, GitHub, InPost): pages load; two mismatches came from laptop extensions, not from the mirror. DeepL injects `<deepl-input-controller>` (open shadow root styled from `chrome-extension://`), and a cookie-banner blocker hides `#onetrust-consent-sdk` with CSS the page cannot read. The helper now leaves out extension UI (an extension URL in an attribute or in the shadow root's styles) and marks children of `<html>`/`<body>` that the laptop does not display with `data-tether-hidden`, re-checked on every take. Taps did nothing, as planned for Phase 1.
  - Not done yet: the Jira check (needs a signed-in profile) and the phone's patch-to-apply p95.

- **Teams images (2026-12-05):** on teams.cloud.microsoft 41 of 50 mirrored `<img>` failed: avatars are `https://teams.cloud.microsoft/api/mt/part/…/profilepicturev2/…`, which answered 401 to Node and to the REPL's `fetch()` (no cookie is enough: the page's service worker adds the token), and the three inline chat images were `blob:` URLs, so they were placeholders. A third tier now reads the URL with the page's own `fetch()` (`tetherPageFetch` in `dom-helper.ts`, `ReplDriver.fetchInPage`, low lane): after a 401/403 from the first two tiers (the host is then asked in the page first), and straight away for `blob:` images, which are read when they are registered because a blob can be revoked. After: 48 of 48 mirrored images load.

### Phase 2: interaction (M16b)

- [x] **Protocol** (`messages.ts`, `docs/PROTOCOL.md`):
  ```ts
  | { t: 'dom.tap'; streamId: number; doc: number; node: number; fx: number; fy: number; text?: string } // fx, fy: fractions of the node's box
  | { t: 'dom.scroll'; streamId: number; doc: number; node: number; x: number; y: number } // absolute CSS px, latest wins; root = 0
  DomOp += { o: 'prop'; i: number; p: { value?: string; checked?: boolean; selected?: number[]; focus?: boolean } }
  // bridge → client: { t: 'dom.tapped'; streamId; ok; reason?: 'stale' | 'gone' | 'changed' | 'covered' | 'busy' }
  // DomSnapshot.scrolls?: { i, x, y }[]; the scroll op also names elements (i ≠ 0)
  ```
- [x] **Tap** (`tetherDomTap` in `dom-helper.ts`, `ReplDriver.domTap`): one input-lane REPL call runs the check in the page and then `pg.mouse` move/down/up at the point it returns. The check refuses a doc that is not the page's (`stale`), a node that is detached or was never sent (`gone`), a node whose text differs from what the phone showed (`changed`), and a point where `elementFromPoint` (through open shadow roots) reaches neither the node nor a descendant (`covered`). `scrollIntoView({block: 'nearest'})` runs only when the point is outside the layout viewport. For a link that wraps, the centre of each client rect is tried. The hub refuses taps for another stream or tab on arrival, and the driver checks the tab again when the job runs.
- [x] **Recycled nodes:** the phone sends `text` (the node's first 40 characters, `domTextKey` in the protocol package; the helper has the same walk). A virtual list that reused a row for another item fails that check.
- [x] **Typing:** a tap on a text field, textarea or `contenteditable` region opens the `KeyboardProxy`, also when the laptop focuses a field within 3 s of a tap (an editor that opens on click). `input.text`/`input.key` are unchanged. The helper compares every input, textarea and select with what it sent on each take and sends `prop` ops for value, checked and selected (never a password value), plus `focus`. Mirrored fields stay `readonly`: the page's own `readonly` and `contenteditable` are kept as `data-tether-readonly`/`data-tether-editable`, so a page can never make the mirror editable. The focused element gets an outline. Native `<select>` is inert in the mirror and a tap on it says drop-downs are not supported yet. A refused tap closes the keyboard it opened.
- [x] **Scroll:** native in the mirror. The phone sends `dom.scroll` for the window and for elements (capture listeners on the frame and on each shadow root), throttled to 50 ms per node. The driver keeps the latest position per node and flushes them in one `queue.coalesce('domscroll')` call (`tetherDomScroll`, `behavior: 'instant'`), then takes the DOM at once. The helper records the requested position as sent, so nothing echoes back; a position the laptop cannot reach is reported instead. Element scroll is tracked with a capture `scroll` listener plus a poll of the known scrollers; a snapshot carries `scrolls`. On the phone (`ScrollSync` in `dom-input.ts`) a scroll counts as the user's while a finger is down or within 300 ms of a touch, wheel or user scroll; laptop positions within 500 ms of that are held, latest per node, and applied when the phone is quiet.
- [x] **Virtual lists:** checked live on a test page whose list recycles 7 row elements: the laptop follows the phone's scrolling, the rows re-render, and a tap with the phone's stale view of a reused row is refused as `changed`.
- [ ] **If the Phase 0 iPhone check fails:** move `dom-apply` into an opaque-origin `sandbox="allow-scripts"` frame fed by a `MessageChannel`, with a hash-only `script-src`. Not needed for Android (Phase 0 passed there); iOS is still untested.
- [x] **Tests:** helper on linkedom (nested scroll ops and no echo after `tetherDomScroll`, prop ops and focus without passwords, tap point, hit test, `changed`, `gone`, `stale`, the text key against the protocol's); driver on the fake REPL (one REPL call per tap and a take right after it; stale doc refused at execution time; removed, recycled and covered nodes refused without a click; wrong tab, also when queued before a switch; coalesced scroll bursts); hub (`dom.tapped`, refusal reasons, malformed taps, wrong tab and old stream, frames sockets, `dom.scroll` validation, snapshot `scrolls`); client (`prop` ops, the page cannot make the mirror editable, element scroll results, tap target, editability, `ScrollSync` echo suppression).
- [ ] **Exit:** tap-to-visible-update p95 under 500 ms on an article and a Jira issue (on the phone). Tests cover a stale or recycled node, wrong-tab rejection, nested scroll and echo suppression.
- **Built 2026-11-30** (live on this Mac over the real `aside mcp` REPL; the phone check is the open exit item):
  - Tap to the first visible change, measured at a WebSocket client on the bridge host (bridge REPL call, click, take, gzip, apply; the phone adds its Tailscale round trip): Wikipedia (Alan Turing, the main-menu dropdown) 20/20, p50 101 ms, p95 185 ms; Jira issue (CART-9783, the "More actions" menu) 20/20, p50 86 ms, p95 119 ms; local test page counter 20/20, p50 42 ms, p95 49 ms. The PWA shows the last value in the stats overlay (`· tap N ms`); in headless Chrome it read 45–53 ms.
  - Local test page, all through the bridge: typing (Unicode and emoji) comes back as a value in 146–152 ms, checkbox, `contenteditable`, window scroll followed with no echo, nested scroll both ways (the page moving its own box is reported), a recycled row refused then tapped, a removed node `gone`, an overlay `covered` and clear again after it closes, a stale doc and an old stream `stale`, a password never in a batch.
  - Headless PWA (touch emulation): taps through the frame's click listener, the keyboard proxy takes focus for a field, typed text shows in the readonly mirror field with the focus outline, wheel and a synthesized touch drag scroll the mirror and the laptop follows to the same pixel (9 messages for a 400 px drag, no accidental tap).
  - Found live: after typing into a password field the laptop's 1Password extension showed a notification over the page; taps there were correctly refused as `covered` (extension UI is not mirrored). The message says "a pop-up or an extension".
  - The helper's state version is 3 (Phase 2 added `byId`, scrollers, props and focus), so a page that still carries Phase 1's state starts over.
  - Phone test on X: promoted rows overlapped the tweets around them. X places its rows absolutely from heights measured on the laptop, and there the ad rows have `display:none` from CSS the page cannot read (the browser's own ad blocking; no blocker extension in that profile), so they took no room on the laptop and full room on the phone. The helper now marks every HTML element the laptop does not display with `data-tether-hidden` (when it is sent, when it or new content under it changes, and unmarks marked ones the laptop shows again; SVG is not asked; at most 5000 marks), not only children of `<html>`/`<body>`. State version 4.
  - The laptop's classic scrollbars (15 px) made it lay pages out at 396 px for a 411 px phone, so every X row differed by 8–23 px. While mirroring, the page gets an adopted sheet `*{scrollbar-width:none!important}` that is not mirrored. After both fixes, the 15 rows compared on X home (3 of them ads) have the same height on the phone and the laptop. A hidden ad still leaves a blank slot of about 400 px: X cannot measure a row that is not displayed and places the next one after its default height, so the laptop shows the same gap.
  - The focus outline made a tapped button or link look pressed until focus moved (the laptop keeps focus on what was clicked). It now shows on fields only (text inputs, textareas, editable regions).

### Phase 3: hardening (later, by measurement)

- [x] **Iframes (F1, built 2026-12-05;** research and plan: `~/.claude/harden/aside-tether-features-20261205-1910/findings/iframe-canvas.md`, fixtures in `apps/bridge/scripts/iframe-canvas-spike/`):
  - Frames the page can read (same origin, `srcdoc`, `about:blank`; at most 16, 3 deep) are walked by the page's helper: the host carries one `#doc` child (`u`, `b`, adopted CSS in `v`, `<html>` in `c`) in the same id space, under the same observer, with its own capture scroll listener and no-scrollbar sheet. A frame that loads another document gets a `kids` op on its host with the new `#doc` (no snapshot); `{o:'scroll', i: <#doc id>}` is its window scroll. Focus and form state are read across frame documents. Helper state version 5.
  - Same-site frames on another origin (the Guardian's consent banner on `sourcepoint.theguardian.com`) get their own helper through `frame.evaluate` in the same REPL call (`__tether.domTakeFrames`; a frame counts when its URL's origin differs from its parent frame's). Each helper names the placeholders of unreadable frames by window path from the top (`fh`), a child names its own (`path`), and `dom-frames.ts` pairs them, remaps the child's ids to `key·2³² + id` and turns a child snapshot into a `kids` op on the host (or merges it into a page snapshot; a page snapshot makes every child take one). Taps on such ids run the child's `tetherDomTap`, then the host's (`at: {x, y}`: content-box offset plus a hit test at each level), then `pg.mouse`; scroll goes to the child's frame.
  - The bridge resolves a `#doc` subtree, and later `attr`/`css`/`kids` ops on its nodes, against the frame's base, and never forwards a host's `src`, `srcdoc`, `sandbox`, `allow` or `name`.
  - Phone: a host with a `#doc` becomes the mirror's own `<iframe sandbox="allow-same-origin">` with no `src`/`srcdoc` and only `class`, `id`, `style`, `width`, `height`, `title`, `frameborder`, `data-tether-hidden`; it is filled with the same builder once connected (`about:blank` inherits the mirror's origin, sandbox and CSP), its document gets the same input listeners (`onFrameDoc`), and a moved host gets its content adopted into its new document. A frame placeholder that receives a `#doc` turns into a frame.
  - **Aside's Vault block.** Aside refuses every `evaluate` in a tab that holds certain frames of another site: "Page evaluation is unavailable while a tab contains values filled by Aside Vault" (main frame and every subframe; seen on MDN element pages with live samples, X home and YouTube watch). It is Aside's security control and is not worked around (no `_sendToTarget`, no CDP). The first take that gets it is `domFail('blocked')` → `dom.state unavailable blocked` → Picture with the toast "This page embeds a protected frame — showing the picture"; the phone tries HTML again when the tab shows another address. Aside throws the refusal synchronously, so every `evaluate` the frame call makes is wrapped (before, it failed the whole call and the phone waited forever). In this run, a cross-site test frame (`127.0.0.1` → `localhost`, `v-xsite.html`) was *not* refused and was mirrored through its own helper; MDN was.
  - **Aside's clip screenshots are wrong** (for the canvas/video work): `page.screenshot({clip})` and `locator.screenshot()` ignore the clip's x/y and return the viewport's top-left at the clip's size; `locator.screenshot()` also scrolls the page. Only full-viewport screenshots are usable.
  - Live (isolated bridge, REPL driver, own tabs): fixture `f1.html` (same-origin, `srcdoc`, same-site cross-origin frame, nested grandchildren): 5 frames filled, taps in all three frames and the page clicked on the laptop (82–119 ms over the WebSocket, 128–253 ms in the headless PWA), frame-window and in-frame box scroll followed with 0 echoes, 5/5 fresh snapshots equal the patched mirror; `f1-nav.html`: both frames navigating give a host `kids` op with a new `#doc`, no snapshot. The Guardian: consent frame mirrored, a tap on its "Store and/or access information" expander (id ≥ 2³²) clicked in 93 ms, 14/15 replay checks equal (the miss was the expander animating during the check). MDN `<button>` page: `dom.state unavailable blocked` 146 ms after `view.start`, first picture 163 ms after the switch.
  - Not done: cross-site frames while Aside blocks them, frames deeper than 3 or more than 16.
  - **Review fixes** (2026-12-05, `reports/F1-review.md`): a child take is untrusted JSON from the page's main world, so `dom-frames.ts` checks it before use (`checkTake`): node ids are integers in [1, 2³²), its `#doc` id is not one of its elements', ops, `kids` ids and `fh` placeholders name only nodes that frame sent (a per-frame owned set, capped at 400k), its window path is unique to it (the first frame to claim a path keeps it) and its `fh` paths are below its own. A take that fails is a failed take of that frame — never an op on a page node or another frame's. Frame takes run in the same REPL call as the page's, side by side (`Promise.all`), each on a 600 ms budget (`FRAME_TAKE_MS`), so a stuck frame cannot delay the page's result; a frame that fails (error, timeout, rejected take) 3 times in a row has its document removed from its host (`kids` op with no ids: a blank sandboxed frame of the same size, and every frame below it asked for a snapshot again), is not asked for 1 s, 2 s, 4 s, 8 s, then 10 s at most, and comes back with a snapshot. A frame below one that was not placed is not placed. Removing a host's `width`/`height`/`frameborder`/… (or setting one the mirror cannot read) removes it on the phone, and a frame placeholder keeps its latest attributes for when its document arrives. `dom.state unavailable blocked` carries the refused `url`; the "protected frame" toast shows once per tab, a retry at a new address is silent.
  - Known issue (review #6, not fixed): moving or re-adopting a frame host on the phone starts a new document there, which loses the frame window's and inner scroll positions until the laptop scrolls again; it also assumes Chrome's synchronous initial `about:blank` (Android Chrome only; Firefox untested).
- [x] **Canvas and video (F2, built 2026-12-05;** same plan, M8–M10):
  - **Hybrid, per element, in the helper** (`pictures` in `dom-helper.ts`, state version 6). Canvases and videos sent as placeholders and near the viewport (±1 screen) are looked at on each take. One the page can read back — a 2D canvas, WebGL with `preserveDrawingBuffer`, a same-origin video — goes as a JPEG data URL in the take's `px` (`{i, d, w, h}`; scaled to at most twice its box and 1024 px, q 0.65, else q 0.45 at 70 %; ≤ 96 KB per still, ≤ 256 KB per take, the rest waits). A canvas is sent when its 16×16 hash changed (one persistent hash canvas; at most 4 hashes per take, 2 of them first ones at ~40 ms, round-robin; hashed every 1.8 s once unchanged for 5 s), a video when `currentTime` moved; at most twice a second per element (the driver comes back 500 ms after a take with pictures). JPEG has no alpha: a transparent canvas is drawn over the first non-transparent background colour of its ancestors.
  - **`shot` for what cannot be read back**: `getImageData`/`toDataURL` throws (tainted canvas, cross-origin video) or the 16×16 read is all transparent (WebGL without preserve, nothing drawn yet; asked again every 3 s, tainted never). While at least 30 % of such a box is in the viewport the take names it (`{i, r: [x, y, w, h]}`, top-viewport CSS px, offsets of readable frames added) and ends with `ws: 1` and the viewport size `sv`; the frame call (`repl-driver.ts`) may then take ONE full-viewport screenshot (`__tether.shot`, q 50 at 1×) right after the take. `ShotPacer` (`dom-pics.ts`): at most one per 3 s, one per 10 s once the shot and the boxes stayed the same for 10 s, none within 1 s of phone input or while mirrored scrolling is pending or less than 1 s old; a shot identical to the last one sends nothing. The phone shows it as the box's background at `-x -y` sized `vw vh` (CSS crop, no image work on the bridge).
  - **A tainted source taints the canvas it is drawn into, for good** (found live: after the fixture's tainted canvas was hashed, every later canvas read as tainted). The hash and encode canvases are replaced after a `SecurityError`.
  - **Transport**: the hub (`storePics`) puts each still into `ResourceStore.putStill(key)` — JPEG/PNG data URL or screenshot bytes only, magic bytes re-checked, a new immutable id `S…` per version, up to 4 versions per key within a budget of 2 stills per key, older versions evicted first, 96 keys — and sends `{o:'pic', i, pic: {src: '/res/<runKey>/S…', w, h, crop?}}` ops (a take with only pictures is a patch of pic ops); a snapshot of the same document puts each placeholder's last picture on its node (`pic`). `/res` serves stills with `CSP: sandbox` and `nosniff`. Stills of frames of another origin (F1 child helpers) are read back and remapped like their ids; their boxes are not shot (their viewport is not the page's).
  - **Phone** (`dom-apply.ts`): `safePic` lets only a `/res/<key>/<id>` path and finite numbers through; the placeholder keeps its page `class`/`id`/`style`, takes the picture's size and paints it as its background (`data-tether-pic`; a video still fitted on black with a ▶ badge, a canvas still with a ⤢ badge in its top-right corner). A tap on a canvas still is a normal `dom.tap` (the helper's text check skips canvas/video); a tap in its 32 px corner, on a video or on a placeholder without a still switches to Picture as before (`boxTapAction` in `dom-input.ts`).
  - **Live** (isolated bridge, REPL driver, own tabs; `scripts/iframe-canvas-spike/check-f2.ts`): fixture `index2.html` — 2D canvas and preserve-WebGL read back at 1.98 stills/s (min gap 403–459 ms), video at 1.98/s while in view (Chrome pauses a muted autoplay video that is off screen), WebGL-without-preserve and the tainted canvas as shot crops every ~3 s, and after a window scroll of 300 px the crop's y moved by exactly 300; canvases inside the same-origin and the same-site frames read back too. Chart.js line sample: the chart renders, a tap on its legend clicks on the laptop and the first new still arrives 84 ms after the tap; in-page take p95 1 ms with pictures off, 4 ms with them (`TETHER_DOM_STATS=1`; the 4-media fixture: p95 10 ms). Headless PWA screenshots in `~/.claude/harden/aside-tether-features-20261205-1910/reports/F2-shots/`.
  - Not done: the phone check on Android (a video still updating there); DRM video (black or throws → shot/placeholder); a shot crop of a box only partly in the viewport leaves the rest of the box plain; audio stays a placeholder.
  - **F2 review fixes (2026-12-05):** a still the hub drops over its per-take budget (1 MB, the viewport shot not counted) is reported back (`refusePics`) and the helper resends it at the next take (`pr`, also to frame helpers by local id); a viewport shot over 320 KB is retaken once at q 30 / half scale in the same REPL call, and when still too big the pacer backs off for 30 s (logged once); stills are attached to nodes a patch adds (`kids` `add`) as to snapshots; the shot is decided after the REPL lane wait; stills and the bridge's pic record are dropped at a new stream, the end of the stream and the release; pic ids of a take must be below `FRAME_ID_BASE`; under memory pressure older still versions go before the latest of any key.
  - **F2 known issues (not fixed):** the shot runs inside the frame job, so input that arrives during it waits ~280 ms (up to 3 s on a timeout, once per 3 s); `doc.pics` is not pruned for removed nodes and a key evicted at 96 keys leaves its id in `doc.pics` (a snapshot rebuilt later points at a 404 until the helper resends); the viewport shot is a full-screen JPEG at a capability URL (it can include what HTML mode withholds, e.g. a revealed password — no shot is skipped for a focused password field); a video stays in `shot` mode after any encode exception, DRM video can send black stills, and animated canvases send up to ~512 KB/s with no back-off.

Later: Desktop display (scaled like `FrameCanvas`), churn/size auto-fallback tuning, CSS dedupe by hash, `blob:` inlining, and a long-poll take if polling proves too slow.

## Risks

- **Blocker — XSS into the PWA origin** (the token sits in localStorage). Mitigations: structural build plus sanitize, the iframe CSP, `CSP: sandbox` and the MIME allowlist on `/res`, and injection tests for both snapshots and patches.
- **Blocker — stale taps on recycled nodes** (virtual lists reuse elements). Mitigations: the doc id plus the attached and hit checks at execution time. Don't enable taps on virtual lists until they are tested.
- **Blocker until Phase 0 — REPL cost of multi-MB results and the iOS sandbox listener.** Mitigations: caps with `dom.state unavailable`, and the opaque-frame fallback.
- **Important — mutation storms and REPL contention:** dirty-set coalescing, the low lane, backoff, and fallback to Picture.
- **Important — layout drift:** the iframe must equal the tab viewport; v1 is Phone display only.
- **Nit:** font substitution, `:hover` not mirrored, `window.__tetherDom` visible to page JS.

## Not in scope (v1)

CDP driver, closed shadow roots, cross-site iframes (Aside blocks those tabs; F1 covers same-origin and same-site frames), smooth video (stills at ≤ 2 fps; Picture shows it live), local editing in mirrored inputs, native `<select>`, drag and drop, file inputs, selection sync, WebRTC in HTML mode, Desktop display.
