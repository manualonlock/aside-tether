# M12: New tab as an address-bar input

**Priority:** idea · **Status:** done (2026-11-30)

Problem: tapping **+ New** opens a blank Chrome/Aside New Tab page and streams it, even though most of the time you just want to type a URL or search query.

## Plan

- [x] **Default `+ New` action:** open a lightweight address-bar input (URL or search query) directly in the client without opening a blank browser tab first; submitting creates the new tab directly at that URL/search (with autocomplete suggestions from history, bookmarks, and open tabs).
- [x] **Chrome New Tab option next to it:** keep a secondary button/option right beside the input (**Home** / "Open Chrome home page") to open the browser's native New Tab page when needed.
