import type { AgentOptions, BookmarkNode, PinnedTab, TabInfo, UrlSuggestion } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { bookmarkShortcuts, bookmarksProfile, type BookmarkMemory, type TabSheetMode } from '../state/bookmarks.ts';
import { profileGroups, profileLabel } from '../state/options.ts';
import { CLOSE_HINT, closeAction, newTabTarget, pinTiles, profileButton, type PinTile } from '../state/tab-sheet.ts';
import { rowLabel, suggestRows, type SuggestRow } from '../state/url-bar.ts';
import { BookmarkList } from './BookmarkList.tsx';
import { IconArrowUp, IconBookmarks, IconClock, IconClose, IconFolder, IconSearch, IconStar, IconTab } from './icons.tsx';
import { useInlineCompletion } from './inline-complete.ts';
import { Favicon, hostOf, withFavicon } from './tabs.tsx';

/** Wait this long after a keystroke before asking the bridge, so fast typing sends one request. */
const SUGGEST_DEBOUNCE_MS = 90;
/** Re-read the pins this often while the sheet is open: a pin or unpin on the laptop shows without reopening it. */
const PINS_REFRESH_MS = 3000;

interface Props {
  tabs: TabInfo[];
  currentTabId: string | null;
  opts: AgentOptions | null;
  /** Profile whose tabs are listed; null when the driver has no profile notion (CDP). */
  profileId: string | null;
  /** Profile this phone's latest switch asked for while it is pending; null = none. */
  pendingProfileId: string | null;
  /** Tab a live agent run works in (null = none here): offered as "Show agent's tab". */
  agentTabId: string | null;
  busy: 'new-tab' | 'profile' | null;
  /** Open tabs or the profile's bookmarks; the profile picker drives both. */
  mode: TabSheetMode;
  onMode: (mode: TabSheetMode) => void;
  loadBookmarks: (profileId: string | null) => Promise<BookmarkNode[]>;
  /** Aside's pinned tiles of a profile (synced per account; a pin may have no open tab). */
  loadPins: (profileId: string | null) => Promise<PinnedTab[]>;
  /** Open folder per profile, kept across Tabs/Bookmarks and closing the sheet. */
  bookmarkMemory: BookmarkMemory;
  /** Address-bar suggestions while typing into the new-tab input (never rejects; [] on failure). */
  onSuggest: (q: string) => Promise<UrlSuggestion[]>;
  /** Open a URL or search query in a new tab of the streamed profile. */
  onOpenUrl: (url: string) => void;
  onProfile: (id: string) => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Explain something without a request (✕ on a tab the bridge cannot close). */
  onHint: (msg: string) => void;
  onDismiss: () => void;
  /** The bookmarks-bar strip under the search; off when a hold on the tab button opens the bookmarks instead. */
  showShortcuts?: boolean;
}

export function TabSheet({
  tabs,
  currentTabId,
  opts,
  profileId,
  pendingProfileId,
  agentTabId,
  busy,
  mode,
  onMode,
  loadBookmarks,
  loadPins,
  bookmarkMemory,
  onSuggest,
  onOpenUrl,
  onProfile,
  onActivate,
  onClose,
  onHint,
  onDismiss,
  showShortcuts = true,
}: Props) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState('');
  const [typed, setTyped] = useState('');
  const [pages, setPages] = useState<UrlSuggestion[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const typedRef = useRef('');
  const canComplete = useRef(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bmAsked = useRef(0);
  const bmProfile = bookmarksProfile(profileId, pendingProfileId);
  // The shortcut strip: the bookmarks bar of the profile listed, from the shared memory, refreshed on open.
  const [roots, setRoots] = useState<BookmarkNode[] | null>(() => bookmarkMemory.get(bmProfile).roots);
  /** The strip's last read failed and nothing was cached: it offers a Retry. */
  const [stripFailed, setStripFailed] = useState(false);
  const [stripAttempt, setStripAttempt] = useState(0);
  const stripShown = showShortcuts && mode !== 'bookmarks';

  const rowsFor = (q: string, items: UrlSuggestion[]) => suggestRows(q, items, tabs, currentTabId);
  const searching = typed.trim().length > 0;
  const rows = searching ? rowsFor(typed, pages) : [];

  const resetSuggest = () => {
    clearTimeout(timer.current);
    seq.current++;
    typedRef.current = '';
    setTyped('');
    setPages([]);
    inline.forget(); // a completion left behind is not opened by a later Enter (B-075)
  };

  /** Cancel: clear the field, drop the keyboard, the tabs come back. */
  const endSearch = () => {
    setFocused(false);
    setDraft('');
    resetSuggest();
    inputRef.current?.blur();
  };

  useEffect(() => {
    resetSuggest();
    setDraft('');
  }, [bmProfile]);

  // Read when the strip shows (sheet opened, back from All, another profile, Retry): the cached
  // bar at once (All may have filled it), then a fresh read.
  useEffect(() => {
    const n = ++bmAsked.current;
    setStripFailed(false);
    const seen = bookmarkMemory.get(bmProfile).roots;
    setRoots(seen);
    if (!stripShown) return;
    loadBookmarks(bmProfile).then(
      (r) => {
        if (n !== bmAsked.current) return; // answers a profile no longer listed
        bookmarkMemory.setRoots(bmProfile, r);
        setRoots(r);
      },
      () => {
        if (n !== bmAsked.current) return;
        if (!seen) setStripFailed(true);
      },
    );
  }, [bmProfile, stripShown, stripAttempt]);

  // Pins: the cached row at once, then a fresh read on open, on a profile change and every few
  // seconds while the sheet is open (Aside saves a pin change to disk a few seconds after it).
  const [pins, setPins] = useState<PinnedTab[]>(() => bookmarkMemory.pins(bmProfile) ?? []);
  const pinsAsked = useRef(0);
  useEffect(() => {
    setPins(bookmarkMemory.pins(bmProfile) ?? []);
    let alive = true;
    const read = () => {
      const n = ++pinsAsked.current;
      loadPins(bmProfile).then(
        (p) => {
          if (!alive || n !== pinsAsked.current) return;
          const same = JSON.stringify(p) === JSON.stringify(bookmarkMemory.pins(bmProfile));
          bookmarkMemory.setPins(bmProfile, p);
          if (!same) setPins(p);
        },
        () => {},
      );
    };
    read();
    const every = setInterval(read, PINS_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(every);
    };
  }, [bmProfile]);

  useEffect(() => () => clearTimeout(timer.current), []);

  // Shared with the top bar: a late reply completes only a field still as typed (B-043).
  const inline = useInlineCompletion(inputRef, draft, setDraft);
  const completeInline = inline.complete;

  const onType = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const ie = e as InputEvent;
    const value = el.value;
    inline.forget();
    typedRef.current = value;
    setTyped(value);
    setDraft(value);
    canComplete.current = !ie.inputType?.startsWith('delete') && !ie.isComposing && el.selectionEnd === value.length;
    if (canComplete.current) completeInline(value, rowsFor(value, pages)[0]);
    clearTimeout(timer.current);
    const my = ++seq.current;
    if (!value.trim()) return setPages([]);
    timer.current = setTimeout(() => {
      void onSuggest(value.trim()).then((items) => {
        if (my !== seq.current) return;
        setPages(items);
        if (canComplete.current && typedRef.current === value) completeInline(value, rowsFor(value, items)[0]);
      });
    }, SUGGEST_DEBOUNCE_MS);
  };

  const pickSuggestion = (row: SuggestRow) => {
    if (busy !== null) return;
    if (row.kind === 'tab') onActivate(row.tabId);
    else onOpenUrl(row.url);
  };

  const shortcuts = roots ? bookmarkShortcuts(roots) : null;
  const openShortcut = (b: BookmarkNode) => {
    if (b.url) return busy === null && onOpenUrl(b.url);
    bookmarkMemory.setPath(bmProfile, shortcuts!.pathTo(b));
    setFocused(false);
    onMode('bookmarks');
  };
  const openAllBookmarks = () => {
    bookmarkMemory.setPath(bmProfile, []);
    setFocused(false);
    onMode('bookmarks');
  };
  const inBookmarks = mode === 'bookmarks';
  const { tiles: pinned, rest } = pinTiles(pins, tabs);
  const openPin = (p: PinTile<TabInfo>) => {
    if (p.tab) return onActivate(p.tab.id);
    if (busy === null) onOpenUrl(p.url);
  };
  // Hidden while the search is in use (focused or holding text), so suggestions get the height.
  const showProfiles = !!profileId && !!opts && opts.profiles.length > 1 && (inBookmarks || !(focused || searching));

  return (
    <div class="scrim side" onClick={onDismiss}>
      <section class="sheet tabsheet sidebar" role="dialog" aria-label={inBookmarks ? 'Bookmarks' : 'Tabs'} onClick={(e) => e.stopPropagation()}>
        {inBookmarks ? null : (
          <div class={`side-search-row${focused ? ' editing' : ''}`}>
            <form
              class="url side-search"
              onSubmit={(e) => {
                e.preventDefault();
                const target = newTabTarget(inline.opens(draft));
                if (!target || busy !== null) return;
                onOpenUrl(target);
              }}
            >
              {busy === 'new-tab' ? <span class="spinner" aria-hidden="true" /> : <IconSearch size={17} />}
              <input
                ref={inputRef}
                name="new-tab-url"
                value={draft}
                inputMode="url"
                enterKeyHint="go"
                autocapitalize="off"
                autocomplete="off"
                spellcheck={false}
                disabled={busy !== null}
                aria-label="Open in a new tab"
                placeholder="Search or enter URL"
                onInput={onType}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    endSearch();
                  }
                }}
              />
              {draft.trim() && (
                <button type="submit" class="new-tab-go" aria-label="Open in new tab" disabled={busy !== null}>
                  <IconArrowUp size={16} />
                </button>
              )}
            </form>
            {(focused || searching) && (
              <button type="button" class="side-cancel" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={endSearch}>
                Cancel
              </button>
            )}
          </div>
        )}

        {showShortcuts && !inBookmarks && !searching && busy !== 'profile' && (
          <div class="fav-strip-wrap">
            {(shortcuts?.items.length ?? 0) > 0 && (
              <ul class="fav-strip" aria-label="Bookmarks bar">
                {shortcuts!.items.map((b) => (
                  <li key={b.id}>
                    <button type="button" class="fav-tile" title={b.url ?? b.title} onClick={() => openShortcut(b)}>
                      <span class="fav-circle">{b.url ? <Favicon src={withFavicon({ title: b.title, url: b.url }, tabs).faviconUrl} url={b.url} size={20} /> : <IconFolder size={19} />}</span>
                      <span class="fav-label">{b.title || hostOf(b.url ?? '')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {stripFailed && (
              <button type="button" class="pill small ghost fav-retry" aria-label="Retry loading the bookmarks bar" onClick={() => setStripAttempt((n) => n + 1)}>
                Retry
              </button>
            )}
            <button type="button" class="fav-tile fav-all" onClick={openAllBookmarks}>
              <span class="fav-circle">
                <IconBookmarks size={19} />
              </span>
              <span class="fav-label">All</span>
            </button>
          </div>
        )}

        {!inBookmarks && !searching && busy !== 'profile' && pinned.length > 0 && (
          <div class="pin-section">
            <div class="pin-tray">
              <ul class="pin-row" aria-label="Pinned tabs">
                {pinned.map((p) => {
                  const current = !!p.tab && p.tab.id === currentTabId;
                  const name = p.title || hostOf(p.url) || 'Untitled';
                  return (
                    <li key={p.key}>
                      <button
                        type="button"
                        class={`pin-tile${current ? ' current' : ''}${p.tab?.asleep ? ' asleep' : ''}`}
                        title={name}
                        aria-label={`${name}${p.tab?.asleep ? ' (asleep)' : ''}`}
                        aria-current={current ? 'page' : undefined}
                        onClick={() => openPin(p)}
                      >
                        <Favicon src={p.tab?.faviconUrl ?? p.iconUrl ?? withFavicon({ title: p.title, url: p.url }, tabs).faviconUrl} url={p.url} size={20} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}

        {!inBookmarks && !searching && busy !== 'profile' && agentTabId && agentTabId !== currentTabId && (
          <button class="pill small ghost agent-tab" onClick={() => onActivate(agentTabId)}>
            Show agent's tab
          </button>
        )}

        {inBookmarks && busy !== 'profile' ? (
          <BookmarkList profileId={bmProfile} memory={bookmarkMemory} load={loadBookmarks} onOpen={onOpenUrl} onError={onHint} onExit={() => onMode('tabs')} />
        ) : (
          <div class="side-body">
            {busy === 'profile' ? (
              <p class="muted center">Switching profile…</p>
            ) : searching ? (
              <ul class="side-suggest" role="listbox" aria-label="Suggestions">
                {rows.map((row) => (
                  <li key={row.kind === 'tab' ? `tab:${row.tabId}` : row.url} role="option" aria-selected={false}>
                    <button type="button" class="tab-main" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => pickSuggestion(row)}>
                      <span class="suggest-icon">{row.kind === 'tab' ? <IconTab size={18} /> : row.source === 'bookmark' ? <IconStar size={18} /> : <IconClock size={18} />}</span>
                      <span class="tab-text">
                        <strong>{row.title || rowLabel(row.url)}</strong>
                        <small>{row.kind === 'tab' ? `Switch to tab · ${rowLabel(row.url)}` : `${row.source === 'bookmark' ? 'Bookmark' : 'History'} · ${rowLabel(row.url)}`}</small>
                      </span>
                    </button>
                  </li>
                ))}
                {!rows.length && (
                  <li>
                    <button
                      type="button"
                      class="tab-main"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={() => {
                        const t = newTabTarget(draft);
                        if (t && busy === null) onOpenUrl(t);
                      }}
                    >
                      <span class="suggest-icon">
                        <IconSearch size={18} />
                      </span>
                      <span class="tab-text">
                        <strong>Search “{typed.trim()}”</strong>
                        <small>In a new tab</small>
                      </span>
                    </button>
                  </li>
                )}
              </ul>
            ) : rest.length > 0 ? (
              <ul>
                {rest.map((t) => (
                  <li key={t.id} class={t.id === currentTabId ? 'current' : ''}>
                    <button class="tab-main" onClick={() => onActivate(t.id)}>
                      <Favicon src={t.faviconUrl} url={t.url} size={18} />
                      <span class="tab-text">
                        <strong>
                          {t.asleep && (
                            <span class="chip tiny" title="Unloaded by the browser to save memory. Opening it reloads the page in a new tab.">
                              asleep
                            </span>
                          )}{' '}
                          {t.title || 'Untitled'}
                        </strong>
                        <small>{hostOf(t.url) || t.url}</small>
                      </span>
                    </button>
                    {closeAction(t) === 'close' ? (
                      <button class="icon" aria-label={`Close ${t.title}`} onClick={() => onClose(t.id)}>
                        <IconClose size={16} />
                      </button>
                    ) : (
                      <button class="icon" aria-label={`Close ${t.title}`} aria-disabled="true" title={CLOSE_HINT} onClick={() => onHint(CLOSE_HINT)}>
                        <IconClose size={16} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div class="tabs-empty">
                <span class="tabs-empty-icon" aria-hidden="true">
                  <IconTab size={20} />
                </span>
                <strong>{pinned.length > 0 ? 'No other open tabs' : 'No open tabs'}</strong>
                <small>{pinned.length > 0 ? 'Tap a pin above or search to open a page' : 'Search or enter a URL above'}</small>
              </div>
            )}
          </div>
        )}

        {showProfiles && (
          <div class="side-dock">
            {/* Several Aside accounts: one row per account, so six profiles are not squeezed into one. */}
            {profileGroups(opts!.profiles).map((g, _i, groups) => (
              <div key={g.accountId ?? 'none'} class={groups.length > 1 ? 'profile-group' : undefined}>
                {groups.length > 1 && <span class="profile-account">{g.name || 'Account'}</span>}
                <div class="segmented" role="radiogroup" aria-label={groups.length > 1 ? `Browser profile in ${g.name || 'this account'}` : 'Browser profile'}>
                  {g.profiles.map((p) => {
                    const b = profileButton(p, profileId, pendingProfileId, busy);
                    return (
                      <button key={p.id} role="radio" aria-checked={b.checked} class={b.checked ? 'on' : ''} disabled={b.disabled} onClick={() => b.sends && onProfile(p.id)}>
                        {profileLabel(opts, p.id)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
