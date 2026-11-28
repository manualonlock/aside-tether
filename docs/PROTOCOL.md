# Aside Tether wire protocol v1

There is one WebSocket at `wss://<laptop>.<tailnet>.ts.net/ws` with compression off. Types live in `packages/protocol` and are the source of truth. This document explains them.

- **Text frames** carry JSON objects with a `t` discriminator.
- **Binary frames** (bridge to phone only) carry video: a 24-byte header followed by the image bytes (or one H.264 access unit).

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
| 0 | u8 | `kind` | `1` = video frame |
| 1 | u8 | `codec` | `1` jpeg, `2` webp, `3` png, `4` h264 |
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

## 3. Requests (phone to bridge, answered by `result`)

Every request has a string `id` and gets exactly one `{t:'result', id, ok:true, data}` or `{t:'result', id, ok:false, error:{code, message}}` back.

| `t` | Params | `data` |
|---|---|---|
| `view.start` | `{tabId?, viewport:{width,height,dpr,mobile}, quality?, maxFps?, join?, codec?}` | `{streamId, tabId, joined?, codec?}`. `codec` (`'jpeg'`\|`'h264'`) is what this socket receives; missing keeps the socket's current codec (`jpeg` on a new socket). `h264` on a bridge without it falls back to `jpeg`; the reply has `codec` when the request did. With `tabId` exactly that tab is streamed; if it is gone the request fails with `not_found` and no other tab is attached. Without `tabId` the laptop's active tab is streamed: the client does that only while it has no remembered tab (first pairing without `?tab=`, right after a profile switch). `join: true` marks an automatic start (reconnect, wake, driver ready, retry): while another device views a stream, this one joins it unchanged (same tab and viewport, nothing re-attached) and the reply is `joined: true` with that stream's `tabId`. Without `join` (a tab the user chose) the shared stream moves for every viewer. The viewport belongs to the device that last started the stream without `join`; when it stops viewing or disconnects, a remaining viewer's last reported size takes over. |
| `rtc.start` | `{}` | `{pcId, sdp}` (experimental, `capabilities.rtc`). Needs a viewing socket with codec `h264`. The bridge offers a send-only H.264 video track on its tailnet IPv4 only, with no STUN. H.264 over the WebSocket continues until `rtc.state live`. A second `rtc.start` replaces the peer; at most 4 per bridge. |
| `rtc.answer` | `{pcId, sdp}` | `{}`. The answer's candidates are ignored: the bridge never dials the phone, it answers the phone's own checks (peer-reflexive). Not connected 6 s later: `rtc.state closed`. |
| `rtc.stop` | `{pcId?}` | `{}`. Closes the peer; H.264 over the WebSocket resumes from a keyframe. |
| `view.codec` | `{codec:'jpeg'\|'h264'}` | `{streamId, codec}`. Switches this socket only: the shared stream keeps its `streamId`, tab and viewport, no `view.started` is sent, and the other viewers are unaffected. The next frames carry the new codec byte (H.264 starts with a `KeyFrame`; back to JPEG, the latest frame is sent at once). `h264` without bridge support fails with `unsupported`. |
| `nav` | `{action:'back'\|'forward'\|'reload'\|'stop'\|'goto', url?}` | `PageState \| null` |
| `bookmarks.list` | `{profileId?}` | `{profileId \| null, roots: BookmarkNode[]}`. Read-only: the bridge reads the profile's Chromium `Bookmarks` file and never adds, edits or removes a bookmark. Without `profileId`, the streamed profile (CDP: the last used one, `profileId: null`). `roots` are Chromium's non-empty root folders ("Bookmarks bar", "Other bookmarks", "Mobile bookmarks"); a node is `{id, title, url}` (a link) or `{id, title, children}` (a folder). Only `http(s)`/`file` links are listed, empty folders are dropped, and an unknown profile or unreadable file gives `roots: []`. |
| `tabs.list` | `{}` | `TabInfo[]` |
| `tabs.activate` | `{tabId}` | `{streamId \| null, tabId?}`. `null`: nobody is viewing, nothing was started. A socket whose stream was ended by the bridge (`view.stopped: tab_closed` / `driver_lost`) views again on the picked tab. A tab that is gone fails with `not_found`. |
| `tabs.create` | `{url?}` | `TabInfo` |
| `tabs.close` | `{tabId}` | `{}` |
| `agent.run` | `{prompt, sessionId?, profileId?, model?, effort?, speed?, skills?, tabRefs?}` | `{runId}`. Output streams as `agent.event`. `profileId`, `model` (`provider/modelId`), `effort` and `speed` apply only to new sessions. `skills` and `tabRefs` are added to the prompt as a delimited context block. A new session in another profile also switches the browser stream to that profile. |
| `agent.steer` / `agent.queue` | `{sessionId, prompt, tabRefs?}` | `{}` |
| `agent.stop` | `{sessionId}` or `{runId}` | `{}`. `runId` stops a run of this bridge, also before its session id is known (the "Starting…" state): the bridge kills that run's CLI process and stops a session id that still arrives; the run ends with `done.stopped: true`. A run that already has a session id is stopped as with `sessionId`; an unknown or finished run is a no-op. A session Stop that lands before Aside starts the turn is re-issued while the run is still alive (up to 10 s). |
| `agent.handback` | `{sessionId, note?}` | `{runId \| null}` (`null` when a running session was steered) |
| `agent.sessions` | `{profileId?, limit?, offset?}` | `{items: AgentSessionSummary[], hasMore}`. Each item includes `profileId`, `model`, `anchorTargetId` and `source`. Newest first, 30 per page by default. |
| `agent.history` | `{sessionId, before?, limit?}` | `{turns: HistoryTurn[], hasMore}`, newest last, 8 per page. Each turn has the user message, tab attachments, the agent's notes, the step count, the answer (Markdown) and `images` (paths for `/media`). Page backwards with `before` set to the first turn's `index`. |
| `agent.options` | `{}` | `{profiles, browserProfileId, defaultProfileId, models, defaultModel, skills}` |
| `browser.profile` | `{profileId}` | `{profileId}`. Restarts the REPL driver on that profile; the stream ends with `driver_lost` and restarts. |
| `agent.inspect` | `{sessionId}` | `{session, answer}` |

Error codes: `bad_request`, `unauthorized`, `not_found`, `unsupported`, `driver_unavailable`, `agent_failed`, `timeout`, `internal`.

## 4. Fire-and-forget (phone to bridge)

| `t` | Fields | Notes |
|---|---|---|
| `hello` | `protocol, token, clientVersion` | Must be the first message |
| `ping` | `ts` | |
| `view.resize` | `viewport` | Debounced 300 ms on the client. Starts a new `streamId`. Applied only from the device that owns the viewport; another viewer's size is kept for when the viewport is handed to it. |
| `view.stop` | | Sent when the app goes to the background |
| `frame.ack` | `streamId, seq` | |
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
| `view.started` | `streamId, tabId, viewport, byOther?` — `byOther: true`: another device moved the shared stream to this tab |
| `view.stopped` | `streamId, reason:'client'\|'tab_closed'\|'driver_lost'\|'replaced'` |
| `tabs.state` | `tabs: TabInfo[]` |
| `page.state` | `page: {tabId, url, title, loading, canGoBack, canGoForward}` |
| `dialog.open` / `dialog.closed` | `dialog: {id, type, message, defaultPrompt?, url}` / `dialogId`. The snapshot after `welcome` lists the dialogs that are still open; a client replaces its list with it. `dialog.closed` is also sent when the stream ends (`tab_closed`, `driver_lost`) and when any client answered the dialog. |
| `agent.event` | `event: {runId, sessionId?, seq, ts, kind:'started'\|'session'\|'log'\|'answer'\|'done'\|'error', text?, exitCode?, stopped?, meta?}`. On `started`, `text` is the prompt as the user typed it and `meta` holds the run options. On `done`, `stopped: true` marks a user-stopped or interrupted run. |
| `agent.state` | `runningSessionIds: string[], activeRunIds: string[]`. `runningSessionIds` is the union of Aside sessions with `status = 'running'` and live runs in this bridge that already have a `sessionId`; `activeRunIds` are run ids whose CLI child is alive in this bridge. Sent in the connect snapshot (after replayed `agent.event`s) and whenever either set changes. |
| `error` | `error: {code, message}` (not fatal) |
| `rtc.ice` | `pcId, candidate: {candidate, sdpMid?, sdpMLineIndex?}`: a bridge candidate found after the offer. There is no message the other way. |
| `rtc.state` | `pcId, state:'live'\|'closed', reason?`. `live`: video goes over the track only (no binary frames for this socket). `closed`: back on the WebSocket, from a keyframe; sent for failures, timeouts, `view.stop`, a codec change and socket close. |
| `rtc.stream` | `pcId, streamId, rtpTs, captureTs`: sent before the first track frame of each stream. Frames whose `rtpTimestamp` (from `requestVideoFrameCallback`, 32-bit wrap) is at or after `rtpTs` belong to `streamId`; the client gates input on it like the frame header's `streamId`. `captureTs` is the capture time of the frame at `rtpTs`; the clock runs at 90 kHz. |

The REPL driver reports `capabilities.dialogs: false` because Aside handles page dialogs before they reach the phone, dismissing alerts and accepting confirms.

## 6. Session images over HTTP

`GET /media/<sessionId>/<tmp|artifacts>/<file>` with the header `Authorization: Bearer <token>`. The token goes in the header, never in the URL. The bridge serves only files inside that session's folders whose first bytes show they are PNG, JPEG, WebP or GIF, up to 15 MB. Anything else returns 401 or 404. The client turns the response into a `blob:` URL. Answers that embed `![alt](/…/sessions/<date>_<id>/tmp/x.png)` render those images inline through the same route.

## 7. Versioning

`PROTOCOL_VERSION` is increased for any breaking change. New optional fields and new message types are allowed within the same version. Unknown `t` values must be ignored. The `rtc.*` messages (bridge started with `--rtc`) were added within v1.
