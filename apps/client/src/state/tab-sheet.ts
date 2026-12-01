import type { AgentSessionSummary, TabInfo } from '@aside-tether/protocol';
import type { Ask } from './view.ts';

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

/**
 * `tabs.create` for the new-tab open numbered `mine` ("+ New", a bookmark), then `ui.start` for
 * the tab it made (not when the user chose something else meanwhile: the tab stays in the list).
 * Bookmark rows stay tappable while an open is pending, so two can be on their way. `opens` holds
 * the number of the latest one (null = none): only that one owns "Opening tab…", the sheet's busy
 * New and the toast, and the failure or end of an older one changes nothing.
 * `ui.failed`: take "Opening tab…" away; the error to show, or null when the user chose another
 * tab meanwhile (as for a late `view.start`). `ui.done`: the sheet's New is free again; the latest
 * open always gets there, whatever was chosen since.
 */
export async function openTab(
  ask: Ask,
  opens: { current: number | null },
  gen: () => number,
  mine: number,
  url: string | undefined,
  ui: { start(tab: TabInfo): unknown; failed(error: Error | null): void; done(): void },
): Promise<void> {
  opens.current = mine;
  try {
    let tab: TabInfo;
    try {
      tab = await ask('tabs.create', url ? { url } : {});
    } catch (e) {
      if (opens.current === mine) ui.failed(gen() === mine ? (e as Error) : null);
      return;
    }
    if (gen() !== mine) return;
    await ui.start(tab);
  } finally {
    if (opens.current === mine) {
      opens.current = null;
      ui.done();
    }
  }
}
