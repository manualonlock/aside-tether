# Aside Tether

A pocket remote giving a full control over the  **[Aside](https://aside.com/)** browser running on your laptop

Words aren't worth your time, but maybe a short GIF is:

<p align="center">
  <img src="assets/demo.gif" width="320" alt="Aside Tether demo: streaming a laptop tab to the phone, switching browser profiles and their tabs, and an Aside agent run from the sidebar">
</p>

## Install

- Node 24 or later
- The `aside` CLI signed in
- Optionally Tailscale
```bash
npm i -g aside-tether
aside-tether setup
aside-tether pair
```

`setup` is the configuration wizard. On macOS `setup` also installs a login service (autostart, on by default) that already runs the bridge, so `pair` comes next and shows the QR code to scan with the phone. If you declined autostart, or are not on macOS, run `aside-tether start` first: it runs the bridge in the foreground, so `pair` goes in a second terminal. `aside-tether --help` lists the other commands (`stop`, `update`, `uninstall`, …).

`aside-tether stop` stops every bridge started with this state dir (`~/.aside-tether`, or `TETHER_HOME`): the login service and every `aside-tether start`, whatever its port. `aside-tether uninstall` stops them the same way before it removes the state dir. Each line of the output names the PID and port of one bridge; if a bridge is still running afterwards, the command says which one and exits with 1.

## Development

From a clone of this repository, with the same requirements:

```bash
npm install
cp .env.example .env          # set TETHER_ASIDE_PROFILE (see `aside host profiles`)
npm run build                 # build the PWA into apps/client/dist
npm start                     # bridge on 127.0.0.1:8787; prints the localhost link with token
npm start -- --ts             # same, plus starts `tailscale serve` and prints the tailnet link (see below)
npm start -- -i               # interactive: pick profile, frames, video, Tailscale; prints the pairing QR
npm start -- --help           # all startup flags
```

`--ts` (and `aside-tether setup`) never replaces an existing `tailscale serve` entry. If HTTPS port 443 is free, the bridge gets `https://<machine>.<tailnet>.ts.net`. If 443 already serves something else, the bridge is served on its own port instead, `https://<machine>.<tailnet>.ts.net:<bridge port>`. If that port is taken too, or `tailscale serve status` cannot be read, nothing is changed and the bridge prints the command to run yourself. Remove an entry with `tailscale serve --https=<port> off`.

### Frame Source
The bridge gets the tab's picture in one of two ways, chosen when it starts (a flag beats `.env`, which beats the default):

| | `--frames=repl` (default) | `--frames=cdp` |
|---|---|---|
| How | screenshots through `aside mcp` | CDP screencast of the same tab |
| Speed | ~15 fps | up to ~45-60 fps while the page moves (add `--max-fps=60`) |
| Setup | none | once: turn on "Allow remote debugging for this browser instance" in `aside://inspect/#remote-debugging`; then click **Allow** in Aside every time the bridge starts |

```bash
npm start -- --frames=cdp --max-fps=60 --h264   # or: npm run start:cdp
npm start -- --frames=repl                       # or: npm run start:repl
```

With `cdp`, the phone gets REPL screenshots until you click Allow (or if you refuse). The log says which one is in use: `video: frames=cdp (flag) …`, then `cdp frames: connected; frames now come from the CDP screencast`, or why it is not connected. `--h264` adds H.264 next to JPEG (needs ffmpeg with libx264). `--h264 --rtc` also offers it over a WebRTC track (Settings → Transport → WebRTC; needs UDP from the phone to this Mac's tailnet IP, see [docs/RTC-PLAN.md](docs/RTC-PLAN.md)). Tabs, input and navigation always go through `aside mcp`; `--driver=cdp` (raw CDP for everything) is only for a Chromium started with `--remote-debugging-port`.

### Phone Pairing
run `npm run pair` to print the QR code. Run `npm run pair -- --copy` to copy into buffer. Then use "Add to Home Screen" to add as PWA.
