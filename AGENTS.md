# Aside Tether — Agent Instructions

## Always-On Rule: Launch on Tailscale After Finishing a Feature

As soon as you finish implementing a feature (from the active worktree or checkout), **immediately launch a live instance on Tailscale HTTPS** so the user can test it on their phone — without waiting to be asked:

1. **Always use the REPL driver by default** (`--driver=repl` / `TETHER_DRIVER=repl`, **never** `--driver=cdp` or `--frames=cdp`). CDP triggers a browser DevTools "Allow" prompt that blocks testing.
2. **Use CDP only when the user explicitly asks** for CDP (e.g. `--driver=cdp` or `--frames=cdp`).
3. **Isolated port & token:** pick a free local port (do not touch `8787` or any already-listening bridge) and generate a fresh token.
4. **Tailscale HTTPS:** expose it with `tailscale serve --bg --https=<port> http://127.0.0.1:<bridge-port>` (never overwrite existing `tailscale serve` entries).
5. **Verify & report using this exact template** at the end of your reply (render the QR PNG with the repo's `qrcode` package; make the URL a **bold clickable Markdown link**, never wrapped in backticks):

```markdown
**[https://<host>:<port>/#token=<token>](https://<host>:<port>/#token=<token>)**

![QR code](/absolute/path/to/qr.png)

Stop: `kill <pid> && tailscale serve --https=<port> off`
```

## Shared Project Memory

Detailed project notes and host aliases live in `~/.claude/projects/-Users-yahor-yena--t3-projects-aside-remote-control/memory/MEMORY.md` (`worktree-feature-try-out.md`, `check-shell-aliases-for-hosts.md`).
