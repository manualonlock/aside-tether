import type { AgentOptions, BookmarkNode, TabInfo } from '@aside-tether/protocol';
import { bookmarksProfile, type BookmarkMemory, type TabSheetMode } from '../state/bookmarks.ts';
import { profileLabel } from '../state/options.ts';
import { CLOSE_HINT, closeAction, profileButton } from '../state/tab-sheet.ts';
import { BookmarkList } from './BookmarkList.tsx';
import { IconClose, IconPlus } from './icons.tsx';
import { Favicon } from './tabs.tsx';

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
  /** Open a bookmark in a new tab of the streamed profile. */
  onOpenUrl: (url: string) => void;
  onProfile: (id: string) => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Explain something without a request (✕ on a tab the bridge cannot close). */
  onHint: (msg: string) => void;
  onNew: () => void;
  onDismiss: () => void;
}

export function TabSheet({ tabs, currentTabId, opts, profileId, pendingProfileId, agentTabId, busy, mode, onMode, loadBookmarks, bookmarkMemory, onOpenUrl, onProfile, onActivate, onClose, onHint, onNew, onDismiss }: Props) {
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
          <button class="pill" onClick={onNew} disabled={busy !== null} aria-busy={busy === 'new-tab'}>
            {busy === 'new-tab' ? (
              <>
                <span class="spinner" aria-hidden="true" /> Opening…
              </>
            ) : (
              <>
                <IconPlus size={16} /> New
              </>
            )}
          </button>
        </div>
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
