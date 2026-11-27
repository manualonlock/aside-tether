# Ideas for later

These are parked on purpose. They aren't on the roadmap until someone promotes them.

## Profile switching: how the stream, tabs and sessions should behave

Background: `ReplDriver` runs one `aside mcp --profile X`, so the viewport and tab list only see that profile. Sessions can belong to any profile (`browserBinding.profileId`).

Options discussed on 2026-11-26:

1. **Global profile toggle.** One switch in the top bar changes **both** the tabs/stream and the session list to the chosen profile. Simplest mental model ("I'm in nShift now"). Switching means restarting the driver, or a driver pool.
2. **Tabs switch, sessions stay global.** The toggle only changes the stream and tab list. The session list always shows every profile, with a profile chip on each card. Opening a session from another profile switches the tabs automatically.
3. **Make it a setting.** Let the user choose 1 or 2 in settings. Most flexible, but it's scope creep for now.

Related technical choice: **restart** one `aside mcp` on each switch (less memory, about 1–2 s per switch) or keep a **pool** of one per profile (instant switching, about 3× the processes).

## Other parked ideas

- Change the model of an existing session from the phone (`aside.sessions.update(id, { model })` in the REPL).
- User-defined labels per browser window ("Work", "Shopping"), stored in `~/.aside-tether/windows.json`.
- Ask the Aside team for a first-class `--skill` flag or a `runtimeConfig` option, so selecting a skill is enforced rather than a hint in the prompt.
