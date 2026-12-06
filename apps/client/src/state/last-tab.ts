/**
 * The tab this phone streamed last, kept across app restarts (pure logic plus its storage; no
 * preact, no DOM imports). The installed app always opens `/`, so without it a reopened app
 * showed the laptop's active tab instead of the one the user was on.
 */

const KEY = 'tether.lastTab.v1';

export interface LastTab {
  tabId: string;
  /** Browser profile of the tab; null = unknown, or the driver has no profiles (CDP). */
  profile: string | null;
}

export function parseLastTab(raw: string | null): LastTab | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object') return null;
    const { tabId, profile } = v as Record<string, unknown>;
    if (typeof tabId !== 'string' || !tabId) return null;
    return { tabId, profile: typeof profile === 'string' && profile ? profile : null };
  } catch {
    return null;
  }
}

/** The tab to open on page load: a `?tab=` deep link wins over the remembered tab. */
export function startTab(search: string, saved: LastTab | null): { tabId: string | null; profile: string | null; restored: boolean } {
  const linked = new URLSearchParams(search).get('tab');
  if (linked) return { tabId: linked, profile: null, restored: false };
  return saved ? { tabId: saved.tabId, profile: saved.profile, restored: true } : { tabId: null, profile: null, restored: false };
}

export function loadLastTab(): LastTab | null {
  try {
    return parseLastTab(localStorage.getItem(KEY));
  } catch {
    return null;
  }
}

/** Remembers `tab`; a write that repeats the stored value is skipped. */
export function saveLastTab(tab: LastTab): void {
  try {
    const raw = JSON.stringify({ tabId: tab.tabId, profile: tab.profile });
    if (localStorage.getItem(KEY) !== raw) localStorage.setItem(KEY, raw);
  } catch {
    /* private mode: the tab is just not remembered */
  }
}
