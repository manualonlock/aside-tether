# M17: Routines

**Priority:** idea · **Status:** built 2026-12-05 (F4), verified live on an isolated bridge

Run a prompt on a schedule from the phone. Sessions sheet → **Sessions | Routines**.

## What it does

- **List:** "New routine", Tether's routines (name, schedule in words · next run or Paused, last-run dot and time, a switch, Stop while running), then **In Aside** with Aside's own routines (active and paused; the rest behind "Show finished"). One line at the bottom: Tether routines run on this Mac while the bridge is running.
- **Detail** (pushed inside the sheet, back chevron in the sheet head): Run now / Stop, Edit, Delete routine (second tap within 3 s confirms, as "Unpair this phone"), the prompt (4 lines, tap to expand), chips (profile, model · effort, schedule, next run), an "On schedule" switch, and the runs (status dot, start, duration, first line of the answer or error; tap opens the session in the chat). Skipped and missed runs are muted rows.
- **Aside routine detail:** read-only, runs are the sessions with that `routine_id`; "Copy to Tether" opens the editor prefilled; "Open origin session".
- **Fixes and gaps (2026-12-05, harden run):** the editor scrolls and keeps every field at 44 px in a short viewport (the Cancel/Save row is inline at the end under 700 px of height, compact and sticky above); a failed run's row shows the last stderr line the CLI printed as `• Error <reason>`; `FAIL_LIMIT` (3) scheduled failures in a row (`failStreak`, cleared by an ok run or by switching on; manual failures are not counted) set `enabled: false` and `pausedReason`; `routines.delete` stops the live run; `routines.save` takes the routine's `updatedAt` and answers `conflict` for a stale one (a save is always stamped later than the version it replaces, and a toggle does not change it), the phone then reloads the form; "Default (<model>)" in the picker leaves model, effort and speed unpinned; a manual Run now never writes a Skipped row; `agent.sessions` items carry `routine` for the "Routine · name" chip; "Repeat as routine…" (clock button in the chat's composer tools) opens the editor with the session's first user prompt (the last loaded one when earlier turns are not loaded yet), profile and model. A "Continue one session" routine keeps the profile and model of its first run (the editor says so).
- **Editor:** name, prompt (grows), schedule **Once | Every | Daily | Weekly** (date+time; number + min/h, at least 5 min; time; weekday chips + time), a live "Next run: Mon 8 Dec, 09:00" line, the new-session RunOptions without skills, "Continue one session". Errors under their field after the first Save.

## Decisions

- **Own routines, not Aside's.** Aside has no routine API (no CLI command, no REPL global), and its `state.db` is read-only for us. Tether keeps its own in `<tether home>/routines.json` (`TETHER_HOME` honoured; atomic temp + rename; an unreadable file is kept as `routines.json.bad`). Aside's are listed read-only from `routines` and `routines_v1`, each read with `SELECT *` so a missing table or column only hides what it would give.
- **Shared schedule math** lives in `packages/protocol/src/schedule.ts` (the bridge fires runs, the phone previews the next one). Dates are built from local fields, never `+24h`, so DST days keep the clock; `every` runs on a grid from the routine's anchor (set when the schedule changes or it is switched on).
- **Scheduler:** one timer to the earliest next run, re-armed at least every 60 s. A due routine whose previous run still goes gets a `skipped` row (consecutive skips share one row with a count and the last time, so they never push real runs out of the 50-run history; a `continueSession` routine whose session is busy is skipped the same way); a run that fell due while the bridge was off, or more than max(5 min, half the interval) ago because the Mac slept, gets one `missed` row (no catch-up); a run a dead bridge left `running` is closed as failed; a run longer than 2 h (`RUN_MAX_MS`) is stopped and recorded `failed` ("Timed out"). A resumed session that fails is forgotten (the next run starts a new one). A `once` in the past can be renamed or re-prompted while its time is unchanged. A routines.json with a bad schedule is dropped on load; a bad anchor or next-run time is repaired. A `once` switches itself off after its run.
- **Runs go through the `agent.run` path** (`AsideAgent.run`, same `started` meta), so the chat shows them like any run. They do **not** move the browser stream to the routine's profile: a scheduled run must not change what a phone is watching.
- **`routineId`, not `id`:** request params called `id` are overwritten by the request envelope's own `id` (found live: every save answered "no such routine"). A protocol test now fails typecheck if any request gains an `id` parameter.
- Stop reuses `agent.stop` (by session id when known, else by run id), with the chat's pending "Stopping…" state.

## Verified

- Unit: schedule math (DST spring/fall in Europe/Warsaw, weekly wrap, once in the past, `describe`, `describeRrule`), store round trip + atomic write + bad file, scheduler on a fake clock (fires on grid, skip while running, missed on restart, once switches off, toggle restarts the grid, re-arm ≤ 60 s), hub validation of every `routines.*` request, Aside routines from a synthetic `state.db` (both schemas), client list/editor helpers.
- Live (bridge on a scratch `TETHER_HOME`, `--driver=repl --frames=repl`, headless 412×915): create "Every 5 min" → Run now → the run row goes live and ends ok with the answer → tap opens the session in the chat → switch off (Paused) and on → edit to Daily (chips and next run update) → delete (list empty, file updated). A routine left to its schedule fired by itself 5 minutes after saving.
- Screenshots: `reports/F4-shots/` of the feature run (list, detail with runs, editor; light and dark).

## Not done

- iOS untested (the test phone is Android).
- No notification when a routine run finishes; no catch-up of missed runs (by design).

## Known limitations (review F4, not fixed)

- `once.at` and the editor's next-run preview are wall-clock in the phone's time zone, while the bridge fires in the Mac's; "Every 1 day" is a fixed 24 h (use Daily across DST).
- Editing a switched-off `once` routine with a new time re-enables it.
- The Aside routines reader caches its database handle, swallows a busy database into an empty list for one refresh, and runs one `sessions` query per routine.
- Editing a routine without a pinned profile/model pins it to the current new-session options; Back from "Copy to Tether" returns to the list, not the Aside detail.
