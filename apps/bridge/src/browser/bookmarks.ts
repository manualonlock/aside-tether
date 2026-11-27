import type { BookmarkNode } from '@aside-tether/protocol';

/**
 * Chromium's `Bookmarks` file (JSON, one per profile directory), read-only. Aside writes it together
 * with `EncryptedBookmarks2`, so the plain file is current.
 */

/** Chromium's own root folders, in its display order, with the names its UI shows. */
const ROOTS: [key: string, title: string][] = [
  ['bookmark_bar', 'Bookmarks bar'],
  ['other', 'Other bookmarks'],
  ['synced', 'Mobile bookmarks'],
];
const MAX_DEPTH = 32;
const MAX_NODES = 10_000;
/** Only pages the phone can open (as the address bar suggests); `javascript:` bookmarklets and `chrome://` pages are left out. */
const OPENABLE = /^(https?|file):\/\//i;

type RawNode = { id?: unknown; type?: unknown; url?: unknown; name?: unknown; children?: unknown };

/**
 * The profile's bookmark tree: one folder per non-empty Chromium root (bookmarks bar, other,
 * mobile), folders and openable links in their saved order. Empty folders are dropped. A file that
 * is not Chromium's format yields no roots.
 */
export function parseBookmarkTree(raw: unknown): BookmarkNode[] {
  const roots = (raw as { roots?: Record<string, RawNode> } | null)?.roots;
  if (!roots || typeof roots !== 'object') return [];
  let budget = MAX_NODES;
  const walk = (n: RawNode, depth: number): BookmarkNode | null => {
    if (!n || typeof n !== 'object' || budget <= 0) return null;
    const id = typeof n.id === 'string' || typeof n.id === 'number' ? String(n.id) : '';
    const title = typeof n.name === 'string' ? n.name : '';
    if (n.type === 'url') {
      if (typeof n.url !== 'string' || !OPENABLE.test(n.url)) return null;
      budget--;
      return { id, title, url: n.url };
    }
    if (n.type !== 'folder' || depth > MAX_DEPTH || !Array.isArray(n.children)) return null;
    budget--;
    const children: BookmarkNode[] = [];
    for (const c of n.children) {
      const node = walk(c as RawNode, depth + 1);
      if (node) children.push(node);
    }
    return children.length ? { id, title, children } : null;
  };
  const out: BookmarkNode[] = [];
  for (const [key, title] of ROOTS) {
    const node = roots[key] && walk({ ...roots[key], type: 'folder' }, 0);
    if (node) out.push({ ...node, id: node.id || key, title });
  }
  return out;
}

/** Every link in the tree, depth first. */
export function flattenBookmarks(nodes: readonly BookmarkNode[]): { url: string; title: string }[] {
  const out: { url: string; title: string }[] = [];
  const walk = (n: BookmarkNode) => {
    if (n.url) out.push({ url: n.url, title: n.title });
    for (const c of n.children ?? []) walk(c);
  };
  for (const n of nodes) walk(n);
  return out;
}
