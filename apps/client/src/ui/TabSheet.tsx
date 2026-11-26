import type { AgentOptions, TabInfo } from '@beside/protocol';
import { profileLabel } from '../state/options.ts';
import { IconClose, IconPlus } from './icons.tsx';
import { Favicon } from './tabs.tsx';

interface Props {
  tabs: TabInfo[];
  currentTabId: string | null;
  opts: AgentOptions | null;
  /** Profile whose tabs are listed; null when the driver has no profile notion (CDP). */
  profileId: string | null;
  busy: 'new-tab' | 'profile' | null;
  onProfile: (id: string) => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  onDismiss: () => void;
}

export function TabSheet({ tabs, currentTabId, opts, profileId, busy, onProfile, onActivate, onClose, onNew, onDismiss }: Props) {
  return (
    <div class="scrim" onClick={onDismiss}>
      <section class="sheet tabsheet" role="dialog" aria-label="Tabs" onClick={(e) => e.stopPropagation()}>
        <div class="sheet-head">
          <h2>Tabs</h2>
          <button class="pill" onClick={onNew} disabled={busy !== null}>
            {busy === 'new-tab' ? (
              'Opening…'
            ) : (
              <>
                <IconPlus size={16} /> New
              </>
            )}
          </button>
        </div>
        {profileId && opts && opts.profiles.length > 1 && (
          <div class="segmented" role="radiogroup" aria-label="Browser profile">
            {opts.profiles.map((p) => (
              <button
                key={p.id}
                role="radio"
                aria-checked={p.id === profileId}
                class={p.id === profileId ? 'on' : ''}
                disabled={!p.connected || busy !== null}
                onClick={() => p.id !== profileId && onProfile(p.id)}
              >
                {profileLabel(opts, p.id)}
              </button>
            ))}
          </div>
        )}
        {busy === 'profile' ? (
          <p class="muted center">Switching profile…</p>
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
                <button class="icon" aria-label={`Close ${t.title}`} onClick={() => onClose(t.id)}>
                  <IconClose size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
