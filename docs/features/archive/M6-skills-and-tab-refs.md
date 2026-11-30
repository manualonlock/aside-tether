# M6: Session window (skill selection and tab references)

**Priority:** optional · **Status:** ✅ done 2026-11-26

Design record moved from `docs/ROADMAP.md`.

## 6.1 Skill selection

- **Sync:** `SkillWatcher` watches `~/.aside/u/0/skills/builtin` and `~/.aside/u/0/skills/user`, exposes `agent.options.skills`, and pushes `agent.skills` on changes.
- **Applying selection:** since `aside exec` has no `--skill` flag, selected `agent.run.skills[]` are added as a prompt preamble (`"Use these Aside skills: …"`). A native flag is parked in [IDEAS.md](../../IDEAS.md).
- **UI:** multi-select chips with user skills first, search, and remembered selection.

## 6.2 Tab references

- **Composer:** `@ tab` button / `@` trigger opens a tab picker (favicon, title, URL); selected tabs appear as chips.
- **Protocol & bridge:** `tabRefs?: string[]` on `agent.run`, `agent.steer`, `agent.queue`; bridge resolves each `targetId` into a `Referenced tabs: …` context block so the agent can call `attachBrowserTab(targetId)`.
- **History:** referenced tab chips rendered on user message bubbles.
