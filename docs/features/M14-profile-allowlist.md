# M14: Profile allowlist (enable/disable profiles)

**Priority:** low · **Status:** idea

Problem: today the bridge exposes every Aside profile on the machine to the phone (`aside host profiles --json`), so any paired phone can view tabs and start sessions in all profiles (e.g. Home, EPAM, nShift).

## Plan

- [ ] **Config & bridge:** support an optional allowlist of enabled profile IDs in config (default: all profiles). Filter `agent.options.profiles`, session lists, and tab/stream switching to allowed profiles only, rejecting requests for disabled profiles.
- [ ] **Installer / config UI:** allow selecting which Aside profiles to expose (`Which Aside profiles do you want to enable?`) during `setup` / `config`.
