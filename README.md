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
npm start                     # bridge on 127.0.0.1:8787; prints the localhost link with token
npm start -- --ts             # same, plus starts `tailscale serve` and prints the tailnet link
```

## Phone Pairing
run `npm run pair` to print the QR code. Run `npm run pair -- --copy` to copy into buffer. Then use "Add to Home Screen" to add as PWA.
