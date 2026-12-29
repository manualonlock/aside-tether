# Aside Tether: architecture and stack

## Decision

| Layer | Choice | Why |
|---|---|---|
| Bridge | **Node 24+ / TypeScript**, run directly with Node's built-in type stripping (no build step); one runtime dependency, `ws` | Same language as the client, so `@aside-tether/protocol` types are shared and checked on both sides. CDP and MCP are JSON over sockets/stdio, which Node handles well. Go would be faster to start up, but here latency comes from capture and the network, not the runtime. |
| Client | **PWA: Vite + Preact + TypeScript**, `<canvas>` renderer | ~13 KB gzipped, no app store, installs to the home screen over Tailscale HTTPS. `createImageBitmap` decodes JPEG off the main thread. A native Android app (SurfaceView/MediaCodec) only pays off with the WebRTC upgrade (milestone 4). |
| Transport | **One WebSocket**: binary video frames plus JSON control and chat, `perMessageDeflate` off | One connection to keep alive, reconnect and authenticate. JPEG doesn't compress further, and deflate only adds latency. |
| Network | **Tailscale Serve** in front of a loopback-only bridge | Gives tailnet-only HTTPS (needed to install the PWA and for the service worker), a `Tailscale-User-Login` identity header, and no open LAN port. |
| Shared code | `packages/protocol`: message types plus the 24-byte binary frame codec | A single source of truth, with a unit test that round-trips the frame header. |

## What we found on this machine (2026-11-26)

The brief assumes Aside exposes CDP on `127.0.0.1:9222`. It doesn't by default:

- Nothing listens on 9222, and there is no `DevToolsActivePort` file.
- Aside's own loopback port needs an internal `Authorization` header, so we don't touch it.
- The `aside repl` sandbox has no `newCDPSession` and no `chrome.debugger`.

So the bridge has a **pluggable `BrowserDriver`**, chosen at startup with `--driver` / `TETHER_DRIVER` (default `repl`). With the REPL driver, `--frames=cdp` / `TETHER_FRAMES=cdp` takes only the frames from a CDP screencast (`CdpFrames`), over the connection Aside opens when "Allow remote debugging for this browser instance" is on in `aside://inspect/#remote-debugging`. That setting serves no `/json/version`, so the raw `CdpDriver` below cannot use it.

| | `CdpDriver` (preferred) | `ReplDriver` (works today) |
|---|---|---|
| Needs | Aside started with `--remote-debugging-port=9222` | Only the stock `aside` CLI (`aside mcp` over stdio) |
| Frames | `Page.startScreencast` push, acked to Chromium right away | `page.screenshot({type:'jpeg'})` pull, base64 sent as REPL text (no temp files) |
| Measured | not measured yet (Chromium caps it at 60 Hz, `everyNthFrame` sets the pacing) | **14.6 fps, ~81 KB/frame** at 390×700@2x, one `aside mcp` call per frame (~65–75 ms) |
| Input | `Input.dispatchTouchEvent` (real touch, native scrolling and pinch), `insertText`, `dispatchKeyEvent` | Mouse emulation: tap becomes a click, drag becomes `mouse.wheel`, plus `keyboard.insertText` and `press` |
| Mobile emulation | `Emulation.setDeviceMetricsOverride` (mobile UA layout, dpr, touch) | `setViewportSize` only, which is enough for responsive layouts |
| Dialogs | `Page.javascriptDialogOpening` | Aside dismisses alerts and accepts confirms without showing them on the phone. |

To try CDP: quit Aside, then run `open -a Aside --args --remote-debugging-port=9222` and check `curl -s 127.0.0.1:9222/json/version`. Recent Chromium ignores this flag for the browser's default profile directory. Whether Aside counts as that hasn't been tested, because testing means restarting the browser. `TETHER_DRIVER=auto` (try raw CDP, fall back to the REPL) is deprecated: it probes `TETHER_CDP_URL` on every connect and would drive any other Chromium listening there.

Both drivers act on the **real** tab, so mobile emulation also changes that tab's layout on the laptop while a phone is watching. `CdpDriver` clears the override when streaming stops. The REPL API has no way to clear it, so the tab keeps the phone size until it is resized or reloaded.

## Data flow

```
 Phone (PWA)                         Laptop
┌──────────────────────┐  wss (tailnet)  ┌──────────────── bridge (Node) ─────────────────┐
│ canvas  ◄─ binary ───┼─────────────────┼─ FramePump (per socket, latest-wins, ≤2 unacked)│
│ gestures ─ input ───►┼─────────────────┼─► Hub ─► BrowserDriver ─┬─ CDP  ─► Aside :9222 │
│ chat     ◄► json ───►┼─────────────────┼─► AsideAgent            └─ aside mcp (stdio)   │
└──────────────────────┘                 │      └─ spawn `aside exec / session …`        │
                                          └─────────────────────────────────────────────────┘
```

## Latency budget and how it is held

1. **Capture**: CDP is acked the moment a frame arrives, so Chromium never stalls. The REPL path is pull-based and only captures while some viewer has room in its window (`setFrameDemand`).
2. **Bridge to phone**: each socket allows **at most 2 unacked frames**. When the window is full, only the newest frame is parked and older ones are dropped. If `ws.bufferedAmount` goes over 512 KB, sending pauses. A lost ack expires after 2 s.
3. **Phone decode**: latest-wins as well. While one frame decodes, newer arrivals replace the queued one. The ack goes out *after paint*, so the window covers the whole path end to end.
4. **Input** travels the other way as small JSON messages. Touch moves are throttled to 33 ms and scroll is coalesced every 50 ms on the client. The REPL queue merges consecutive moves and scrolls and always runs input ahead of frame capture.
5. **Coordinates** are normalised to the painted frame (0..1) and converted to CSS pixels on the bridge using the frame's own viewport, so dpr and letterboxing don't matter.

## Agent and human-in-the-loop

- `agent.run` spawns `aside exec --profile … -- "<prompt>"`, or `aside session resume <id> -- "<prompt>"`. Each stderr line (thinking, tool calls, session id) streams as an `agent.event{kind:'log'}`. Stdout becomes the `answer`. The last 500 events are replayed to a phone that reconnects.
- Steer and stop map to `aside session steer|stop`.
- **Queue** is the bridge's own (`agent/message-queue.ts`, saved as `queue-<port>.json` in the state dir), because `aside session queue` can neither take a message back nor send it early. When a session's run ends well, its next message goes out as `aside session resume`; after a Stop, a failed run or a bridge restart the messages wait for the user.
- **Another model** for an existing chat: the CLI ignores `--model` when it resumes, so the next message starts a new session with the chosen model and the earlier conversation in its context block (`agent.run continueFrom`).
- **Handover**: collapse the chat sheet and the canvas underneath becomes fully interactive. Solve the CAPTCHA, 2FA or payment step, then tap **Hand back**. The bridge steers a run that is still going, or resumes a stopped one, with "the user completed the manual step… continue".
- The CLI is always called with an argv array and `--` before the prompt, so the text a user types can never become a flag or shell syntax.

## Data read from Aside (read-only)

Aside Tether reads Aside's own files instead of making N CLI calls. All of these are undocumented internals, and each one has a fallback:

| Data | Source | Fallback |
|---|---|---|
| Session list with profile, model and anchor tab | `~/.aside/u/0/state.db` (`sessions` table, opened read-only through `node:sqlite`); takes about 6 ms for 30 rows | `aside session list --json` (no profile or model) |
| Model catalog | `models.json` (connected providers) and `cache/models.json` (provider catalogs plus `aside-catalog v2`) | `defaultModel` from `settings.json` |
| Session history and images | `sessions/<date>_<id>/messages.jsonl`, grouped into turns by `turn-lifecycle` rows; images are the session's `tmp/` and `artifacts/` files, matched to turns by file time | none (empty history) |
| Skills | `skills/{builtin,user}/*/SKILL.md`, watched with `fs.watch` and pushed as `agent.skills` | an empty list |
| Profiles | `aside host profiles --json` (cached for 60 s) | — |

**Sleeping tabs.** Chrome unloads background tabs to save memory (`discarded`, `status: unloaded`). Attaching to one hangs on `Page.enable` for 30 s or more and blocks the REPL. The REPL driver reads sleep state from `chrome.tabs.query()`, never attaches to a sleeping tab, and puts a 10 s timeout on every attach. Streaming a sleeping tab "wakes" it by reopening its URL with `openTab()`, because `chrome.tabs.reload/update/create` are blocked in the REPL. Tabs opened this way, and "+ New" tabs (which open `google.com`, since `about:blank` takes 5–30 s to count as loaded), belong to the bridge's `aside mcp` session and close when the bridge restarts.

**Closing tabs (REPL).** `closeTab()` closes only tabs the bridge's own session opened, and `chrome.tabs.remove` is blocked. Any other awake tab is attached and asked to close itself with `window.close()`. Chrome honours that only for a tab with one history entry (or one a script opened); a tab with back history stays open and `tabs.close` fails with `unsupported`. Sleeping tabs are listed `closeable: false`, since attaching to them would hang. With CDP frames connected (`--frames=cdp`), `closeTab` first closes the tab with `Target.closeTarget` on the frames' browser connection, which needs no attach and closes any tab (sleeping, back history, another session's); every tab is then listed closeable. The REPL path above is the fallback.

CLI-started sessions, including Aside Tether's own, are `ephemeral` while `aside settings save-sessions` is off. Aside Tether still lists them, with a "CLI" chip. Incognito REPL sessions, such as the bridge's own driver, are hidden from the list.

## Security

- The bridge binds to `127.0.0.1` only, and remote access goes only through `tailscale serve`.
- Every WebSocket upgrade checks two things: the `Origin` must match the `Host` (this blocks cross-site WebSocket hijacking), and the user must be on the optional `TETHER_TAILSCALE_USERS` allowlist.
- The first message must be `hello` with the bridge token, compared in constant time, within 5 s. Otherwise the socket closes with 4001 or 4003.
- The token is created once in `~/.aside-tether/token` (mode 600). It reaches the phone through the `#token=` fragment, which the server never receives, and is then removed from the URL and history.
- Inbound JSON is capped at 256 KB per message and `input.text` at 10 KB. Viewport sizes are clamped.

## Roadmap mapping

| Milestone | Status in this scaffold |
|---|---|
| 1. Bridge + CDP PoC | Done for both drivers. REPL tested end to end on this Mac. CDP is written but untested until Aside exposes 9222. |
| 2. Aside CLI chat | `AsideAgent` with streaming logs, steer/queue/stop/handback, a session picker, and replay on reconnect. |
| 3. Tabs and polish | Tab sheet (`Target.*` / `listBrowserTabs`), input throttling, reconnect with backoff, plus `online`/`visibilitychange` handling and stream pause when hidden. |
| 4. WebRTC | Not started. Plan: an Aside/Chrome extension with `chrome.tabCapture` and a WebRTC peer whose signalling goes over this same WebSocket (new `rtc.*` messages). CDP stays for input and tabs. |

## Next steps

1. Try the CDP flag on Aside. If Aside rejects it, ask the Aside team for a supported debugging port, or for a screencast or input API in `aside mcp`.
2. Find a structured event stream for agent runs. The daemon on `127.0.0.1:21420` reports sessions, and that would beat parsing stderr.
3. Add a two-finger pinch and a long-press context menu, and on the REPL path, hold-to-select text.
