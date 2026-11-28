# Aside Tether roadmap

Status as of 2026-11-28. M1–M7 are implemented, M4 as an experimental WebRTC track. Next are M8 (installer), M9 (persistent CDP connection) and M10 (screenshots); M11 (interactive launch), M12 (new-tab address input) and M13 (CSS override toggles) are ideas. Later ideas are in [IDEAS.md](IDEAS.md). The checklists below are kept as the design record.

| # | Milestone | Priority | Status |
|---|---|---|---|
| M1 | Bridge + stream PoC (CDP and REPL drivers) | done | ✅ REPL about 15 fps; CDP screencast up to 45–60 fps (`--frames=cdp`) |
| M2 | Aside CLI chat (run, steer, queue, stop, hand back) | done | ✅ |
| M3 | Tabs, reconnect, polish | done | ✅ Tested in the T3 preview at 390×844 |
| **M5** | **Session window: profile and model selection** | **required** | ✅ 2026-11-26 |
| M6 | Session window: skill selection and tab references | optional | ✅ 2026-11-26 |
| M7 | Chat polish (bugs found in testing) | required | ✅ 2026-11-28 |
| M4 | WebRTC video | post-MVP | ✅ 2026-11-28, experimental: an H.264 track behind `--h264 --rtc`, with Settings → Transport (WebSocket / WebRTC) and Codec (JPEG / H.264). It does not use `tabCapture`. Phase 3 (a week of real use on the Pixel) is open, see [RTC-PLAN.md](RTC-PLAN.md) |
| **M8** | **Installer: `curl … \| bash` with interactive choices** | **required** | planned |
| M9 | Persistent CDP connection (no Allow on every bridge restart) | optional, insecure | planned |
| M10 | Screenshots: pick a viewport, then an area | required | planned |
| M11 | Interactive launch: a one-step checklist instead of flags | idea | to brainstorm |
| M12 | New tab: address-bar input by default, Chrome new tab next to it | idea | planned |
| M13 | CSS overrides: master and per-domain toggles in Settings | idea | planned |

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
- [x] "Hand back" showed after just scrolling a normal answer. After a finished run it now also needs the answer to ask for a manual step (CAPTCHA, login, 2FA, code, "let me know when…"; `asksForManualStep`). During a live run, page input is still enough.
- [x] Fix "1 steps" so the plural is correct (`1 step` / `N steps` in `ChatSheet.tsx` and `History.tsx`).
- [x] The first message in a new session now shows the selected profile and model as a small caption under the prompt both during the live run (`hub.ts` fills effective defaults into `RunMeta`) and after the transcript loads (`agent.history` includes `session` from `state.db`, rendered on turn 0 in `History.tsx`).
- [x] "+ New tab" opens a real page (`https://www.google.com/`, ~0.75 s instead of 29 s on `about:blank`), bounds `p.title()` to 500 ms, shows a spinner while creating/opening, and closes the tab sheet to switch the stream as soon as the tab exists.
- [x] Deep-linking with `?tab=` to a tab that no longer exists maps the error to `not_found`, strips `?tab=` from the URL, shows a friendly toast, and falls back to the active tab (while keeping B-033 pick-a-tab behaviour for tabs closed during a session).
- [x] Rejected pairing tokens close with the bridge's token source (`TETHER_TOKEN in .env` vs `~/.aside-tether/token`), and the pairing screen error names the exact source file.

---

## M8: Installer, required

Goal: install with one line, without cloning the repo: `curl -fsSL <install.sh URL> | bash`. Today the steps are `npm install`, `cp .env.example .env`, `npm run build` and `npm start`.

- [ ] Distribution: a release artifact (tarball with the built PWA and the bridge, or an npm package), so the user doesn't need git or the build step. `install.sh` downloads a pinned version and checks its checksum.
- [ ] Prerequisite checks with a clear fix for each: Node ≥ 24, the `aside` CLI signed in, plus optional ones (ffmpeg with libx264 for `--h264`, Tailscale for `--ts`).
- [ ] Interactive choices, with defaults so Enter-Enter-Enter works. Read them from `/dev/tty`, because stdin is the script under `curl | bash`. The stream options may share the checklist with M11.
  - Aside profile, from `aside host profiles --json`
  - Frame source: `repl` (no setup) or `cdp` (faster; explains the one-time remote-debugging switch)
  - H.264 / WebRTC on or off
  - Access: localhost only, or Tailscale (`--ts`)
  - Autostart: a launchd agent on macOS, or none
- [ ] Writes the config to `~/.aside-remote/` (not into the install folder), then prints the pairing QR (`pair`).
- [ ] A non-interactive mode for repeat installs (`--yes`, or flags/env for every choice), plus `update` and `uninstall` (remove the launchd agent, files and token).
- **Done when:** on a clean Mac with Node and Aside, one `curl | bash` and a few Enters end with a QR code, and the phone connects.

---

## M9: Persistent CDP connection, optional (insecure)

Problem: with `--frames=cdp`, every bridge restart opens a new CDP connection via `DevToolsActivePort`, and Aside asks to **Allow** it again.

- [ ] Spike: check whether Aside asks once per WebSocket connection or once per browser launch, and whether an approved connection survives while a separate process holds it.
- [ ] A small long-lived "CDP keeper" process (its own launchd agent) holds the approved browser WebSocket and serves it to the bridge on a local socket (a Unix socket with `0600` permissions, not TCP). A bridge restart then reconnects to the keeper without a new prompt; only an Aside restart asks again.
- [ ] Settings toggle, **off by default**, with an explicit warning: while it is on, any process running as this user can control the browser and every logged-in profile (cookies, mail, Jira…) without a prompt.
- [ ] The keeper exits when the toggle is turned off, and the bridge log says whether the CDP connection is via the keeper or direct.
- **Done when:** with the toggle on, `npm start` restarted three times in a row asks for Allow at most once.

---

## M10: Screenshots, required

Flow: **Screenshot** → choose a viewport → choose an area → save or share.

- [ ] Step 1, viewport: **Desktop** (the laptop's own window size, as the browser shows it now) or **Phone** (the page re-rendered at the phone's size via device-metrics emulation, then restored).
- [ ] Step 2, area: drag a rectangle on a still frame, with presets "visible area" and "full page". The capture is done at full resolution in the browser (CDP `Page.captureScreenshot` with `clip`, or the REPL screenshot as a fallback), not cropped from the compressed stream frame.
- [ ] Protocol: add `tab.screenshot {targetId, viewport: 'desktop' | 'phone', clip?, fullPage?}` returning a PNG.
- [ ] Output: the native share sheet (Web Share API with a file) and a download as fallback. Optionally, attach it to the composer as context for the agent.
- [ ] Phone viewport: restore the tab's original size even if the capture fails or the phone disconnects.
- **Done when:** in 3 taps you get a crisp PNG of a chosen area, in either viewport, in the share sheet.

---

## M11: Interactive launch (idea, to brainstorm)

Problem: today the stream setup is chosen only with flags (`--frames=cdp --h264 --rtc --ts`), and the right ones aren't obvious. Idea: a short interactive launcher, ideally one step, where `npm start` shows a checklist of what you want turned on. Overlaps with M8: the installer could ask the same questions once. No rules are fixed yet (defaults, when to skip the prompt, where to save the choice); they get a separate brainstorm.

Candidate items for the checklist:

- CDP frames instead of REPL screenshots (faster; Aside asks Allow on start until M9)
- H.264 next to JPEG (needs ffmpeg with libx264)
- WebRTC track (experimental; needs H.264)
- Tailscale link (`--ts`)
- Persistent CDP connection from M9 (insecure, with a warning)
- Aside profile for the stream (`TETHER_ASIDE_PROFILE`)
- Frame-rate cap (`--max-fps`)
- Remember this choice / don't ask again
- Show the pairing QR after start (`pair`)
- Show the equivalent flags, e.g. `same as: npm start -- --frames=cdp --h264 --rtc`

Open for the brainstorm: which boxes are checked by default, what happens on a non-interactive start (launchd, pipe, `--yes`), and which settings stay flag-only (`--rtc-host`, `--rtc-ports`, `--driver`).

---

## M12: New tab as an address-bar input (idea)

Problem: tapping **+ New** opens a blank Chrome/Aside new-tab page and streams it, even though most of the time you just want to type a URL or search query.

- [ ] Default **+ New** action: open a lightweight address-bar input (URL or search) right in the client, without opening a blank browser tab first; submitting opens the new tab directly at that URL/search.
- [ ] Put a secondary option right next to it (e.g. "Open Chrome" / blank tab) to open the browser's native New Tab page when needed.

---

## M13: CSS override toggles in Settings (idea)

Problem: site patches in `patches/` (e.g. `teams.cloud.microsoft.css`) are currently always on unless disabled globally with `TETHER_SITE_PATCHES=off`. You can't turn them off or toggle individual domains from the phone.

- [ ] Bridge: expose the list of patched domains from `patches/` and accept enabled/disabled state (global and per domain), applying or removing the patch on the currently streamed tab immediately when toggled.
- [ ] Settings UI: add a toggle for CSS overrides, plus a per-domain toggle for each overridden domain.

---

## Open questions

1. Profile switching behaviour (global toggle, tabs only, or a setting) is parked in [IDEAS.md](IDEAS.md#profile-switching-how-the-stream-tabs-and-sessions-should-behave). M5 ships the simplest version: tabs follow the profile of the opened session, and the session list shows every profile.
2. The model catalog comes from an undocumented Aside cache file. Is that acceptable for M5, with `defaultModel` as the fallback?
3. M8: where do `install.sh` and the release artifact live (GitHub Releases of a public repo, or an npm package), and does `curl | bash` need a signature beyond a checksum?
4. M10: should the Phone viewport temporarily resize the tab on the laptop (visible to anyone at the laptop), or render into a separate background tab?
