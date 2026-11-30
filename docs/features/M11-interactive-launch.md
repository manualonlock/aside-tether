# M11: Interactive launch

**Priority:** idea · **Status:** to brainstorm

Problem: today the stream setup is chosen only with CLI flags (`--frames=cdp --h264 --rtc --ts`), and the right combination isn't obvious.

Idea: a short interactive launcher (ideally one step) where starting the bridge shows a checklist of what you want enabled, and **always prints the pairing QR code after start**. Overlaps with [M8](M8-installer.md): the installer can reuse the same checklist.

## Requirements

- Always print the pairing QR code once the bridge is up.
- If `ffmpeg` (`libx264`) is not installed, clearly state that H.264 and WebRTC won't work without it, disable those options in the checklist, and block/disable H.264 & WebRTC in the client Settings UI.
- Auto-detect Tailscale (`tailscale status --json`) to pre-select `--ts` when running.

## Candidate checklist items

- CDP frames instead of REPL screenshots (faster; Aside asks Allow on start until [M9](M9-persistent-cdp.md))
- H.264 next to JPEG (requires `ffmpeg` with `libx264`)
- WebRTC track (experimental; requires H.264 / `ffmpeg`)
- Tailscale link (`--ts`, auto-detected)
- Persistent CDP connection from [M9](M9-persistent-cdp.md) (insecure, with a warning)
- Aside profile for the stream (`TETHER_ASIDE_PROFILE`)
- Frame-rate cap (`--max-fps`)
- Remember this choice / don't ask again
- Show equivalent flags, e.g. `same as: npm start -- --frames=cdp --h264 --rtc`

## Open for brainstorm

- Which boxes are checked by default?
- Behaviour on non-interactive start (`launchd`, pipe, `--yes`).
- Which settings stay flag-only (`--rtc-host`, `--rtc-ports`, `--driver`).
