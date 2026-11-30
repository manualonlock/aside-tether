# M13: CSS override toggles in Settings

**Priority:** idea · **Status:** planned

Problem: site patches in [patches/](../../patches/README.md) (e.g. `teams.cloud.microsoft.css`) are always active unless disabled globally via `TETHER_SITE_PATCHES=off`. You can't toggle them off or control individual domains from the phone.

## Plan

- [ ] **Bridge:** expose the list of patched domains found in `patches/` and accept enabled/disabled state (master toggle + per-domain overrides). Apply or remove the patch on the currently streamed tab immediately when toggled.
- [ ] **Settings UI:** add a master toggle for CSS overrides plus an individual toggle for each overridden domain.
