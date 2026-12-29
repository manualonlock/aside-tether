# Aside Tether wire protocol v1

There is one WebSocket at `wss://<laptop>.<tailnet>.ts.net/ws` with compression off. Types live in `packages/protocol` and are the source of truth. This document explains them.

- **Text frames** carry JSON objects with a `t` discriminator.
- **Binary frames** (bridge to phone only) carry video: a 24-byte header followed by the image bytes (or one H.264 access unit). In HTML mode (M16) they carry DOM batches instead, with the same header.

## 1. Session lifecycle

```
phone                                   bridge
  │── upgrade /ws ─────────────────────►│  Origin == Host?  Tailscale user allowed?  (else HTTP 403)
  │── {t:'hello', protocol:1, token} ──►│  within 5 s, else close 4003
  │◄─ {t:'welcome', capabilities, user} ┤  bad token → close 4001, protocol mismatch → 4002
  │◄─ driver.state, tabs.state, page.state, dialog.open*, agent.event*, agent.state (snapshot/replay)
  │── {t:'view.start', id, viewport} ──►│
  │◄─ {t:'result', id, ok, data:{streamId, tabId}}
  │◄─ {t:'view.started', streamId, …}   │
  │◄═ binary frames (streamId, seq) ════│
  │── {t:'frame.ack', streamId, seq} ──►│  after paint; cumulative
  │── input.* ─────────────────────────►│
  │── {t:'ping', ts} every 10 s ───────►│◄─ {t:'pong', ts, serverTs}  (no traffic for 25 s → reconnect)
```

| Close code | Meaning | Client action |
|---|---|---|
| 4001 | Unauthorized (bad token or no `hello` first) | Clear the token and show the pairing screen |
| 4002 | Protocol mismatch | Show an "update app" message |
| 4003 | `hello` timeout | Reconnect |
| 4004 | Bad message (invalid JSON, binary from the client) | Reconnect and report it |
| 4005 | Bridge shutting down | Reconnect with backoff |

## 2. Binary video frame

Little-endian.

| Offset | Type | Field | Notes |
|---:|---|---|---|
| 0 | u8 | `kind` | `1` video frame, `2` DOM snapshot, `3` DOM patch |
| 1 | u8 | `codec` | `1` jpeg, `2` webp, `3` png, `4` h264; `0` for DOM kinds |
| 2 | u16 | `streamId` | Changes on every `view.start`, tab switch or resize. Drop frames from older streams. |
| 4 | u32 | `seq` | Per-stream counter, echoed in `frame.ack` |
| 8 | u16 | `viewportWidth` | Remote CSS viewport the frame shows |
| 10 | u16 | `viewportHeight` | |
| 12 | u16 | `flags` | bit0 `StreamStart` = first frame of a new stream; bit1 `KeyFrame` = H.264 IDR with SPS/PPS in front |
| 14 | u16 | reserved | 0 |
| 16 | f64 | `captureTs` | Bridge wall clock in ms, used for the latency readout |
| 24 | … | payload | Raw image bytes, no base64. H.264: one Annex B access unit (start-code prefixed NAL units, baseline profile) |

**H.264** (`capabilities.codecs` lists `h264`; the bridge needs `TETHER_H264=1` and ffmpeg with libx264). A socket that asked for it receives access units instead of JPEG frames. Each unit is encoded from one captured frame and keeps that frame's `streamId`, `seq`, viewport and `captureTs`, so input mapping and acks work as for JPEG. Every new stream starts with a `KeyFrame`. A decoder can start only at a `KeyFrame`: the bridge sends nothing else to a socket until it has one, and whenever a delta frame does not fit the window it drops that frame and every delta after it until the next `KeyFrame` (it restarts the encoder for one, at most once a second). Seqs can therefore skip.

**Flow control.** The bridge keeps at most 2 unacked frames per socket (3 for a socket on H.264, whose frames are much smaller). While the window is full, only the newest frame is kept and older ones are dropped. `frame.ack {streamId, seq}` acknowledges every seq up to and including `seq`. Send it after the frame is painted.

**HTML mode (M16)** (`capabilities.dom`; bridge started with `--dom`, REPL driver only). A socket in mode `dom` receives no pictures. It receives DOM batches: the payload is `gzip(JSON)` of a `DomSnapshot` (kind `2`, `KeyFrame` flag set, the whole document) or a `DomPatch` (kind `3`, `{doc, ops}`, applies on top of the batch just before it). `seq` counts every batch of the stream; `viewportWidth`/`viewportHeight` are the tab viewport the mirror must be laid out at. Batches are keyed like H.264: at most 4 unacked per socket, and a patch that does not fit drops the chain until the next snapshot (the bridge asks for one at once, at most once a second). Ack with `dom.ack {streamId, seq}` after applying. A patch whose `doc` is not the snapshot's, or whose seq is not the last one + 1, means the chain is broken: send `view.mode {mode:'dom'}` to get a fresh snapshot.

Node shapes (`DomNode`, `DomSnapshot`, `DomOp`, `DomPatch` in `packages/protocol`): `{i, n, a?, v?, c?, box?, p?}`, where `n` is the tag (`svg:`/`math:` prefix for those namespaces), `#t` for text, `#shadow` for an open shadow root (the first entry of its host's `c`), or `#doc` for a frame's document (the only child of its `iframe`/`frame` host; `v` is its adopted CSS, `c` its `<html>`, `u`/`b` its URL and base). `box: [w, h]` replaces canvas, video, audio, object, embed and frames whose document is not mirrored with a placeholder; a later `kids` op that adds a `#doc` to such a frame placeholder turns it into a frame. Frames are mirrored when the page can read them (same origin, `srcdoc`, `about:blank`; at most 16, 3 deep) or when they are of the same site (their own helper; their node ids are `key·2³² + id`, `FRAME_ID_BASE` in the protocol package). The phone builds a frame host as its own `<iframe sandbox="allow-same-origin">` with no `src`/`srcdoc` and fills its document with the same builder; a host keeps only `class`, `id`, `style`, `width`, `height`, `title`, `frameborder` and `data-tether-hidden`. A `scroll` op or a `dom.scroll` naming a `#doc` id is that frame's window; taps on nodes inside frames are plain `dom.tap`s. Ops: `kids` (the parent's children are now exactly `ids`; `add` holds subtrees the phone does not have yet), `attr`, `text`, `css` (a `style` element or a `#shadow`'s adopted CSS), `styles` (the document's adopted stylesheets), `scroll` (`i: 0` = window, otherwise an element; a snapshot carries element positions away from 0,0 in `scrolls`) `prop` (`{value?, checked?, selected?, focus?}`: form state that has no attribute, and the element focused on the laptop) and `pic` (`{o:'pic', i, pic: DomPic | null}`, F2: a canvas or video placeholder's new still; a snapshot carries the current one as the node's `pic`). `DomPic = {src, w, h, crop?}`: `src` is always a `/res/<runKey>/<id>` URL (a new immutable id per version; the bridge keeps the last 2 versions per element), `w`/`h` the element's CSS box. Without `crop` the still is the element's own pixels, read in the page (a 2D canvas, WebGL with `preserveDrawingBuffer`, a same-origin video; JPEG, at most twice the box and 1024 px, ≤ 96 KB, at most 2 per second per element, only when its 16×16 hash changed or the video played on). With `crop: [x, y, vw, vh]` it is a screenshot of the laptop's whole viewport (`vw`×`vh` CSS px) in which the box started at `x`, `y`, shown as the box's background at `-x -y` sized `vw vh`: for what the page cannot read back (WebGL without `preserveDrawingBuffer`, tainted canvases, cross-origin video). Those shots are full-viewport because Aside's `page.screenshot({clip})` and `locator.screenshot()` ignore the clip's x/y; the bridge takes at most one per 3 s (one per 10 s once nothing changed for 10 s), none within 1 s of phone input or while mirrored scrolling is pending. The phone accepts `src` only as a `/res/…` path and `crop` only as numbers; the bridge accepts only JPEG/PNG data URLs from the page, checks their magic bytes and serves stills as `image/jpeg`/`image/png` with `Content-Security-Policy: sandbox` and `nosniff`. Scripts, `on*` attributes, `<noscript>`, hidden inputs and password values are never sent, and every URL is a `/res/…` capability URL (§7), a `data:` URL or a `#fragment`. The phone still sanitises everything and renders it in a `sandbox="allow-same-origin"` frame without scripts and with a deny-by-default CSP.

Interaction (§4): the frame runs no script, so the PWA listens on it. A tap sends `dom.tap` with the mirrored node and where on its box; the bridge clicks it with trusted mouse input after checking, right before the click, that the document is the one tapped, the node is still on the page as the phone showed it (`text`, the node's first 40 characters as `domTextKey` reads them, catches a node a virtual list reused), and that a click at that point reaches the node (nothing covers it). It answers `dom.tapped`. A tap on a field opens the phone keyboard; `input.text`/`input.key` type on the laptop as before and the values come back as `prop` ops (the mirror's fields stay `readonly`). Scrolling is native in the mirror and the laptop follows with `dom.scroll` (absolute positions, latest wins); the bridge records what the phone asked for, so it does not echo it back, and the phone holds the laptop's scroll positions back for 500 ms after a local touch or scroll.

## 3. Requests (phone to bridge, answered by `result`)

Every request has a string `id` and gets exactly one `{t:'result', id, ok:true, data}` or `{t:'result', id, ok:false, error:{code, message}}` back. No request has a parameter of its own called `id` (the envelope's would overwrite it): routines use `routineId`.

| `t` | Params | `data` |
|---|---|---|
| `view.start` | `{tabId?, viewport:{width,height,dpr,mobile}, quality?, maxFps?, join?, rejoin?, codec?, mode?}` | `{streamId, tabId, joined?, codec?, mode?}`. `mode` (`'frames'`\|`'dom'`) picks pictures or the DOM mirror (missing: the socket's current mode, `frames` on a new socket); `dom` without `capabilities.dom` falls back to `frames`, and the reply has `mode` when the request did. `codec` (`'jpeg'`\|`'h264'`) is what this socket receives; missing keeps the socket's current codec (`jpeg` on a new socket). `h264` on a bridge without it falls back to `jpeg`; the reply has `codec` when the request did. With `tabId` exactly that tab is streamed; if it is gone the request fails with `not_found` and no other tab is attached. Without `tabId` the laptop's active tab is streamed: the client does that only while it has no remembered tab (first pairing without `?tab=`, right after a profile switch). `join: true` marks an automatic start (reconnect, wake, driver ready, retry): while another device views a stream, this one joins it (same tab, nothing re-attached) and the reply is `joined: true` with that stream's `tabId`. Without `join` (a tab the user chose) the shared stream moves for every viewer. **Shared viewport (the latest phone decides).** The viewport (size, `dpr` = Sharp/Fast, `desktop` = Display) belongs to the device that last started or joined the stream, or last sent `view.resize` with `take: true`. A joiner whose viewport differs from the stream's resizes it: one viewport change on the same tab, a new `streamId`, and `view.started` with the new viewport to every viewer (the joiner included; the reply carries that `streamId`). With an equal viewport nothing restarts and the joiner still becomes the owner. If the viewport change fails, the joiner joins the stream as it is and the owner stays. A `join` that had to wait for another start in flight joins what that start made, as it is. So does a `join` with `rejoin: true`: the client sets it on the automatic starts of a page that already viewed a stream (reconnect, wake, retry), which are nobody's choice. The one exception: after a Display or Sharp tap made while the page viewed no stream (reconnecting, a closed tab, a start not answered yet) its next start carries no `rejoin`, and its first `view.started` after the tap is followed by a `view.resize` with `take: true`, so the tap reaches the stream whichever start was answered. A `rejoin` start never resizes the stream, never takes the viewport from its owner and sends `view.started` only to the device that rejoins; with nobody else viewing it starts a stream at its own viewport as usual. A `join` without `rejoin` (a page that just loaded, or a client from before the field) is the latest phone. When the owner stops viewing or disconnects, a remaining viewer becomes the owner: the stream keeps its `dpr` and `desktop` and takes that viewer's last reported size (a new `streamId` only when the size differs). |
| `rtc.start` | `{}` | `{pcId, sdp}` (`capabilities.rtc`). Needs a viewing socket with codec `h264`. The bridge offers a send-only H.264 video track on its tailnet IPv4 only, with no STUN. H.264 over the WebSocket continues until `rtc.state live`. A second `rtc.start` replaces the peer; at most 4 per bridge. |
| `rtc.answer` | `{pcId, sdp}` | `{}`. The answer's candidates are ignored: the bridge never dials the phone, it answers the phone's own checks (peer-reflexive). Not connected 6 s later: `rtc.state closed`. |
| `rtc.stop` | `{pcId?}` | `{}`. Closes the peer; H.264 over the WebSocket resumes from a keyframe. |
| `view.codec` | `{codec:'jpeg'\|'h264'}` | `{streamId, codec}`. Switches this socket only: the shared stream keeps its `streamId`, tab and viewport, no `view.started` is sent, and the other viewers are unaffected. The next frames carry the new codec byte (H.264 starts with a `KeyFrame`; back to JPEG, the latest frame is sent at once). `h264` without bridge support fails with `unsupported`. |
| `view.mode` | `{mode:'frames'\|'dom'}` | `{streamId, mode}`. Switches this socket only. A viewing socket gets `view.started` again (same `streamId`), then the latest picture or a `DomSnapshot`. `dom` on a socket that mirrors already asks for a fresh snapshot. `dom` without `capabilities.dom` fails with `unsupported`. |
| `nav` | `{action:'back'\|'forward'\|'reload'\|'stop'\|'goto', url?}` | `PageState \| null`. REPL driver: `goto` and `reload` answer after about a second at the latest. A page still on its way is reported with `loading: true` (possibly still the old `url`), and `page.state` follows when it arrives. A failure in that first second is an `internal` error in plain words ("Couldn't open example.com: name not resolved"); a later one shows as the browser's own error page. `stop` cannot cancel a navigation the server has not answered yet. |
| `bookmarks.list` | `{profileId?}` | `{profileId \| null, roots: BookmarkNode[]}`. Read-only: the bridge reads the profile's Chromium `Bookmarks` file and never adds, edits or removes a bookmark. Without `profileId`, the streamed profile (CDP: the last used one, `profileId: null`). `roots` are Chromium's non-empty root folders ("Bookmarks bar", "Other bookmarks", "Mobile bookmarks"); a node is `{id, title, url}` (a link) or `{id, title, children}` (a folder). Only `http(s)`/`file` links are listed, empty folders are dropped, and an unknown profile or unreadable file gives `roots: []`. |
| `tabs.list` | `{}` | `TabInfo[]` |
| `tabs.activate` | `{tabId}` | `{streamId \| null, tabId?}`. `null`: nobody is viewing, nothing was started. A socket whose stream was ended by the bridge (`view.stopped: tab_closed` / `driver_lost`) views again on the picked tab. A tab that is gone fails with `not_found`. |
| `tabs.create` | `{url?}` | `TabInfo` |
| `tabs.close` | `{tabId}` | `{}` |
| `agent.run` | `{prompt, sessionId?, profileId?, model?, effort?, speed?, skills?, tabRefs?, uploads?, continueFrom?}` | `{runId}`. `uploads` are ids from `POST /upload` (section 6a). Output streams as `agent.event`. `profileId`, `model` (`provider/modelId`), `effort` and `speed` apply only to new sessions. `skills` and `tabRefs` are added to the prompt as a delimited context block. A new session in another profile also switches the browser stream to that profile. `continueFrom` (new sessions only): a session to carry on; its latest turns (at most 20, about 24,000 characters) go into the context block. The phone uses it to move a chat to another model, which `aside session resume` cannot do. `not_found` when that conversation cannot be read. |
| `agent.steer` | `{sessionId, prompt, tabRefs?, uploads?}` | `{}` |
| `agent.queue` | `{sessionId, prompt, tabRefs?, uploads?}` | `{queuedId}`. The bridge keeps the message and sends it with `aside session resume` once the session's run ended, one message per run, also with no phone connected. At most 20 per session; `agent_failed` when the session is not running. |
| `agent.queueSend` | `{queuedId}` | `{runId \| null}`. Sends a queued message now: a running session is steered with it (`null`), an idle one resumed. `not_found`: it was already sent or removed. If Aside refuses it, it goes back to its place with `held: 'unsent'`. |
| `agent.queueRemove` | `{queuedId}` | `{}`, also when it is gone already |
| `agent.stop` | `{sessionId}` or `{runId}` | `{}`. `runId` stops a run of this bridge, also before its session id is known (the "Starting…" state): the bridge kills that run's CLI process and stops a session id that still arrives; the run ends with `done.stopped: true`. A run that already has a session id is stopped as with `sessionId`; an unknown or finished run is a no-op. A session Stop that lands before Aside starts the turn is re-issued while the run is still alive (up to 10 s). |
| `agent.handback` | `{sessionId, note?}` | `{runId \| null}` (`null` when a running session was steered) |
| `agent.sessions` | `{profileId?, limit?, offset?}` | `{items: AgentSessionSummary[], hasMore}`. Each item includes `profileId`, `model`, `anchorTargetId`, `source` and, for a session a routine started, `routine: {id, name, source: 'tether'|'aside'}` (the "Routine · name" chip). Newest first, 30 per page by default. |
| `agent.history` | `{sessionId, before?, limit?}` | `{turns: HistoryTurn[], hasMore}`, newest last, 8 per page. Each turn has the user message, tab attachments, the agent's notes, the step count, the answer (Markdown) and `images` (paths for `/media`). Page backwards with `before` set to the first turn's `index`. |
| `agent.options` | `{}` | `{profiles, browserProfileId, defaultProfileId, models, defaultModel, skills}` |
| `browser.profile` | `{profileId}` | `{profileId}`. Restarts the REPL driver on that profile; the stream ends with `driver_lost` and restarts. |
| `agent.inspect` | `{sessionId}` | `{session, answer}` |
| `routines.list` | `{}` | `{tether: RoutineSummary[], aside: AsideRoutineSummary[]}` (M17) |
| `routines.get` | `{routineId, source: 'tether'\|'aside'}` | `{routine, runs}`, runs newest first (≤ 50) |
| `routines.save` | `RoutineDraft & {routineId?, updatedAt?}` | `{routine}`. Name 1–80, prompt 1–10k, every ≥ 5 min, weekly ≥ 1 day, once in the future; a new routine starts switched on. `updatedAt`: the routine's `updatedAt` as the editor loaded it; when the routine was saved since, the save fails with `conflict` and changes nothing |
| `routines.delete` | `{routineId}` | `{}`. A live run of the routine is stopped first |
| `routines.toggle` | `{routineId, enabled}` | `{routine}`; switching on a `once` whose time passed fails with `bad_request`. Switching on also clears `pausedReason` (set when three scheduled runs failed in a row) |
| `routines.run` | `{routineId}` | `{runId}` (an `agent.event` run); `agent_failed` while the routine runs. Stop it with `agent.stop {runId}` |

Error codes: `bad_request`, `unauthorized`, `not_found`, `unsupported`, `driver_unavailable`, `agent_failed`, `conflict`, `timeout`, `internal`.

## 4. Fire-and-forget (phone to bridge)

| `t` | Fields | Notes |
|---|---|---|
| `hello` | `protocol, token, clientVersion` | Must be the first message |
| `ping` | `ts` | |
| `view.resize` | `viewport, take?` | `take: true`: the user tapped Display or Sharp. Applied from any viewer, for every viewer: a new `streamId` and `view.started` with the new viewport to all, and the sender owns the viewport from then on (a viewport equal to the stream's starts no new stream; the ownership still moves). `take: false`: a layout change (rotation, keyboard, browser chrome), debounced 300 ms on the client. Applied only from the device that owns the viewport (a new `streamId`), or from any viewer when the owner stopped acking frames; another viewer's size is kept for when the viewport is handed to it. Without `take` (a client from before the field): as `take: false`, except that a change of the sender's own `desktop` flag is taken as its Display tap. |
| `view.stop` | | Sent when the app goes to the background |
| `frame.ack` | `streamId, seq` | |
| `dom.ack` | `streamId, seq` | HTML mode: after a DOM batch was applied; cumulative |
| `dom.tap` | `streamId, doc, node, fx, fy, text?, tap?` | HTML mode: a tap on mirrored element `node` of document `doc`, at `fx, fy` (fractions 0..1 of its box). `text`: its `domTextKey` on the phone; a node whose laptop text differs is not clicked. `tap`: the phone's id for this tap (a non-negative integer). Always answered by `dom.tapped`. |
| `dom.scroll` | `streamId, doc, node, x, y` | HTML mode: the phone scrolled the window (`node: 0`) or element `node` to `x, y` CSS px. Throttled to 50 ms per node; latest wins. |
| `input.touch` | `streamId, phase:'start'\|'move'\|'end'\|'cancel', points:[{id,x,y}]` | x and y are **normalised 0..1 to the painted frame**. Moves are throttled to 33 ms. |
| `input.scroll` | `streamId, x, y, dx, dy` | dx and dy are fractions of the frame size. Coalesced every 50 ms. |
| `input.text` | `streamId?, text` | Committed IME text (Cyrillic, emoji), up to 10 KB |
| `input.key` | `streamId?, key, modifiers?` | `Enter`, `Backspace`, `Delete`, `Tab`, `Escape`, arrows, `Home`, `End`, `PageUp`, `PageDown`. Modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift. |
| `dialog.respond` | `dialogId, accept, promptText?` | |

Send the painted frame's `streamId` with every input event. The bridge ignores input with a missing or stale stream ID and pauses input during tab and viewport changes until the new stream has a frame. Text and keys carry no coordinates, so they stay valid across a same-tab viewport change (e.g. the phone keyboard resizing the stage): the bridge accepts any stream ID since the last tab attach (`view.start`/`tabs.activate` to another tab) once that tab has a frame, and pauses them only while such an attach is in flight.

When `capabilities.touch` is `false` (REPL driver), the client sends a tap as `start` followed by `end` on release, and a drag as `input.scroll`.

## 5. Bridge to phone pushes

| `t` | Fields |
|---|---|
| `welcome` | `protocol, serverVersion, capabilities, user`. `capabilities.codecs` lists the codecs `view.start`/`view.codec` accept (`['jpeg']` or `['jpeg','h264']`; missing on older bridges = `['jpeg']`). |
| `driver.state` | `driver:'cdp'\|'repl'\|null, status:'connecting'\|'ready'\|'down', detail?, capabilities, profileId` |
| `agent.skills` | `skills: SkillInfo[]`, pushed when Aside's skill folders change |
| `routines.changed` | nothing else: a Tether routine or one of its runs changed; refetch what is on screen |
| `view.started` | `streamId, tabId, viewport, byOther?` — `byOther: true`: another device moved the shared stream to this tab. `viewport` is the stream's: its `desktop` and `dpr` are the Display and Sharp every viewer gets. A viewer shows them as its own setting while it views (without saving them), and reports them in its later `view.resize`. |
| `view.stopped` | `streamId, reason:'client'\|'tab_closed'\|'driver_lost'\|'replaced'` |
| `tabs.state` | `tabs: TabInfo[]` |
| `page.state` | `page: {tabId, url, title, loading, canGoBack, canGoForward}` |
| `dialog.open` / `dialog.closed` | `dialog: {id, type, message, defaultPrompt?, url}` / `dialogId`. The snapshot after `welcome` lists the dialogs that are still open; a client replaces its list with it. `dialog.closed` is also sent when the stream ends (`tab_closed`, `driver_lost`) and when any client answered the dialog. |
| `agent.event` | `event: {runId, sessionId?, seq, ts, kind:'started'\|'session'\|'log'\|'answer'\|'done'\|'error', text?, exitCode?, stopped?, meta?}`. On `started`, `text` is the prompt as the user typed it and `meta` holds the run options. On `done`, `stopped: true` marks a user-stopped or interrupted run. |
| `agent.state` | `runningSessionIds: string[], activeRunIds: string[]`. `runningSessionIds` is the union of Aside sessions with `status = 'running'` and live runs in this bridge that already have a `sessionId`; `activeRunIds` are run ids whose CLI child is alive in this bridge. Sent in the connect snapshot (after replayed `agent.event`s) and whenever either set changes. |
| `agent.queued` | `items: {id, sessionId, text, at, held?}[]`: every queued message, in sending order. Sent in the connect snapshot and on every change. `held` means it waits for the user: `stopped` / `failed` (how the run it waited for ended), `restart` (the bridge restarted), `unsent` (Aside did not confirm it). Any later message to the session, or a Send now, lets the rest follow by themselves again. |
| `error` | `error: {code, message}` (not fatal) |
| `dom.state` | `streamId, status:'live'\|'unavailable', reason?:'too_large'\|'churn'\|'timeout'\|'error'\|'blocked'`. HTML mode. `live`: the first snapshot of this stream follows. `unavailable`: this tab cannot be mirrored (a snapshot over 512 KiB gzip, patches over 128 KiB three times in 10 s, three takes in a row that timed out or failed, or `blocked` at the first take Aside refuses: "Page evaluation is unavailable while a tab contains values filled by Aside Vault", which it reports for tabs holding certain frames of another site, e.g. MDN's live samples, X, YouTube watch pages; the phone tries HTML again when the tab shows another address); the bridge stops its DOM batches for the socket, and the phone switches to pictures with `view.mode {mode:'frames'}`. |
| `dom.tapped` | `streamId, ok, reason?:'stale'\|'gone'\|'changed'\|'covered'\|'busy', tap?`. HTML mode: what became of this socket's `dom.tap`. `tap`: the id that tap carried, when it had one (answers do not come in tap order, so the phone closes its keyboard only for the refusal of the tap that opened it). `stale`: another stream, tab or document; `gone`: the node left the page; `changed`: its text is not what the phone showed; `covered`: at that point the laptop shows something else (an overlay, an extension's pop-up); `busy`: a dialog is open or the page did not answer. |
| `rtc.ice` | `pcId, candidate: {candidate, sdpMid?, sdpMLineIndex?}`: a bridge candidate found after the offer. There is no message the other way. |
| `rtc.state` | `pcId, state:'live'\|'closed', reason?`. `live`: video goes over the track only (no binary frames for this socket). `closed`: back on the WebSocket, from a keyframe; sent for failures, timeouts, `view.stop`, a codec change and socket close. |
| `rtc.stream` | `pcId, streamId, rtpTs, captureTs`: sent before the first track frame of each stream. Frames whose `rtpTimestamp` (from `requestVideoFrameCallback`, 32-bit wrap) is at or after `rtpTs` belong to `streamId`; the client gates input on it like the frame header's `streamId`. `captureTs` is the capture time of the frame at `rtpTs`; the clock runs at 90 kHz. |

The REPL driver reports `capabilities.dialogs: false` because Aside handles page dialogs before they reach the phone, dismissing alerts and accepting confirms.

## 6. Session images over HTTP

`GET /media/<sessionId>/<tmp|artifacts>/<file>` with the header `Authorization: Bearer <token>`. The token goes in the header, never in the URL. The bridge serves only files inside that session's folders whose first bytes show they are PNG, JPEG, WebP or GIF, up to 15 MB. Anything else returns 401 or 404. The client turns the response into a `blob:` URL. Answers that embed `![alt](/…/sessions/<date>_<id>/tmp/x.png)` render those images inline through the same route.

## 6a. File uploads for agent messages

`POST /upload` with `Authorization: Bearer <token>`, the raw file as the body, `Content-Type` and `X-File-Name` (URI-encoded) returns `UploadInfo` `{id, name, size, mime}`; 50 MB per file, at most 10 per message. Name the ids in `uploads` of `agent.run`, `agent.steer` or `agent.queue`. The bridge copies the files into the session's own `attachments/` folder (where Aside's desktop app keeps attachments, so the agent reads them without a permission prompt) and lists them in the prompt's `[Context from Aside Tether]` block with path, type and size. A follow-up's files are copied before the CLI call; a new session's once Aside has named the session and created its folder (the prompt names `./attachments/<name>`). The run's `started` event carries them in `meta.files`. `DELETE /upload/<id>` drops a file the phone removed before sending; unsent uploads expire after an hour.

## 7. Mirror resources over HTTP (HTML mode)

`GET /res/<runKey>/<id>`: an image, font or stylesheet of the mirrored page. The bridge mints these paths when it rewrites a DOM batch: every absolute URL (attributes, `srcset`, CSS `url()` and `@import`, resolved against the document or the stylesheet) is registered and replaced. Only registered ids are served, so this is not an open proxy. The `runKey` is random per bridge run and only ever sent to authenticated sockets; it replaces the Bearer token, which an `<img>` cannot send. A URL that Node and the browser's cookies cannot get (401/403: a service worker or page script adds the token) and every `blob:` image are read by the streamed tab itself. Tailnet identity (`Tailscale-User-Login` allowlist, Origin) is still checked.

The bridge fetches with Node first (the page's Referer, http(s) only, private, loopback, link-local and tailnet addresses refused when connecting and after every redirect, at most 6 at a time per host). After a 401, 403, 429 or a redirect to a login page it asks the browser's own `fetch()` (the profile's cookies). Only images, fonts and CSS are served (generic types are sniffed); stylesheets are rewritten against their own URL. Responses carry `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. Unknown or forgotten ids and wrong keys answer 404, refused destinations 403, other types 415 and upstream failures 502.

## 8. Versioning

`PROTOCOL_VERSION` is increased for any breaking change. New optional fields and new message types are allowed within the same version. Unknown `t` values must be ignored, and so must binary frames of an unknown `kind`. The `rtc.*` messages (bridge started with `--rtc`) and HTML mode (`view.mode`, `dom.*`, binary kinds 2 and 3, `/res`; bridge started with `--dom`) were added within v1.
