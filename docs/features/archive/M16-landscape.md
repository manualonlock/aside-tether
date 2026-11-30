# M16: Landscape layout (phone turned sideways)

**Priority:** idea · **Status:** done (2026-11-30)

Problem: turned sideways, the phone is ~390 px tall and the top bar plus the 64 px chat peek eat a third of it, so the page gets a thin slice.

## Plan

- [x] **When:** `(orientation: landscape) and (max-height: 560px)` (`LANDSCAPE_QUERY` in `state/layout.ts`, same query in `styles.css`). Tablets and laptops keep the normal layout.
- [x] **Rail:** the top bar becomes a 52 px button column on the left: search, back, forward, reload, keyboard, tabs, menu. The address field folds into the search button (status dot in its corner); tapping it opens the full address bar across the top, with suggestions and Cancel as before. The page-loading bar runs down the rail's edge.
- [x] **Chat:** a 48 px strip on the right with icons instead of words: chat (with a live dot while the agent works), Hand back, Stop, and Sessions at the bottom. A tap opens it as a side panel over the page; dragging left/right resizes it, pushing it back to the edge collapses it. Width is remembered separately from the portrait height (`aside-tether.sheet-width`).
- [x] **Screenshot overlay:** the picture takes the full height on the left; Phone/Desktop, size, area and Save/Share stack in a column on the right.
- [x] **Phone screenshots** use the phone's own stage size, also during a desktop-mode stream (was a fixed 390×844), so a sideways phone gets a landscape shot.
- [x] **Rotation:** an open sheet reopens at the size last used on the new axis; the stream follows the stage size as before.
- [x] **Around it:** the approval banner and toasts sit between the rail and the strip; tab and menu sheets are centred (max 560 px wide, 92% of the height). Notch and home-indicator insets are respected.

## Not in scope

- A landscape-specific layout for the image viewer.
