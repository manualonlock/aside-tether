import type { BookmarkNode } from '@aside-tether/protocol';

/**
 * Pure bookmark-browser logic (no preact, no DOM, type-only imports: `node --test` runs it).
 */

/** What the tab sheet lists: the profile's open tabs or its bookmarks. */
export type TabSheetMode = 'tabs' | 'bookmarks';

/**
 * The folder a path of folder ids leads to. At the top, a profile with a single root folder (most
 * have only the bookmarks bar) lists that folder's contents directly. An id that no longer exists
 * (the file changed) ends the path there.
 */
export function openFolder(roots: readonly BookmarkNode[], path: readonly string[]): { nodes: readonly BookmarkNode[]; trail: { id: string; title: string }[] } {
  let nodes = roots.length === 1 ? (roots[0]!.children ?? []) : roots;
  const trail: { id: string; title: string }[] = [];
  for (const id of path) {
    const next = nodes.find((n) => n.children && n.id === id);
    if (!next) break;
    trail.push({ id: next.id, title: next.title });
    nodes = next.children!;
  }
  return { nodes, trail };
}

/** Links inside a folder, at any depth (shown next to the folder's name). */
export function linkCount(node: BookmarkNode): number {
  if (node.url) return 1;
  return (node.children ?? []).reduce((n, c) => n + linkCount(c), 0);
}

/**
 * Whose bookmarks the sheet shows: the profile the phone last asked to switch to while that switch
 * is pending, else the streamed one. Null: the driver has no profile notion (CDP), the bridge picks.
 */
export function bookmarksProfile(reported: string | null, pending: string | null): string | null {
  return pending ?? reported;
}
