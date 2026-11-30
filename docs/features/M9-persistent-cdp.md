# M9: Persistent CDP connection

**Priority:** optional (insecure) · **Status:** planned

Problem: with `--frames=cdp`, every bridge restart opens a new CDP WebSocket via `DevToolsActivePort`, and Aside asks to **Allow** it again.

## Plan

- [ ] **Spike:** verify whether Aside asks once per WebSocket connection or once per browser launch, and whether an approved connection survives while a separate process holds it.
- [ ] **CDP keeper:** a small long-lived process (its own user-level `launchd` agent) holds the approved browser WebSocket and proxies it to the bridge over a local Unix socket (`0600` permissions, never TCP). Bridge restarts reconnect to the keeper without a new prompt; only an Aside restart asks again.
- [ ] **Opt-in toggle:** **off by default**, with an explicit warning: while enabled, any process running as this user can control the browser and every logged-in profile (cookies, mail, Jira…) without a prompt.
- [ ] **Clean teardown & visibility:** turning the toggle off stops the keeper; bridge logs clearly state whether CDP is connected via the keeper or directly.

## Done when

With the toggle on, restarting the bridge three times in a row asks for **Allow** at most once.
