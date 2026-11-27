<img src="assets/icon.jpg" width="64" height="64" alt="">

# Aside Tether

A pocket remote giving a full control over the  **[Aside](https://aside.com/)** browser running on your laptop

Words aren't worth your time, but maybe a short GIF is:

<p align="center">
  <img src="assets/demo.gif" width="320" alt="Aside Tether demo: streaming a laptop tab to the phone, switching browser profiles and their tabs, and an Aside agent run from the sidebar">
</p>

## Installation & Run

- Node 24 or later
- The `aside` CLI signed in
- Optionally Tailscale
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
