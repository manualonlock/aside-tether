# M7: Chat polish

**Priority:** required · **Status:** ✅ done 2026-11-28 (commit `1e62d85`)

All bugs and polish items found during real-device testing are resolved:

- [x] "Hand back" no longer shows after a plain Q&A; requires actual page input since the last run or open (`handBackOffered` in `apps/client/src/state/handback.ts`).
- [x] "Hand back" no longer shows after scrolling a normal answer; after a finished run it also requires the answer to ask for a manual step (`asksForManualStep`). During a live run, page input is still enough.
- [x] Fixed `"1 steps"` pluralization (`1 step` / `N steps` in `ChatSheet.tsx` and `History.tsx`).
- [x] First message in a new session shows the selected profile and model as a small caption both during the live run (`hub.ts`) and after transcript reload (`History.tsx`).
- [x] `"+ New tab"` opens `https://www.google.com/` (~0.75 s instead of 29 s on `about:blank`), bounds `p.title()` to 500 ms, shows a spinner, and closes the tab sheet as soon as the tab exists.
- [x] Deep-linking with `?tab=` to a missing tab maps to `not_found`, strips `?tab=`, shows a friendly toast, and falls back to the active tab.
- [x] Rejected pairing tokens close with the bridge's token source (`TETHER_TOKEN in .env` vs `~/.aside-tether/token`), and the pairing screen error names the exact source file.
