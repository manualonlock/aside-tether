# M8: Installer

**Priority:** required · **Status:** ✅ done 2026-11-30 (`aside-tether@0.2.1` on npm)

Goal: anyone can install and pair Aside Tether with one command and a few Enters — no `git clone`, no manual `npm run build`, and no digging into flags.

## Distribution & CLI in PATH

- Ship a single installable package containing both the bridge and the prebuilt PWA static files (`apps/client/dist/`, served locally by the bridge to the phone).
- Primary path: npm package with a `bin` entry (`aside-tether`) so `npm i -g aside-tether` automatically puts `aside-tether` on `PATH` (no `.zshrc`/`.bashrc` edits). `npx aside-tether setup` runs the setup wizard and installs/links the CLI into a stable location (not the ephemeral `npx` cache) so `launchd` has a permanent path.
- If installed to `~/.aside-remote/` without `npm i -g`, symlink to `~/.local/bin/aside-tether` and only suggest a `PATH` update if `~/.local/bin` is not in `$PATH`.

## Pre-flight checks

- **Required:** Node ≥ 24 and a signed-in `aside` CLI. If missing, print the exact command to fix it and stop.
- **Tailscale (auto-detected):** check `tailscale status --json`; if running, default access to Tailscale (`--ts`), otherwise localhost only.
- **`ffmpeg` with `libx264` (optional, never forced):**
  - If missing, show: `ffmpeg not found — Slower JPEG streaming works without ffmpeg. Faster H.264 & WebRTC require it. Do you want to install it?`
  - If `brew` is available, offer `Yes (brew install ffmpeg)` / `No, continue with JPEG`; if `brew` is absent, show the warning without an install prompt.
  - **No video codec question in the installer:** if `ffmpeg` is present, the bridge offers H.264 (and WebRTC where configured) automatically; if `ffmpeg` is missing, the bridge omits those capabilities and the **client Settings UI disables/locks H.264 & WebRTC** with a hint that `ffmpeg` is required.

## Interactive setup (Enter-Enter-Enter defaults)

1. **Default Aside profile:** fetched from `aside host profiles --json` (`Default Aside profile`). Skip silently if only 1 profile exists.
2. **Frame capture mode:** `REPL` (~15 fps, zero browser setup) or `CDP` (up to 60 fps; explains the one-time remote-debugging switch in Aside; later includes optional unsafe CDP keeper from [M9](M9-persistent-cdp.md)).
3. **Autostart:** `Start automatically on macOS login?` (`Yes (recommended)` / `No, I'll start it manually`) — registers a user-level `launchd` agent in `~/Library/LaunchAgents/` (no `sudo` required).

## Config, pairing and lifecycle

- Write config and token to `~/.aside-remote/` (separate from the install directory so updates preserve settings).
- Start the bridge, verify it responds, and print the pairing QR (`aside-tether pair`).
- Subcommands: `setup`, `pair`, `config`, `update` (keep config), `uninstall` (unload `launchd`, remove files and token), plus `--yes` / flags for non-interactive installs.

## CLI UX reference

```text
$ npx aside-tether setup

┌  Aside Tether — setup (v0.2.0)
│
◇  Checking environment
│  ✓ Node.js v24.10.1
│  ✓ Aside CLI signed in (3 profiles found)
│  ✓ Tailscale running (macbook.tail1234.ts.net) — will use Tailscale automatically
│  ⚠ ffmpeg not found — Slower JPEG streaming works without ffmpeg.
│    Faster H.264 & WebRTC require it.
│
◆  Do you want to install ffmpeg? (runs `brew install ffmpeg`)
│  ○ Yes  /  ● No, continue with JPEG
│
◆  Default Aside profile
│  ● nShift (connected)
│  ○ Home
│  ○ EPAM
│
◆  Frame capture mode
│  ● REPL — works out of the box (~15 fps, no browser setup)
│  ○ CDP  — smoother (up to 60 fps; requires remote debugging enabled once in Aside)
│
◆  Start automatically on macOS login?
│  ● Yes (recommended)  /  ○ No, I'll start it manually
│
◇  Installing aside-tether (bridge + prebuilt PWA)…
│  ✓ Installed to ~/.aside-remote/app (linked `aside-tether` in PATH)
│  ✓ Saved config & token to ~/.aside-remote/
│  ✓ Registered ~/Library/LaunchAgents/com.aside-tether.bridge.plist
│  ✓ Bridge is up on https://macbook.tail1234.ts.net/
│
└  Ready! Scan this QR code on your phone to pair:
   [QR code]
   URL: https://macbook.tail1234.ts.net/#token=••••••

   Useful commands:
     aside-tether pair       Show this QR code again
     aside-tether config     Change profile, capture mode, or autostart
     aside-tether update     Update to the latest version (keeps config)
     aside-tether uninstall  Stop background service and remove all files
```

## Done when

On a clean Mac with Node and Aside, one command and a few Enters end with a pairing QR code, the phone connects, and H.264/WebRTC options are cleanly locked in client Settings if `ffmpeg` is absent.
