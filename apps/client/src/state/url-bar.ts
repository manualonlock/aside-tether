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
