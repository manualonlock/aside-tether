# M10: Screenshots

**Priority:** required · **Status:** planned

Flow: **Screenshot** → choose a viewport → choose an area → save or share.

## Plan

- [ ] **Step 1 — Viewport:** **Desktop** (the laptop's current window size) or **Phone** (re-render the page at phone dimensions via device-metrics emulation, then restore).
- [ ] **Step 2 — Area:** drag a rectangle on a still frame, with presets **Visible area** and **Full page**. Capture at full browser resolution (CDP `Page.captureScreenshot` with `clip`, or REPL screenshot fallback) rather than cropping the compressed stream frame.
- [ ] **Protocol:** add `tab.screenshot { targetId, viewport: 'desktop' | 'phone', clip?, fullPage? }` returning a PNG.
- [ ] **Output:** native Web Share API (share sheet with file) with download fallback; optionally attach directly to the chat composer as context for the agent.
- [ ] **Safe restore:** always restore the tab's original viewport size on Phone capture, even if capture fails or the phone disconnects.

## Done when

In 3 taps you get a crisp PNG of a chosen area, in either viewport, in the phone's share sheet.

## Open questions

- Should the Phone viewport temporarily resize the visible tab on the laptop, or render into a separate background tab?
