# M11: Interactive launch

**Priority:** idea · **Status:** ✅ 2026-11-30

Problem: the stream setup is chosen only with CLI flags (`--frames=cdp --h264 --rtc --ts`), and the right combination isn't obvious.

## Shipped

- `aside-tether start -i` / `--interactive` (also `npm start -- -i`). Plain `start` stays non-interactive (launchd, pipes, scripts).
- Checks first: Aside CLI and profiles, Tailscale (`tailscale status --json`), `ffmpeg` with `libx264`.
- Asks only what no flag already set:
  - Aside profile (when more than one exists)
  - Frames: REPL screenshots or CDP screencast (repl driver only)
  - Video: H.264 next to JPEG, JPEG only, or H.264 + WebRTC (WebRTC only on a running tailnet). Without `ffmpeg`, it says H.264 and WebRTC won't work and uses JPEG without asking.
  - Share over Tailscale (only when Tailscale is running; default from the saved config, else yes)
- Answers apply to this run only; it prints `same as: aside-tether start <flags>` to repeat it without `-i`.
- Once the bridge is up, the pairing QR code is printed above the link.
- WebRTC (`--rtc`) is no longer labelled experimental; it stays opt-in.

## Not done

- Remember the choice / don't ask again (use the printed flags or `aside-tether config`).
- Flag-only: `--rtc-host`, `--rtc-ports`, `--driver`, `--max-fps`, `--port`.
