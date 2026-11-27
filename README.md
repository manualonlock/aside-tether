<img src="assets/icon.jpg" width="64" height="64" alt="">

# Aside Tether

A pocket remote for the **Aside** browser running on your laptop. Chat with the Aside agent, watch the live tab, and take over for CAPTCHAs, 2FA or payment steps. Everything (cookies, VPN, memory, agents) stays on the laptop. The phone connects over Tailscale.

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the stack decision, the two drivers (CDP and the `aside mcp` REPL), the latency budget and security
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the WebSocket protocol (binary frames plus JSON control and chat)
- [docs/ROADMAP.md](docs/ROADMAP.md): milestones; next up is M5, the session window with profile and model selection
- [docs/IDEAS.md](docs/IDEAS.md): parked ideas (profile switching options and more)

## Layout

```
packages/protocol/   shared TS types + 24-byte binary frame codec (+ tests)
apps/bridge/         Node bridge: HTTP/WS server, Hub, FramePump, CdpDriver, ReplDriver, AsideAgent
apps/client/         Preact PWA: canvas viewport, gestures, IME keyboard proxy, tab sheet, chat sheet
```

## Run

You need Node 24 or later, the `aside` CLI signed in, and Tailscale.

```bash
npm install
cp .env.example .env          # set TETHER_ASIDE_PROFILE (see `aside host profiles`)
npm run build                 # build the PWA into apps/client/dist
npm start                     # bridge on 127.0.0.1:8787; prints the pairing link
tailscale serve --bg 8787     # once: https://<laptop>.<tailnet>.ts.net -> bridge
```

To pair the phone, run `npm run pair` on the laptop and scan the QR code it prints (`npm run pair -- --copy` also copies the link). Or open the `https://…/#token=…` link the bridge prints on startup. Then use "Add to Home screen".

For development, run `npm run dev`. That starts the bridge with `--watch` and Vite on `:5173`, which proxies `/ws`. Open `http://<laptop-tailscale-ip>:5173/#token=…` on the phone. The PWA can't be installed over plain http.

Other commands: `npm run typecheck` and `npm test`.

## Drivers

- `TETHER_DRIVER=auto` (the default) tries CDP at `TETHER_CDP_URL` and falls back to `aside mcp`.
- The REPL fallback works with a stock Aside and has been measured at about 15 fps.
- For screencast push and real touch, start Aside with `--remote-debugging-port=9222`. See the architecture doc for the caveat.
