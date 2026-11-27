import type { AgentOptions, TabInfo } from '@aside-tether/protocol';
import { profileLabel } from '../state/options.ts';
import { CLOSE_HINT, closeAction, profileButton } from '../state/tab-sheet.ts';
import { IconClose, IconPlus, IconSettings } from './icons.tsx';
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
  onProfile: (id: string) => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Explain something without a request (✕ on a tab the bridge cannot close). */
  onHint: (msg: string) => void;
  onNew: () => void;
  onSettings: () => void;
  onDismiss: () => void;
}

export function TabSheet({ tabs, currentTabId, opts, profileId, pendingProfileId, agentTabId, busy, onProfile, onActivate, onClose, onHint, onNew, onSettings, onDismiss }: Props) {
  return (
    <div class="scrim" onClick={onDismiss}>
      <section class="sheet tabsheet" role="dialog" aria-label="Tabs" onClick={(e) => e.stopPropagation()}>
        <div class="sheet-head">
          <h2>Tabs</h2>
          <button class="icon settings-open" aria-label="Settings" onClick={onSettings}>
            <IconSettings />
          </button>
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
        {busy !== 'profile' && agentTabId && agentTabId !== currentTabId && (
          <button class="pill small ghost agent-tab" onClick={() => onActivate(agentTabId)}>
            Show agent's tab
          </button>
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
