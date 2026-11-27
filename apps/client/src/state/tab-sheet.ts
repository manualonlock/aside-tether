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
