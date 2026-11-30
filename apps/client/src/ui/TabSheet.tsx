import type { AgentOptions, BookmarkNode, TabInfo, UrlSuggestion } from '@aside-tether/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bookmarksProfile, type BookmarkMemory, type TabSheetMode } from '../state/bookmarks.ts';
import { profileLabel } from '../state/options.ts';
import { CLOSE_HINT, closeAction, newTabTarget, profileButton } from '../state/tab-sheet.ts';
import { inlineCompletion, rowLabel, suggestRows, type SuggestRow } from '../state/url-bar.ts';
import { BookmarkList } from './BookmarkList.tsx';
import { IconArrowUp, IconClock, IconClose, IconHome, IconPlus, IconStar, IconTab } from './icons.tsx';
import { Favicon } from './tabs.tsx';

/** Wait this long after a keystroke before asking the bridge, so fast typing sends one request. */
const SUGGEST_DEBOUNCE_MS = 90;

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
  /** Open the browser's default New Tab / home page in the streamed profile. */
  onNew: () => void;
  onDismiss: () => void;
}

export function TabSheet({ tabs, currentTabId, opts, profileId, pendingProfileId, agentTabId, busy, mode, onMode, loadBookmarks, bookmarkMemory, onSuggest, onOpenUrl, onProfile, onActivate, onClose, onHint, onNew, onDismiss }: Props) {
  const [newTabOpen, setNewTabOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [typed, setTyped] = useState('');
  const [pages, setPages] = useState<UrlSuggestion[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const typedRef = useRef('');
  const canComplete = useRef(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const selection = useRef<[number, number] | null>(null);

  const rowsFor = (q: string, items: UrlSuggestion[]) => suggestRows(q, items, tabs, currentTabId);
  const rows = newTabOpen ? rowsFor(typed, pages) : [];

  const resetSuggest = () => {
    clearTimeout(timer.current);
    seq.current++;
    typedRef.current = '';
    setTyped('');
    setPages([]);
  };

  const closeNewTab = () => {
    setNewTabOpen(false);
    setDraft('');
    resetSuggest();
  };

  useEffect(() => {
    if (!newTabOpen) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [newTabOpen]);

  useEffect(() => {
    resetSuggest();
  }, [profileId]);

  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const r = selection.current;
    selection.current = null;
    const el = inputRef.current;
    if (r && el && document.activeElement === el) el.setSelectionRange(r[0], r[1]);
  }, [draft]);

  const completeInline = (value: string, best: SuggestRow | undefined) => {
    const rest = best ? inlineCompletion(value, best.url) : null;
    if (!rest || inputRef.current?.value === value + rest) return;
    selection.current = [value.length, value.length + rest.length];
    setDraft(value + rest);
  };

  const onType = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const ie = e as InputEvent;
    const value = el.value;
    selection.current = null;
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

  return (
    <div class="scrim" onClick={onDismiss}>
      <section class="sheet tabsheet" role="dialog" aria-label={mode === 'tabs' ? 'Tabs' : 'Bookmarks'} onClick={(e) => e.stopPropagation()}>
        <div class="sheet-head">
          <div class="sheet-mode" role="tablist" aria-label="List">
            {(['tabs', 'bookmarks'] as const).map((m) => (
              <button key={m} role="tab" aria-selected={mode === m} class={mode === m ? 'on' : ''} onClick={() => onMode(m)}>
                {m === 'tabs' ? 'Tabs' : 'Bookmarks'}
              </button>
            ))}
          </div>
          {busy === 'new-tab' ? (
            <button class="pill" disabled aria-busy="true">
              <span class="spinner" aria-hidden="true" /> Opening…
            </button>
          ) : newTabOpen ? (
            <button type="button" class="pill ghost" onClick={closeNewTab}>
              Cancel
            </button>
          ) : (
            <button type="button" class="pill" onClick={() => setNewTabOpen(true)} disabled={busy !== null}>
              <IconPlus size={16} /> New
            </button>
          )}
        </div>
        {newTabOpen && (
          <>
            <div class="new-tab-bar">
              <form
                class="url new-tab-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const target = newTabTarget(draft);
                  if (!target || busy !== null) return;
                  onOpenUrl(target);
                }}
              >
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
                  placeholder="Search or enter URL"
                  onInput={onType}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      closeNewTab();
                    }
                  }}
                />
                {draft.trim() && (
                  <button type="submit" class="new-tab-go" aria-label="Open in new tab" disabled={busy !== null}>
                    <IconArrowUp size={16} />
                  </button>
                )}
              </form>
              <button
                type="button"
                class="pill ghost new-tab-home"
                aria-label="Open Chrome home page"
                title="Open Chrome home page"
                disabled={busy !== null}
                onClick={onNew}
              >
                <IconHome size={18} />
                <span>Home</span>
              </button>
            </div>
            {rows.length > 0 && (
              <ul class="new-tab-suggest" role="listbox" aria-label="Suggestions">
                {rows.map((row) => (
                  <li key={row.kind === 'tab' ? `tab:${row.tabId}` : row.url} role="option" aria-selected={false}>
                    <button type="button" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => pickSuggestion(row)}>
                      <span class="suggest-icon">{row.kind === 'tab' ? <IconTab size={17} /> : row.source === 'bookmark' ? <IconStar size={17} /> : <IconClock size={17} />}</span>
                      <span class="suggest-text">
                        <span class="suggest-title">{row.title || rowLabel(row.url)}</span>
                        <span class="suggest-url">{row.kind === 'tab' ? `Switch to tab · ${rowLabel(row.url)}` : rowLabel(row.url)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {profileId && opts && opts.profiles.length > 1 && (
          <div class="segmented" role="radiogroup" aria-label="Browser profile">
            {opts.profiles.map((p) => {
              const b = profileButton(p, profileId, pendingProfileId, busy);
              return (
                <button
                  key={p.id}
                  role="radio"
                  aria-checked={b.checked}
                  class={b.checked ? 'on' : ''}
                  disabled={b.disabled}
                  onClick={() => b.sends && onProfile(p.id)}
                >
                  {profileLabel(opts, p.id)}
                </button>
              );
            })}
          </div>
        )}
        {mode === 'tabs' && busy !== 'profile' && agentTabId && agentTabId !== currentTabId && (
          <button class="pill small ghost agent-tab" onClick={() => onActivate(agentTabId)}>
            Show agent's tab
          </button>
        )}
        {busy === 'profile' ? (
          <p class="muted center">Switching profile…</p>
        ) : mode === 'bookmarks' ? (
          <BookmarkList profileId={bookmarksProfile(profileId, pendingProfileId)} memory={bookmarkMemory} load={loadBookmarks} onOpen={onOpenUrl} onError={onHint} />
        ) : (
          <ul>
            {tabs.map((t) => (
              <li key={t.id} class={t.id === currentTabId ? 'current' : ''}>
                <button class="tab-main" onClick={() => onActivate(t.id)}>
                  <Favicon src={t.faviconUrl} url={t.url} />
                  <span class="tab-text">
                    <strong>
                      {t.asleep && (
                        <span class="chip tiny" title="Unloaded by the browser to save memory. Opening it reloads the page in a new tab.">
                          asleep
                        </span>
                      )}{' '}
                      {t.title || 'Untitled'}
                    </strong>
                    <small>{t.url}</small>
                  </span>
                </button>
                {closeAction(t) === 'close' ? (
                  <button class="icon" aria-label={`Close ${t.title}`} onClick={() => onClose(t.id)}>
                    <IconClose size={18} />
                  </button>
                ) : (
                  <button class="icon" aria-label={`Close ${t.title}`} aria-disabled="true" title={CLOSE_HINT} onClick={() => onHint(CLOSE_HINT)}>
                    <IconClose size={18} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
