import type { AgentSessionSummary, TabInfo } from '@aside-tether/protocol';

/**
 * Pure tab-sheet logic (no preact, no DOM, type-only imports: `node --test` runs it).
 */

/** Shown when ✕ is tapped on a tab the bridge cannot close. */
export const CLOSE_HINT = 'This tab is asleep, so Aside Tether cannot close it. Close it on the laptop.';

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

/**
 * The tab the agent works in, for "Show agent's tab": among the sessions with a live run (`running`,
 * from `agent.state`; null = not known yet), the most recently updated one in this profile whose
 * anchor tab (`browserBinding.anchorTargetId`, else the session's active tab) is open here.
 * `profileId` null: the driver has no profile notion (CDP), any live run counts.
 */
export function agentTab(sessions: AgentSessionSummary[], running: ReadonlySet<string> | null, tabs: Pick<TabInfo, 'id'>[], profileId: string | null): string | null {
  if (!running?.size) return null;
  const hit = sessions
    .filter((s) => running.has(s.id) && s.anchorTargetId && (profileId === null || s.profileId === profileId) && tabs.some((t) => t.id === s.anchorTargetId))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return hit?.anchorTargetId ?? null;
}

/** Trim what the user typed into the new-tab address input; null when blank (do not submit). */
export function newTabTarget(raw: string): string | null {
  const target = raw.trim();
  return target ? target : null;
}
