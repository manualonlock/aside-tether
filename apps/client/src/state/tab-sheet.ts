import type { TabInfo } from '@beside/protocol';

/**
 * Pure tab-sheet logic (no preact, no DOM, type-only imports: `node --test` runs it).
 */

/** Shown when ✕ is tapped on a tab the bridge cannot close. */
export const CLOSE_HINT = 'Beside can only close tabs it opened. Close this one on the laptop.';

/** ✕ on a row: send `tabs.close`, or only explain (the bridge would leave the tab open). */
export function closeAction(tab: Pick<TabInfo, 'closeable'>): 'close' | 'hint' {
  return tab.closeable === false ? 'hint' : 'close';
}

/**
 * A profile button. `pending` is the profile this phone's latest switch asked for (null = none
 * pending): it shows as chosen, and every other connected profile stays pickable, so a switch that
 * hangs or fails never blocks going back (the newest request wins on the bridge). Only a tab being
 * opened holds the buttons.
 */
export function profileButton(
  p: { id: string; connected: boolean },
  reported: string | null,
  pending: string | null,
  busy: 'new-tab' | 'profile' | null,
): { checked: boolean; disabled: boolean; sends: boolean } {
  const chosen = pending ?? reported;
  return { checked: p.id === chosen, disabled: !p.connected || busy === 'new-tab', sends: p.id !== chosen };
}
