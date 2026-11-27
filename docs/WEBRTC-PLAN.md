# Video transport: H.264 over the WebSocket (M4a)

Status: plan, revised 2026-11-27 after the phase 0 spike (`spikes/rtc/`). The first version targeted a WebRTC video track. The spike found two blockers outside our code (below), so the owner chose to send **the same H.264 stream over the existing WebSocket and decode it on the phone with WebCodecs**. WebRTC is shelved.

## Goal

Add H.264 next to today's JPEG stream, with a setting that switches between them. Switching must never blank the picture or let a tap land on the wrong frame. JPEG stays permanently as the fallback.

## Spike results (2026-11-27)

| Run | Mode | fps | kbit/s | Latency p50 / p95 | Notes |
|---|---|---|---|---|---|
| Desktop Chrome, real Aside tab (scrolling Wikipedia) | H.264/WS | 14.8 | **714** | 55 / 69 ms | decode 3 ms, resize 168–181 ms, keyframe 58 ms |
| same | JPEG/WS | 14.8 | 16 707 | 53 / 62 ms | |
| same | WebRTC | 14.9 | 503 | 100 / 111 ms | adds ~45 ms (jitter buffer plus display scheduling) |
| Pixel 8, installed PWA, cellular, synthetic source | H.264/WS | 15.2 | 1 997 | **40 / 69 ms** | hardware decode 14 ms, resize 177–216 ms, keyframe 121 ms |
| same | JPEG/WS | 15.0 | 7 540 | 67 / 95 ms | |

Latency is measured from capture to paint on one clock (NTP-style offset over the WebSocket). Fps stays capture-bound (REPL at about 15). ffmpeg uses about 10% of a CPU core, and node 2–3%. Small body text in H.264 at CRF 26 is as readable as JPEG at q60.

### Why WebRTC was dropped

1. **Android Chrome** gathers ICE candidates only on Wi-Fi or cellular, not on the Tailscale VPN, until the page has camera or microphone permission. Its checks to `100.x` then go past the VPN. With microphone permission, the `vpn` candidate appears.
2. **This corporate Mac (SentinelOne)** blocks inbound connections to ordinary processes on both the tailnet and the LAN. From another tailnet host, node got nothing over UDP or TCP, and python got a TCP connection that was immediately broken. Only sshd and Tailscale Serve are reachable. That is why the WebSocket through Serve works and direct UDP doesn't.
3. Also found: werift contacts `stun.l.google.com` by default (`iceUseDefaultStunServer`), which causes a 5 s stall and sends the laptop's address out.

### ffmpeg recipe (measured)

`-f mpjpeg -i pipe:0` (each part with `Content-Length`) → `scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p` → `libx264 -preset ultrafast -tune zerolatency -profile:v baseline -level:v 4.0 -crf 26 -maxrate 3000k -bufsize 1500k -g 60 -bf 0 -x264-params repeat-headers=1 -fps_mode passthrough -flush_packets 1` → RTP on loopback UDP → reassembled on the bridge into Annex B access units (single NAL, STAP-A, FU-A, ending at the marker bit). Encoding takes 3–5 ms.

- **Never use `-fflags nobuffer`.** With it, ffmpeg 8 holds every frame until the next one arrives (+1 frame, about 66 ms at 15 fps). `image2pipe` adds 2 frames.
- One ffmpeg process per size: a resize or a keyframe request starts a new one, which delivers SPS/PPS and an IDR in 60–120 ms. Input and output stay 1:1, so a FIFO maps each output frame to its capture time.

## Design

1. **Protocol: no new transport.** Add `Codec.H264 = 4` and `FrameFlags.KeyFrame = 1 << 1` to the 24-byte header in `packages/protocol/src/frame.ts`. The payload is one Annex B access unit. `streamId`, `seq`, viewport and `captureTs` work exactly as today, so the existing `streamId` input gating (`hub.ts:497`) and coordinate mapping stay unchanged, and no stream marker is needed. `Capabilities.codecs: ('jpeg' | 'h264')[]` lists `h264` only when ffmpeg was found. `view.start` gets an optional `codec`, and a new `view.codec {codec}` request switches the codec mid-stream.
2. **Bridge `H264Encoder`** (`apps/bridge/src/server/h264-encoder.ts`): the recipe above, latest-wins in front of ffmpeg (at most 2 frames inside), running only while at least one session wants H.264. It restarts on a size change, on a new viewer or switch, and when a viewer has to drop a frame. It is shared by every H.264 viewer.
3. **Per-session sink.** `ClientSession` gets `codec`. `onFrame` (`hub.ts:675`) offers JPEG to JPEG sessions and access units to H.264 sessions. `FramePump` gets a "drop until keyframe" mode for H.264: when the window is full, the session marks `needKey`, skips deltas and asks the encoder for an IDR. Acks and demand (`refreshDemand`) stay as they are.
4. **Client decode.** `FrameCanvas` gets a second source: a WebCodecs `VideoDecoder({ optimizeForLatency: true })`, configured from the SPS on each keyframe (codec `avc1.PPCCLL`). Each `VideoFrame` is drawn into the same `paint()` and acked after paint. Letterboxing, `DrawnRect`, gestures and the keyboard path stay as they are.
5. **Switching (make-before-break).** A codec switch starts a new `streamId` on that socket only, with no re-attach. The client **keeps the last painted frame** on a codec-switch `view.started`, rather than clearing the canvas as it does on a tab change, until the first frame of the new stream is painted. On a decoder error, an unsupported config or no frame within 2 s, the client switches back to JPEG and shows a short label.
6. **Setting.** "Video: JPEG / H.264" in `TabSheet`, stored like `state/options.ts`. It is shown only when the bridge lists `h264` and `VideoDecoder.isConfigSupported` passes on the device. The default stays JPEG until phase 3 has numbers.

## Phases

| # | Scope | Main files | Exit criteria |
|---|---|---|---|
| 0 | Spike | `spikes/rtc/` | ✅ Done (numbers above). Still open: iPhone Safari (WebCodecs H.264), not tested because no device was available. |
| 1 | Protocol, the `H264Encoder` behind `TETHER_H264=1`, and the per-session codec. Also fix the REPL resize race: `updateViewport` changes `stream.viewport` in place (`repl-driver.ts:273`), so a capture taken before a resize gets the new size. | `frame.ts`, `messages.ts`, `hub.ts`, `client-session.ts`, `frame-pump.ts`, new `h264-encoder.ts`, `repl-driver.ts` | Existing tests pass and JPEG bytes are unchanged. New tests: a JPEG and an H.264 viewer together, drop-until-key, encoder restart on resize, no ffmpeg left after the last viewer leaves, a stale capture dropped after a resize. |
| 2 | Client decoder, switching, setting, fallback. | `FrameCanvas.tsx`, `net/connection.ts`, `state/options.ts`, `ui/TabSheet.tsx` | On Pixel and iPhone: no blank frame on a switch, cut-over under 500 ms, a decoder error falls back to JPEG within 2 s, and taps stay correct across tab switches and resizes. |
| 3 | A week of use on Wi-Fi and cellular, then the docs. | `PROTOCOL.md`, `ARCHITECTURE.md`, `ROADMAP.md`, README | A table of fps, kbit/s, latency p50/p95 and freezes per network, and a recorded decision on the default. |
| 4 | Later: M4b `tabCapture` at 60 fps. Its frames would come from the extension (WebCodecs `VideoEncoder` there), still over this WebSocket. | — | Separate plan. |

## Owner decisions

1. **End state:** JPEG stays permanently as the fallback.
2. **Dependencies:** ffmpeg on the laptop (already installed). Without it, `codecs` lists only `jpeg`. werift is **no longer needed**.
3. **Network:** no new listener. Everything stays behind Tailscale Serve on `127.0.0.1`, so the earlier "UDP on the tailnet IP" decision is moot.
4. **Default:** JPEG until the phase 3 numbers are in.
