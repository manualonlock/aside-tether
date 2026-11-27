# Aside Tether roadmap

Status as of 2026-11-26. M1–M3, M5, M6 and M7 are implemented. Next is M4 (WebRTC) or the ideas in [IDEAS.md](IDEAS.md). The checklists below are kept as the design record.

| # | Milestone | Priority | Status |
|---|---|---|---|
| M1 | Bridge + stream PoC (CDP and REPL drivers) | done | ✅ REPL tested at about 15 fps; CDP not yet tested |
| M2 | Aside CLI chat (run, steer, queue, stop, hand back) | done | ✅ |
| M3 | Tabs, reconnect, polish | done | ✅ Tested in the T3 preview at 390×844 |
| **M5** | **Session window: profile and model selection** | **required** | ✅ 2026-11-26 |
| M6 | Session window: skill selection and tab references | optional | ✅ 2026-11-26 |
| M7 | Chat polish (bugs found in testing) | required | ✅ 2026-11-26, including sleeping tabs and "+ New" taking 0.75 s instead of 29 s |
| M4 | WebRTC (`tabCapture`) at 60 fps | post-MVP | backlog |

---

## M5: Session window, required

Today, "Sessions" is a flat list of `{title, status, date}`, and every new run uses `TETHER_ASIDE_PROFILE` with Aside's default model. The goal is a **New session** sheet with explicit choices, and session cards that show which profile and model each session uses.

### What Aside already provides (checked 2026-11-26)

| Need | Source | Notes |
|---|---|---|
| Profile list | `aside host profiles --json` → `{profileId, label, connected}` | 3 profiles: Home, EPAM, nShift |
| Starting a session in a profile | `aside exec --profile <id>` | `session resume` keeps the session's existing profile |
| A session's profile | `session inspect --json` → `session.browserBinding.profileId` | Not included in `session list --json` |
| Starting with a model | `aside exec -m provider/model --effort … --speed fast` | Effort can be `off`…`max`, or `ultrabrowse` |
| Default model | REPL `aside.settings.get('defaultModel')` → `openai-codex/gpt-5.6-sol`, medium | `modelCategories.deep` is the same model at high effort |
| Full model catalog | ✅ Aside's local cache `~/.aside/u/0/cache/models.json`: provider catalogs (`openai-codex`: 10 models, `anthropic`: 5, `openai`: 42) with `visibleModelIds`, plus `aside-catalog v2` (20 models with names, `availableThinkingLevels`, `supportsFastMode`, `minPlan`) | Undocumented internal file, read-only. Keep `defaultModel` as the fallback if the format changes. |
| Connected providers | `~/.aside/u/0/models.json` → `providers` (here `openai-codex` and `claude-code`) | Only show models from connected providers |
| A session's model | `session inspect --json` → `session.model {provider, modelId, thinkingLevel, fastMode}` | |
| Changing the model of an existing session | REPL `aside.sessions.update(id, { model })` (aside skill) | Optional for M5 |

### 5.1 Profile selection (required)

- [ ] Bridge: add `agent.options` → `{ profiles, defaultProfileId }` from `host profiles --json`, cached for 60 s.
- [ ] Protocol: add `profileId?` to `agent.run`. Use it only for a new session, and reject it on resume when it differs from the session's own profile.
- [ ] `AsideAgent.run`: pass `--profile <profileId>`, falling back to `TETHER_ASIDE_PROFILE`.
- [ ] Enrich session summaries with `profileId` from `session inspect`. Cache the result per `(id, updatedAt)` so the list doesn't call inspect N times on every open.
- [ ] UI: a profile picker (segmented control or dropdown) in the New session sheet, remembering the last choice. Each session card gets a profile chip such as "nShift" or "Home".
- [ ] **Stream follows the profile.** `ReplDriver` runs one `aside mcp --profile X`. When a session in another profile is opened, either restart the driver with that profile or keep one MCP process per profile, and stream that profile's tabs. *Decide in the design spike: restarting is simpler, a pool switches faster.*
- **Done when:** a run started from the phone in the "Home" profile runs in the Home window, the session card says "Home", and the viewport shows Home's tabs.

### 5.2 Model selection (required)

- [ ] Bridge: `agent.options` also returns `{ models, defaultModel, categories }`. `models` comes from **Aside's own catalog**: the provider catalogs in `cache/models.json` (`visibleModelIds`), filtered to the providers connected in `models.json`, and enriched from `aside-catalog v2` (display name, thinking levels, fast mode). Reload when the file's mtime changes. If the file is missing or unreadable, fall back to `defaultModel` plus `modelCategories`.
- [ ] Spike: work out the provider name `aside exec -m` expects for each catalog (`openai-codex/…` is confirmed; check whether Anthropic models go through `anthropic/…` or `claude-code/…`).
- [ ] Protocol: add `model?: "provider/modelId"`, `effort?` and `speed?: 'default' | 'fast'` to `agent.run`. Validate them against an allowlist pattern before passing them to the CLI as argv.
- [ ] UI: a model dropdown grouped by provider (default model first), an effort selector limited to the model's `availableThinkingLevels` (plus `ultrabrowse`), and a "fast" toggle that only appears when `supportsFastMode` is true. Remember the last choice per profile. Show a model chip on session cards, e.g. "gpt-5.6-sol · high".
- [ ] Follow-up on an existing session: show its current model read-only. Changing it, via `aside.sessions.update` in the REPL, is a stretch goal.
- **Done when:** choosing "gpt-5.6-sol · high · fast" starts a run that `session inspect` reports with exactly that model, thinking level and fast mode.

### 5.3 Rebuilding the session window (UX)

- [ ] Replace the flat list with a **Sessions sheet** containing:
  - a **New session** card with a prompt and the pickers (profile, model, effort; skills and tab references from M6)
  - a filter row (by profile, plus status: running / waiting / all)
  - session cards showing title, status, profile chip, model chip and relative time
- [ ] Tapping a card opens the conversation and switches the stream to the session's tab (`browserBinding.anchorTargetId`) when it is in the same profile.
- [ ] Server-side pagination: `aside session list` returned 84 sessions; show the 30 most recent and add "load more".
- **Done when:** on a 390 px screen, starting a session takes at most 2 taps beyond typing the prompt, and every card shows its profile and model.

---

## M6: Session window, optional

### 6.1 Skill selection (optional)

- **Keeping the list in sync:** Aside's skills are folders under `~/.aside/u/0/skills/builtin` (37) and `~/.aside/u/0/skills/user` (2: `nshift-relogin`, `pjatk-lecture-explainer`). The bridge already runs as a daemon on the laptop, so it watches both folders (`fs.watch`) and pushes `agent.skills` to the phone whenever skills are added, changed or removed. Names and descriptions come from each skill's `SKILL.md` front matter, or from `aside skills list --json` as a fallback.
- **Applying the selection:** ⚠️ `aside exec` has **no `--skill` flag**, and `runtimeConfig` has no skills field either (its fields are `memoryExtractionDisabled, proactiveMode, strictModelSelection, finalConfirm, takeScreenshotOnEverySnapshot, workingDirs`). For now the bridge adds a structured line to the start of the prompt: "Use these Aside skills: nshift-relogin, slack." That's a strong hint, not a guarantee. A first-class flag is in [IDEAS.md](IDEAS.md).
- [ ] Bridge: a `SkillWatcher`, `agent.options.skills`, a `agent.skills` push event, and `agent.run.skills[]` turned into the prompt preamble.
- [ ] UI: multi-select chips with "user" skills first, search, and the last selection remembered.

### 6.2 Tab references (optional)

Meaning: you're looking at one tab but want the agent to work with **another** tab ("compare this with the Jira tab"), much like @-mentioning a file.

- [ ] Composer: an **@ tab** button, or typing `@`, opens a tab picker built from the tab list (favicon, title, URL). The picked tabs become chips in the composer, and several are allowed.
- [ ] Protocol: add `tabRefs?: string[]` (targetIds) to `agent.run`, `agent.steer` and `agent.queue`.
- [ ] Bridge: resolve each targetId against the current tab list and add a context block to the prompt: `Referenced tabs: [1] <title> — <url> (targetId <id>)`. The Aside agent can open a referenced tab directly with `attachBrowserTab(targetId)`.
- [ ] Show the referenced chips on the user's message bubble, so the chat history shows which tabs were meant.
- [ ] Spike: check whether Aside accepts a tab context natively (for example `activeTabTargetId` in `aside.sessions.update`) before falling back to the prompt block.

---

## M7: Chat polish (found in testing)

- [x] "Hand back" showed after a plain question-and-answer. It now shows only once input actually reached the page since the last run or open (`handBackOffered` in `apps/client/src/state/handback.ts`). A `status === 'waiting'` check was not used: Aside has no such status, and Hand back must also work during a live run.
- [ ] Fix "1 steps" so the plural is correct.
- [ ] The first message in a new session doesn't show the selected profile or model. Show it as a small caption under the prompt.
- [ ] "+ New tab" takes 15–20 s because `openTab` waits for the page to become interactive. Show a spinner and switch the stream as soon as the tab exists.
- [ ] Deep-linking with `?tab=` to a tab that no longer exists shows a raw REPL error. Fall back to the active tab and show a friendly message instead.
- [ ] The token on the pairing screen gets confused with `~/.aside-remote/token`. Name the source file in the error message.

---

## Open questions

1. Profile switching behaviour (global toggle, tabs only, or a setting) is parked in [IDEAS.md](IDEAS.md#profile-switching-how-the-stream-tabs-and-sessions-should-behave). M5 ships the simplest version: tabs follow the profile of the opened session, and the session list shows every profile.
2. The model catalog comes from an undocumented Aside cache file. Is that acceptable for M5, with `defaultModel` as the fallback?
