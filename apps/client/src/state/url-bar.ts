/** A URL submitted from the address bar whose navigation has not completed or failed yet. */
export interface PendingNav {
  url: string;
}

/** Enter in the URL bar: a new pending destination (replaces any earlier one). */
export function submitNav(url: string): PendingNav {
  return { url };
}

/** The navigation for `done` completed or failed: drop it, unless a newer submit replaced it. */
export function settleNav(cur: PendingNav | null, done: PendingNav): PendingNav | null {
  return cur === done ? null : cur;
}

/** What the URL bar shows while not editing: the pending destination, else the page's address. */
export function shownUrl(pageUrl: string, pending: PendingNav | null): string {
  return pending?.url ?? pageUrl;
}

/** Back / Forward enabled from the page's history (none without a page). */
export function navButtons(page: { canGoBack: boolean; canGoForward: boolean } | null): { back: boolean; forward: boolean } {
  return { back: !!page?.canGoBack, forward: !!page?.canGoForward };
}

/** A `nav` request (Enter, Back, Forward, Reload) was sent: one more pending. */
export const navStarted = (inFlight: number): number => inFlight + 1;

/** A `nav` request completed or failed. */
export const navSettled = (inFlight: number): number => Math.max(0, inFlight - 1);

/** The top bar's loading indicator: a navigation request is pending, or the page reports it is loading. */
export function navLoading(inFlight: number, page: { loading: boolean } | null): boolean {
  return inFlight > 0 || !!page?.loading;
}

/**
 * The address bar at rest is narrow: it shows just the site ("github.com"), like Safari. Anything
 * that is not an http(s) address (about:blank, a search still on its way) is shown as typed.
 */
export function barLabel(url: string): string {
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return u;
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return u.replace(/^https?:\/\/(www\.)?/i, '');
  }
}

// ---------------------------------------------------------------------------
// Autocomplete
// ---------------------------------------------------------------------------

/** Address without scheme and leading `www.`, in its own letter case. */
function stripUrl(url: string): string {
  return url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^www\./i, '');
}

/** Address without scheme and leading `www.`, lowercased: what people type. */
export function bareUrl(url: string): string {
  return stripUrl(url).toLowerCase();
}

/**
 * The text to complete inline after what was typed: the suggestion's host while no `/` was typed
 * (like Safari: "git" → "hub.com"), else its whole address. Null when the suggestion does not
 * continue what was typed (case aside) or the typing is a search phrase. The completed part keeps the
 * suggestion's letter case: paths and queries are case-sensitive (`watch?v=dQw4w9WgXcQ`, B-065).
 */
export function inlineCompletion(typed: string, url: string): string | null {
  if (!typed || /\s/.test(typed) || /^[a-z][a-z0-9+.-]*:\/?\/?$/i.test(typed)) return null;
  const t = stripUrl(typed);
  const bare = stripUrl(url);
  const target = t.includes('/') ? bare.replace(/\/$/, '') : bare.split('/')[0]!;
  if (!t || target.length <= t.length || target.slice(0, t.length).toLowerCase() !== t.toLowerCase()) return null;
  return target.slice(t.length);
}

/**
 * What accepting the completion of `typed` by `url` opens: the completed text with the part that was
 * typed in the suggestion's own letter case (`docs.example.org/g` + `uide/GettingStarted` opens
 * `docs.example.org/Guide/GettingStarted`, B-075). A typed scheme or `www.` is kept as typed. Null when
 * there is no completion.
 */
export function acceptedCompletion(typed: string, url: string): string | null {
  const rest = inlineCompletion(typed, url);
  if (rest === null) return null;
  const t = stripUrl(typed);
  const done = t.length + rest.length;
  return typed.slice(0, typed.length - t.length) + stripUrl(url).slice(0, done);
}

/** One row under the address bar: a page to open, or an open tab to switch to. */
export type SuggestRow =
  | { kind: 'tab'; tabId: string; url: string; title: string }
  | { kind: 'page'; url: string; title: string; source: 'history' | 'bookmark' };

const sameUrl = (a: string, b: string) => bareUrl(a).replace(/#.*$/, '').replace(/\/$/, '') === bareUrl(b).replace(/#.*$/, '').replace(/\/$/, '');

/**
 * The rows for what was typed: up to `maxTabs` open tabs whose address or title contains every
 * word (except the one on screen), then the bridge's suggestions that match what is typed now and
 * are not already open as a tab.
 */
export function suggestRows(
  typed: string,
  pages: { url: string; title: string; source: 'history' | 'bookmark' }[],
  tabs: { id: string; url: string; title: string }[],
  currentTabId: string | null,
  limit = 8,
  maxTabs = 2,
): SuggestRow[] {
  // Case- and normalization-insensitive: "é" typed precomposed (NFC) equals one stored decomposed (NFD).
  const fold = (text: string) => text.toLowerCase().normalize('NFC');
  const words = fold(typed.trim()).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const tabRows: SuggestRow[] = tabs
    .filter((t) => t.id !== currentTabId && /^https?:/i.test(t.url))
    .filter((t) => words.every((w) => fold(bareUrl(t.url)).includes(w) || fold(t.title).includes(w)))
    .slice(0, maxTabs)
    .map((t) => ({ kind: 'tab', tabId: t.id, url: t.url, title: t.title }));
  // The bridge's words (typed scheme and `www.` dropped, at most 6): rows fetched for an earlier text that no
  // longer match are not offered while the reply for this text is on its way.
  const pageWords = fold(bareUrl(typed)).split(/\s+/).filter(Boolean).slice(0, 6);
  const pageRows: SuggestRow[] = pages
    .filter((p) => pageWords.every((w) => fold(bareUrl(p.url)).includes(w) || fold(p.title).includes(w)))
    .filter((p) => !tabRows.some((t) => sameUrl(t.url, p.url)))
    .map((p) => ({ kind: 'page', url: p.url, title: p.title, source: p.source }));
  return [...tabRows, ...pageRows].slice(0, limit);
}

/** How a row's address is shown: no scheme, `www.` or trailing slash. */
export function rowLabel(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}
