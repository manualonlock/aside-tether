import type { BookmarkNode } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { linkCount, openFolder, type BookmarkMemory } from '../state/bookmarks.ts';
import { IconBack, IconFolder } from './icons.tsx';
import { Favicon, hostOf, withFavicon } from './tabs.tsx';

interface Props {
  /** Whose bookmarks to list; null = the bridge's choice (CDP: the last used profile). */
  profileId: string | null;
  /** Open folder and last tree per profile, kept while the list is not shown. */
  memory: BookmarkMemory;
  load: (profileId: string | null) => Promise<BookmarkNode[]>;
  onOpen: (url: string) => void;
  onError: (msg: string) => void;
  /**
   * The tab panel's pushed view: a header whose back arrow climbs one folder, and from the top
   * leaves the bookmarks (no breadcrumb then).
   */
  onExit?: () => void;
}

/** A profile's bookmarks, read-only: folders open in place, a link opens in a new tab. */
export function BookmarkList({ profileId, memory, load, onOpen, onError, onExit }: Props) {
  const [roots, setRoots] = useState<BookmarkNode[] | null>(() => memory.get(profileId).roots);
  const [path, setPathState] = useState<string[]>(() => memory.get(profileId).path);
  const asked = useRef(0);
  /** The last read failed and nothing was cached: a Retry instead of an empty list. */
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const setPath = (p: string[]) => {
    memory.setPath(profileId, p);
    setPathState(p);
  };

  useEffect(() => {
    setFailed(false);
    const n = ++asked.current;
    // The remembered folder shows at once; the fresh read replaces the tree underneath it.
    const seen = memory.get(profileId);
    setRoots(seen.roots);
    setPathState(seen.path);
    load(profileId).then(
      (r) => {
        if (n !== asked.current) return; // answers a profile that is no longer shown
        memory.setRoots(profileId, r);
        setFailed(false);
        setRoots(r);
      },
      (e: Error) => {
        if (n !== asked.current) return;
        if (!seen.roots) {
          setRoots([]);
          setFailed(true);
        }
        onError(e.message);
      },
    );
  }, [profileId, attempt]);

  const { nodes, trail } = openFolder(roots ?? [], path);
  const head = onExit && (
    <div class="side-head">
      <button type="button" class="head-back" aria-label={trail.length ? 'Up one folder' : 'Back to tabs'} onClick={() => (trail.length ? setPath(trail.slice(0, -1).map((f) => f.id)) : onExit())}>
        <IconBack size={20} />
      </button>
      <h2 class="ellipsis">{trail.length ? trail[trail.length - 1]!.title : 'Bookmarks'}</h2>
    </div>
  );
  if (roots === null)
    return (
      <div class={`bookmarks${onExit ? ' pushed' : ''}`}>
        {head}
        <div class={onExit ? 'side-body' : undefined}>
          <p class="muted center">Loading bookmarks…</p>
        </div>
      </div>
    );
  return (
    <div class={`bookmarks${onExit ? ' pushed' : ''}`}>
      {head}
      <div class={onExit ? 'side-body' : undefined}>
        {!onExit && trail.length > 0 && (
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
                    <small>{linkCount(b) === 1 ? '1 bookmark' : `${linkCount(b)} bookmarks`}</small>
                  </span>
                </button>
              </li>
            ) : (
              <li key={b.id}>
                <button class="tab-main" onClick={() => onOpen(b.url!)}>
                  <Favicon src={withFavicon({ title: b.title, url: b.url! }, []).faviconUrl} url={b.url!} />
                  <span class="tab-text">
                    <strong>{b.title || b.url}</strong>
                    <small>{hostOf(b.url!) || b.url}</small>
                  </span>
                </button>
              </li>
            ),
          )}
        </ul>
        {failed ? (
          <div class="bm-failed">
            <p class="muted center">Couldn't load the bookmarks.</p>
            <button type="button" class="pill small ghost" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : (
          !nodes.length && <p class="muted center">No bookmarks in this profile.</p>
        )}
      </div>
    </div>
  );
}
