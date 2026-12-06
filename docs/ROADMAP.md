# Aside Tether roadmap

Status as of 2026-11-30. M1–M8 are implemented. Planned and idea milestones live in [docs/features/](features/); completed specs are in [docs/features/archive/](features/archive/). Parked ideas are in [IDEAS.md](IDEAS.md).

## Upcoming

| # | Milestone | Priority | Status | Spec |
|---|---|---|---|---|
| M9 | Persistent CDP connection (no Allow on every bridge restart) | optional, insecure | planned | [M9-persistent-cdp.md](features/M9-persistent-cdp.md) |
| M13 | CSS overrides: master and per-domain toggles in Settings | idea | planned | [M13-css-override-toggles.md](features/M13-css-override-toggles.md) |
| M14 | Profile allowlist: choose which Aside profiles are exposed to the phone | low | idea | [M14-profile-allowlist.md](features/M14-profile-allowlist.md) |
| M16 | HTML mode: mirror the tab's DOM to the phone instead of pixels (REPL, `--dom`) | idea | Phase 1 (read-only mirror) and Phase 2 (taps, scrolling, typing) built 2026-11-30 | [M16-html-mode.md](features/M16-html-mode.md) |
| M17 | Routines: run a prompt on a schedule (Sessions sheet → Routines; Aside's own listed read-only) | idea | built 2026-12-05 | [M17-routines.md](features/M17-routines.md) |

## Done (archived)

| # | Milestone | Priority | Status | Spec |
|---|---|---|---|---|
| M1–M3 | Core MVP: bridge + stream (REPL/CDP), Aside CLI chat, tabs & reconnect | done | ✅ | [M1-M3-core.md](features/archive/M1-M3-core.md) |
| **M5** | **Session window: profile and model selection** | **required** | ✅ 2026-11-26 | [M5-session-window.md](features/archive/M5-session-window.md) |
| M6 | Session window: skill selection and tab references | optional | ✅ 2026-11-26 | [M6-skills-and-tab-refs.md](features/archive/M6-skills-and-tab-refs.md) |
| M7 | Chat polish (bugs found in testing) | required | ✅ 2026-11-28 | [M7-chat-polish.md](features/archive/M7-chat-polish.md) |
| **M8** | **Installer: `npx aside-tether` CLI, setup wizard, `stop`, launchd** | **required** | ✅ 2026-11-30 | [M8-installer.md](features/archive/M8-installer.md) |
| **M10** | **Screenshots: pick a viewport, then an area** | **required** | ✅ 2026-11-30 | [M10-screenshots.md](features/archive/M10-screenshots.md) |
| M12 | New tab: address-bar input by default, Chrome new tab next to it | idea | ✅ 2026-11-30 | [M12-new-tab-input.md](features/archive/M12-new-tab-input.md) |
| M11 | Interactive launch: `start -i` asks the options, prints the pairing QR | idea | ✅ 2026-11-30 | [M11-interactive-launch.md](features/archive/M11-interactive-launch.md) |
| M15 | Desktop mode: Menu → Display keeps the laptop tab's size and layout (no phone resize) | idea | ✅ 2026-11-30 | [M15-desktop-mode.md](features/archive/M15-desktop-mode.md) |
| M16 | Landscape layout: button rail on the left, chat as a side panel | idea | ✅ 2026-11-30 | [M16-landscape.md](features/archive/M16-landscape.md) |
| M4 | WebRTC video (`--h264 --rtc`; Phase 3 real-use week open) | post-MVP | ✅ 2026-11-28 | [RTC-PLAN.md](RTC-PLAN.md) |
