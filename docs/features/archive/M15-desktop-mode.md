# M15: Desktop mode (no phone resizing)

**Priority:** idea · **Status:** done (2026-11-30)

Problem: viewing a tab always resizes it to the phone's screen, so the laptop tab switches to its mobile layout (and gets the phone site patches and, for Google, a mobile User-Agent). Sometimes you want the page exactly as the laptop shows it.

## Plan

- [x] **Menu → Display: Phone | Desktop** (stored per phone, `tether.display.v1`). Switching sends `view.resize` with the new mode; the stream restarts in place.
- [x] **Protocol:** `Viewport.desktop?: boolean`. In desktop mode width/height are still the phone's stage (they only signal a change); frames carry the real desktop CSS size.
- [x] **REPL driver:** at attach, a tab nothing emulates yet notes its natural size (`innerWidth`/`innerHeight`, e.g. 1520×1008 next to Aside's sidebar). Desktop mode pins the tab to that size; a tab already emulated is sized from its window (`chrome.windows.get`, less the 42 px toolbar). The REPL cannot clear an emulated size reliably, so the size is set, not cleared. Streams at 1x; no site patches; no mobile UA. A phone rotation does not resize the tab.
- [x] **CDP driver:** `Emulation.clearDeviceMetricsOverride`, size from `Page.getLayoutMetrics`, 1x.
- [x] **Phone:** the picture is scaled to fit (contain); a picture much wider than the stage (desktop in portrait) is centred vertically. Taps and drags map through the normalised frame as before.
- [x] **Screenshots** during a desktop-mode stream: Desktop shoots the tab as it is; Phone resizes to 390×844 and back. Desktop shots now use the tab's natural size instead of window − 90 px.

## Not in scope

- Pinch-zoom / pan of the desktop picture on the phone (turn the phone sideways for a bigger picture).
- Following a laptop window resize while a phone views in desktop mode.
