import type { BookmarkNode } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { linkCount, openFolder, type BookmarkMemory } from '../state/bookmarks.ts';
import { IconBack, IconFolder } from './icons.tsx';
import { Favicon, withFavicon } from './tabs.tsx';

interface Props {
  /** Whose bookmarks to list; null = the bridge's choice (CDP: the last used profile). */
  profileId: string | null;
  /** Open folder and last tree per profile, kept while the list is not shown. */
  memory: BookmarkMemory;
  load: (profileId: string | null) => Promise<BookmarkNode[]>;
  onOpen: (url: string) => void;
  onError: (msg: string) => void;
}

/** A profile's bookmarks, read-only: folders open in place, a link opens in a new tab. */
export function BookmarkList({ profileId, memory, load, onOpen, onError }: Props) {
  const [roots, setRoots] = useState<BookmarkNode[] | null>(() => memory.get(profileId).roots);
  const [path, setPathState] = useState<string[]>(() => memory.get(profileId).path);
  const asked = useRef(0);
  const setPath = (p: string[]) => {
    memory.setPath(profileId, p);
    setPathState(p);
  };

  useEffect(() => {
    const n = ++asked.current;
    // The remembered folder shows at once; the fresh read replaces the tree underneath it.
    const seen = memory.get(profileId);
    setRoots(seen.roots);
    setPathState(seen.path);
    load(profileId).then(
      (r) => {
        if (n !== asked.current) return; // answers a profile that is no longer shown
        memory.setRoots(profileId, r);
        setRoots(r);
      },
      (e: Error) => {
        if (n !== asked.current) return;
        if (!seen.roots) setRoots([]);
        onError(e.message);
      },
    );
  }, [profileId]);

  if (roots === null) return <p class="muted center">Loading bookmarks…</p>;
  const { nodes, trail } = openFolder(roots, path);
  return (
    <div class="bookmarks">
      {trail.length > 0 && (
        <button class="crumb" onClick={() => setPath(trail.slice(0, -1).map((f) => f.id))}>
          <IconBack size={16} />
          <span>{trail.length > 1 ? trail[trail.length - 2]!.title : 'Bookmarks'}</span>
          <strong>/ {trail[trail.length - 1]!.title}</strong>
        </button>
      )}
      <ul>
        {nodes.map((b) =>
          b.children ? (
            <li key={b.id}>
              <button class="tab-main" onClick={() => setPath([...trail.map((f) => f.id), b.id])}>
                <span class="folder-icon">
                  <IconFolder size={18} />
                </span>
                <span class="tab-text">
                  <strong>{b.title || 'Untitled folder'}</strong>
                  <small>{linkCount(b)} bookmarks</small>
                </span>
              </button>
            </li>
          ) : (
            <li key={b.id}>
              <button class="tab-main" onClick={() => onOpen(b.url!)}>
                <Favicon src={withFavicon({ title: b.title, url: b.url! }, []).faviconUrl} url={b.url!} />
                <span class="tab-text">
                  <strong>{b.title || b.url}</strong>
                  <small>{b.url}</small>
                </span>
              </button>
            </li>
          ),
        )}
      </ul>
      {!nodes.length && <p class="muted center">No bookmarks in this profile.</p>}
    </div>
  );
}
