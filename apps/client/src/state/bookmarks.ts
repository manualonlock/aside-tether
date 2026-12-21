import type { BookmarkNode, PinnedTab } from '@aside-tether/protocol';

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

/**
 * What the bookmark list showed per profile: the open folder and the last tree loaded. It outlives
 * the list (switching to Tabs, closing the sheet), so coming back reopens the same folder at once
 * while a fresh read replaces the tree.
 */
export class BookmarkMemory {
  private byProfile = new Map<string, { path: string[]; roots: BookmarkNode[] | null }>();

  get(profileId: string | null): { path: string[]; roots: BookmarkNode[] | null } {
    return this.byProfile.get(profileId ?? '') ?? { path: [], roots: null };
  }

  setPath(profileId: string | null, path: string[]): void {
    this.byProfile.set(profileId ?? '', { ...this.get(profileId), path });
  }

  setRoots(profileId: string | null, roots: BookmarkNode[]): void {
    this.byProfile.set(profileId ?? '', { ...this.get(profileId), roots });
  }

  private pinsByProfile = new Map<string, PinnedTab[]>();

  /** The profile's pinned tiles as last read (null = never read), so the row shows at once on the next open. */
  pins(profileId: string | null): PinnedTab[] | null {
    return this.pinsByProfile.get(profileId ?? '') ?? null;
  }

  setPins(profileId: string | null, pins: PinnedTab[]): void {
    this.pinsByProfile.set(profileId ?? '', pins);
  }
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

/**
 * The tab panel's shortcut strip: the bookmarks bar's own items (links and folders, in order), and
 * the folder path that opens one of its folders in the bookmark list (`openFolder` skips a single
 * root). The bar is the root named like it, else the first root.
 */
export function bookmarkShortcuts(roots: readonly BookmarkNode[]): { items: readonly BookmarkNode[]; pathTo: (folder: BookmarkNode) => string[] } {
  const bar = roots.find((r) => /bar/i.test(r.title)) ?? roots[0];
  const items = bar?.children ?? [];
  return { items, pathTo: (folder) => (roots.length === 1 || !bar ? [folder.id] : [bar.id, folder.id]) };
}
