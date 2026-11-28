# WebRTC transport behind a launch flag (M4c)

Status: phases 0–2 implemented and tested end to end on homemac, 2026-11-27 (results below). Phase 3 (a week of real use on the Pixel) is open. Assembled from a three-model council (Sol 6.2, Fable 5.2, Gemini Neon) and checked against the code. It complements [WEBRTC-PLAN.md](WEBRTC-PLAN.md): H.264/WS stays the main path. WebRTC is an opt-in **output** for comparison, on top of whichever driver captures (REPL, REPL + CDP frames, CDP). With the flag off, nothing changes: no new `capabilities` key, no werift import, no UDP socket.

## Why it can work now

- The corporate laptop (SentinelOne) blocks inbound UDP. The Pixel run with mic permission had a `vpn` candidate that got **0 responses** (`spikes/rtc/results-pixel-rtc.jsonl`). The Pixel has never painted an RTC frame.
- homemac has no EDR, its firewall is off, and inbound UDP and TCP to a plain `node` on its tailnet IP were checked from the laptop (2026-11-27). So the remaining Android requirement is a one-time mic permission in the PWA.

## Phase 0 result (2026-11-27, homemac, `--source synth`): GO

Pixel 8, Chrome in a tab (not the installed PWA), home Wi-Fi with Tailscale on, mic granted. ICE chose the `vpn` pair `100.108.137.117 ↔ 100.109.78.85` (RTT 20 ms) and connected in 259 ms. `rtpTimestamp` was present on every frame (332 seen, 0 missing). Resizes took 182–218 ms and a keyframe 112 ms. Raw reports: `spikes/rtc/results-homemac.jsonl` (git-ignored).

| Pixel, Wi-Fi | fps | kbit/s | Latency p50 / p95 |
|---|---|---|---|
| WebRTC | 14.9 | 1946 | 86 / 196 ms |
| H.264/WS | 15.3 | 2009 | 42 / 84 ms |
| JPEG/WS | 15.1 | 7548 | 48 / 73 ms |

Desktop Chrome (T3, from the corporate laptop to homemac): WebRTC 62 / 74 ms, H.264/WS 21 / 34 ms. The laptop's EDR did not block it, because the laptop opened the connection outbound.

Not covered: cellular (the owner expects it to work), the installed PWA, and the `repl` source. On both devices WebRTC is about 40 ms slower than H.264/WS at the same bitrate, with a worse p95.

## End-to-end results (2026-11-27, homemac, REPL frames, headless Chrome on the laptop over the tailnet)

| Check | Result |
|---|---|
| WebRTC chosen (stored or in Settings) | `rtc.state live` 0.5 s after `rtc.start`; no binary frames on the WebSocket while live; stats line `WebRTC · ~10 fps` (the REPL source's rate) |
| Taps on track frames | Land on the button (page title counted 1, 2); after a resize the new `rtc.stream` marker (stream 3) gates input and the tap lands again |
| Track cannot connect (`--rtc-host` on a LAN address) | Closed after 6 s, toast "WebRTC stopped (not connected within 6 s). Using H.264 over the WebSocket.", H.264 ran throughout, the choice stays |
| Bridge without `--rtc` | Settings shows JPEG / H.264 only; a stored WebRTC choice runs H.264; no rtc log lines, no UDP socket on the tailnet |
| A WebRTC and a JPEG phone together | Both ~10 fps on one stream; taps from both land |
| Latency (capture to paint, same tab) | H.264/WS ~140–180 ms, WebRTC ~200–240 ms in this setup (includes the clock offset between the Macs); same ~+40–60 ms as the spike |

**Design change found in testing:** with the bridge adding the phone's candidates, ICE never connected from the laptop client (0 of 6): the bridge's own checks hit the laptop's EDR, which drops unsolicited inbound UDP and then the client's checks on that 5-tuple too. The bridge now never dials: the answer's candidates are dropped, the phone sends none, and ICE answers the phone's checks (peer-reflexive). Connected 3 of 3 after the change, and every run since.

After the council review (fixes in `cc01ed8`), an independent test run on the same rig passed: REPL driver; Settings switch with no blank frame; fallback; flag off (no UDP socket at all); WebRTC + JPEG phones together; unit tests (bridge 241, client 205).

| Also checked | Result |
|---|---|
| Raw CDP driver (headless Chrome with `--remote-debugging-port`, no Aside Allow needed) | Live in 0.5 s, ~55 ms capture to paint, taps land before and after a resize |
| Still page, CDP driver, `--max-fps=60` | Picture at cut-over and after a resize without new captures; tap lands |
| Android 15 emulator, Chrome (on homemac) | Microphone path taken (`granted`), track live, taps land, rotation gives new markers and taps land, Home + return re-opens a live peer without a toast. Run on `7d32f06`, before the last council fixes |

Open:
- ~~CDP driver, still page, default `--max-fps=24`: no picture with any codec.~~ Fixed: both screencasts now ask Chromium for every frame (`everyNthFrame: 1`; above 1 it skipped a still page's single frame) and apply maxFps in a trailing throttle (`browser/frame-throttle.ts`). Checked on homemac at 24 fps: picture at cut-over and after a resize, tap lands.
- The stats line of a re-encoded still frame shows its original capture time (1–2 s "latency").
- Not run: a real Pixel with this build, cellular. The spike reached a Pixel on Wi-Fi over the `vpn` pair.

## Final run (`4c2f81d`, after two council rounds, independent tester)

| Scenario | Result |
|---|---|
| REPL driver: live, no WebSocket video while live, taps before and after a resize | PASS (live 0.52 s) |
| CDP driver, 24 fps, still page 7 s / 20 s, then resize | PASS 12/12: track picture 65–114 ms after `view.started`, no fallback |
| Tap to visible after 2–8 s idle | WebRTC 75–133 ms, H.264/WS 64–104 ms |
| CDP tab switch while live (incl. a still tab) | PASS: picture 36–83 ms, taps land on every tab |
| Animated page, CDP, 24 fps cap | 23.4–23.6 fps sent |
| Settings switch, fallback, flag off, two phones, background/resume | PASS |
| Unit tests | protocol 3, bridge 246, client 205; typecheck clean |

The last fix came from this run: a repeated still frame kept its old capture time, so the RTP clock stood still while seconds passed and Chrome's jitter buffer then held the next real frame for ~2 s. Repeats are now stamped with the send time.

Android 15 emulator, Chrome, final build `4c2f81d` (CDP driver): the microphone path after a fresh Chrome profile (`granted`), track live, taps land, a still page rotated both ways keeps the track (new markers, taps land, no toast), Home + return closes the peer quietly and opens a new live one, taps land.

Council round 3 on the last fixes: no blockers (Sol, Fable, Gemini); its two findings are fixed in `da7fc1f` and `e8e9c82`. Final regression on `e8e9c82` by the independent tester: still page + resize 11/12 with the picture 94–159 ms after `view.started`, tap to visible 91–163 ms (H.264/WS 66–125 ms), tab switches, REPL, lifecycle and fallback all pass; unit tests 3 + 246 + 203. The one failed start (no track frame and a late WebSocket for ~3.6 s, then a clean fallback to H.264) did not repeat in ~25 more starts and looks like a network stall. A dedicated run of 60 fresh starts on `e8e9c82` (30 with the CDP driver, 30 with REPL) had no failure: live 479–624 ms after load, picture on every start.

**Lossy, mobile-like link** (dummynet on homemac on the WebRTC UDP ports: 80 ms each way, 2 Mbit/s, queue 100; `9a8d1c1`):

| Client | Loss | Result |
|---|---|---|
| Desktop Chrome (laptop over the tailnet) | 2 % | 20/20 starts, live 1.0–1.6 s, picture 1.5–2.9 s |
| Desktop Chrome | 5 % | 20/20 starts, live 1.0–3.4 s, picture 1.3–3.7 s |
| Desktop / emulator | 0 % (delay and rate only) | 12/12 |
| Android emulator Chrome | 2 % | ~70 % of starts show the track, the rest fall back to H.264/WS cleanly. In the failed ones the browser got every packet (NACKs recovered all losses, PLIs answered with new keyframes) but assembled no frame at all. Desktop Chrome on the same link never failed, so this points to the emulator's decoder pipeline rather than the stream, though it is not proven. Live sessions on the emulator kept 10–14 fps with ~100 NACKs per session. |

Phone-side NACKs and the bridge's retransmissions work (werift keeps sent packets). These runs set the track's first-picture deadline to 6 s and a new stream's to 5 s: with loss, ICE+DTLS took up to 3.4 s. The emulator's network-speed profiles (`adb emu network speed gsm`, …) had no effect on this emulator build (263 kbit/s got through at "GSM"), so dummynet was used instead.

**Real Pixel on cellular, final build (`121b140` on homemac, CDP driver, 2026-11-28):** the owner used it and reported it looks good. Bridge log: the track connected in the same second as the offer (ICE checking → connected → live), ran ~22–24 fps (up to 2.5 Mbit/s while the page changed), survived a resize, a navigation to another site and a switch back from H.264; the phone asked for only 2 NACK and 0–1 PLI per session; a background closed it quietly (`view stopped`).

Not covered: long-term use (phase 3).

## Flags

| Flag | Env | Default | Rules |
|---|---|---|---|
| `--rtc` / `--no-rtc` | `TETHER_RTC=1` | off | Requires `TETHER_H264=1` (`loadConfig` throws otherwise): H.264/WS is the standing fallback, and the encoder lifecycle stays as it is. |
| `--rtc-host=<ipv4>` | `TETHER_RTC_HOST` | auto: first IPv4 in 100.64.0.0/10 | Rejects `0.0.0.0`; warns when it is not a tailnet address (the offer carries tailnet candidates only). If none is found, or `import('werift')` fails: RTC is off with one log line, like a missing ffmpeg. |
| `--rtc-ports=min-max` | `TETHER_RTC_PORTS` | unset (ephemeral) | 1024–65535, min < max, passed to `icePortRange`. For tailnet ACLs. |

Independent of `TETHER_DRIVER` and `TETHER_FRAMES`: every driver emits JPEG into `Hub.onFrame`, and RTC consumes the encoder's `EncodedUnit`s. werift 0.27.0 is an exact-pinned `optionalDependency`, imported dynamically in one file (`rtc-peer.ts`) behind an interface injected through `HubDeps`, so tests use a fake and `--omit=optional` still builds.

## Design

1. **Model.** RTC is a per-socket mode of an H.264 session: `ClientSession.rtc: RtcPeer | null`, with `codec` still `'h264'`. One peer per socket, four in total.
2. **Media.** One shared `H264Encoder`. A new pure `rtp-packetizer.ts` turns each Annex B access unit into RTP (single NAL / FU-A, payload ≤ 1100 B for the tailnet MTU of 1280, marker on the last packet, per-peer seq and payload type), then `sender.sendRtp`. `h264-encoder.ts` stays unchanged.
3. **Hub changes, all behind `s.rtc?.live`:**
   - `onUnit` (`hub.ts:835`) sends to live peers, not to their pump. Today it filters only `codec === 'h264'` viewers.
   - `feedEncoder` (`hub.ts:816`) skips live sessions in the slot check. Otherwise a stalled WS viewer starves RTC and the held frame is never released.
   - New `kickEncoder()`: `requestKeyframe` and **re-push the last JPEG** (`lastFrame` without its 24-byte header). Called on cut-over, on PLI/FIR (1 s throttle via `minKeyGapMs`), and on join. Reason: `requestKeyframe` only acts on the next `push` (`h264-encoder.ts:114`), and CDP screencast sends nothing on a still page. **This is already a bug for H.264/WS joins** (`hub.ts:267`), so fix it first as its own change.
   - The peer closes on `view.stop`, `endStream`, `setCodec('jpeg')`, socket close and `shutdown`.
4. **Which stream is on screen.** RTP carries no `streamId`. The bridge stamps RTP ts = base + (captureTs − t0)·90 and sends `rtc.stream {streamId, rtpTs}` over the WS before each stream's first unit. The client reads `rtpTimestamp` in `requestVideoFrameCallback`, paints into the existing canvas `paint()`, and unlocks input only for frames at or after the marker. A late marker only delays the unlock. No `rtpTimestamp` on the device means no RTC there. Tap mapping is unchanged: the client sends 0..1 coordinates and the bridge maps them with its own `frameViewport`.
5. **Signalling (bridge offers, as in the spike).** Requests: `rtc.start` → `{pcId, sdp}`, `rtc.answer {pcId, sdp}`, `rtc.stop`. Events: `rtc.ice {pcId, candidate}` both ways, plus `rtc.state {pcId, state, reason?}` and `rtc.stream`. `pcId` drops stale messages. `capabilities.rtc` appears only when the flag is on and everything loaded. Rename the reserved `rtc.offer` in `PROTOCOL.md`.
6. **Cut-over and fallback (make-before-break).** H.264/WS keeps flowing during negotiation. On `connected` the bridge marks the peer live, resets the pump, calls `kickEncoder` and stops WS binary for that socket. The client keeps the last picture until the first RTC frame after the marker paints. Fallback to H.264/WS on a keyframe, without re-attaching the tab, when ICE has not connected 6 s after the answer, there is no picture 3 s after `connected`, or the PC is `failed` or `disconnected` for more than 2 s. One retry per WS connection. The saved preference is not changed, because failure depends on the network.
7. **The existing H.264 watchdog** (`FrameCanvas.tsx:153`, 2 s after every `view.started`, cleared only by a WS H.264 picture) would switch to JPEG on every tab switch or resize while RTC is live (`app.tsx:149`). RTC pictures must clear it.
8. **Mic and UI.** Settings → Video: "WebRTC (experimental)", shown only with `capabilities.rtc`, `RTCPeerConnection` and rVFC. On select: one explanatory sentence, `getUserMedia({audio:true})`, tracks stopped at once. Later: `permissions.query` first, so there is no prompt or mic indicator. Denied: toast, and the setting reverts.
9. **Network and security.** werift: `iceServers: []`, `iceUseDefaultStunServer: false`, IPv6/TCP/link-local off, `iceInterfaceAddresses.udp4 = rtcHost`, `certificateScope: 'peerConnection'`. Accept only IPv4 UDP candidates in 100.64.0.0/10, both trickled and in the answer SDP (a `.local` candidate makes werift open mDNS on 5353 on every interface). Limits on SDP and candidate size. HTTP/WS stays on 127.0.0.1 behind Serve, and `rtc.*` is accepted only on an authed socket.

## Phases

| # | Scope | Files | Exit criteria |
|---|---|---|---|
| 0 ✅ | **Go/no-go on homemac**, no product code: the existing spike (`--source synth`, then `repl`), Pixel PWA with mic permission, Wi-Fi and cellular. | `spikes/rtc/` | Connects in under 2 s over the `vpn` pair on both networks, 30 s of frames, `rtpTsSeen > 0` and `rtpTsMissing = 0`, a resize is shown, p50/p95 recorded. **Otherwise stop here.** |
| 1a | Fix the still-page join for H.264/WS (`kickEncoder`). Useful without RTC. | `hub.ts`, `hub-h264.test.ts` | An H.264 viewer joining a still CDP page gets a picture. |
| 1b | Bridge behind the flag. | `config.ts`, `cli.ts`, `messages.ts`, `hub.ts`, `client-session.ts`, new `rtp-packetizer.ts`, `rtc-peer.ts`, `hub-rtc.test.ts`, `apps/bridge/package.json` | Existing suites pass unchanged; flags-off `welcome` deep-equals today's; new tests green. |
| 2 | Client: sink, negotiation, marker gate, watchdog, setting, mic, fallback, "WebRTC" in the stats line. | `FrameCanvas.tsx`, new `viewport/rtc.ts`, `state/video.ts`, `state/settings.ts`, `app.tsx`, `SettingsSheet.tsx` | On the Pixel: no blank picture on cut-over, taps correct across tab switch and resize, forced ICE failure leaves H.264 running. |
| 3 | Measure on homemac, then the docs. | `WEBRTC-PLAN.md`, `PROTOCOL.md`, `ARCHITECTURE.md`, README | fps, kbit/s, p50/p95, PLI count, and direct vs DERP (`tailscale ping`) per network, compared with H.264/WS on the same tab. |

## Tests

- **Config/CLI:** `TETHER_RTC` parsing, the H.264 requirement, host and port validation, no werift import with the flag off.
- **Packetizer:** round-trip through the existing `Depacketizer`, FU-A boundaries, marker only on the last packet, seq wrap.
- **`hub-rtc.test.ts`** with a fake peer and the existing fake encoder, for both `repl` and `cdp` fake drivers:
  - Flag off: `rtc.start` returns `unsupported`.
  - Live peers get units instead of WS, with one `rtc.stream` per `streamId` before its first unit.
  - JPEG, H.264/WS and RTC viewers share one stream, and a slow WS viewer doesn't starve RTC.
  - PLI on a still page re-pushes the last JPEG.
  - Peer failure resumes the pump on a keyframe.
  - Close, `view.stop` and shutdown leave no peer or ffmpeg process.
  - Non-tailnet and `.local` candidates are dropped.
- **Client:** marker mapping with 32-bit wrap and a late marker, the watchdog with RTC live, preference fallback against a flag-off bridge, mic denial.
- **Optional smoke test:** two werift peers on 127.0.0.1, skipped when werift is absent.

**Manual test on homemac:**
1. `npm start -- --h264 --rtc --ts`. The log shows the tailnet IP and no STUN stall.
2. Pixel on Wi-Fi: select WebRTC and grant the mic once.
3. Scroll, tap, switch tabs, rotate, open the keyboard, and check that taps land.
4. Send the app to the background and back.
5. Switch to cellular mid-stream.
6. Block UDP with `pfctl`. H.264/WS should take over within 6 s.
7. Repeat with `--frames=cdp`.
8. Restart without `--rtc`: the option is gone.

## Risks

- **Blocker until phase 0:** Pixel end to end is unproven. Also unknown on Android: `rtpTimestamp` in rVFC, decode of level 4.0 negotiated as `42e01f` (check the SDP against the real SPS at large viewports), and an in-band SPS change on resize.
- **PLI storms on cellular** restart the shared ffmpeg for every H.264 viewer: use the 1 s throttle, log PLI counts, and close the peer above a threshold.
- **DERP relay** on cellular removes RTP's advantage: record the path with every measurement.
- **werift:** about 24 MB of dependencies and one maintainer. Mitigate with the exact pin, one file behind an interface, and fakes in tests.
- **homemac Aside CLI 1.26.1008** has no `host profiles`. This does not block RTC (`agent.options` catches it), and phase 0 needs no Aside at all. The profile source is a separate task.
