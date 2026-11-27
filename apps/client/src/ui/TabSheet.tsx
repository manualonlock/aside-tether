import type { AgentOptions, TabInfo, VideoCodec } from '@aside-tether/protocol';
import { profileLabel } from '../state/options.ts';
import { CLOSE_HINT, closeAction, profileButton } from '../state/tab-sheet.ts';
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
  /** The Video setting; null when the bridge has no H.264. `supported: false`: this browser cannot decode it. */
  video: { value: VideoCodec; supported: boolean; onChange: (c: VideoCodec) => void } | null;
  /** Live numbers of the stream ("H.264 · 15 fps · 55 ms · 714 kbit/s"); null when nothing streams. */
  stats: string | null;
  busy: 'new-tab' | 'profile' | null;
  onProfile: (id: string) => void;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Explain something without a request (✕ on a tab the bridge cannot close). */
  onHint: (msg: string) => void;
  onNew: () => void;
  onDismiss: () => void;
}

export function TabSheet({ tabs, currentTabId, opts, profileId, pendingProfileId, agentTabId, video, stats, busy, onProfile, onActivate, onClose, onHint, onNew, onDismiss }: Props) {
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
        {(video || stats) && (
          <div class="video-row">
            {video && !video.supported && <p class="muted video-stats">H.264 isn't available in this browser (no WebCodecs H.264 decoder).</p>}
            {video?.supported && (
              <div class="segmented" role="radiogroup" aria-label="Video">
                {(['jpeg', 'h264'] as const).map((c) => (
                  <button key={c} role="radio" aria-checked={video.value === c} class={video.value === c ? 'on' : ''} onClick={() => video.onChange(c)}>
                    {c === 'jpeg' ? 'JPEG' : 'H.264'}
                  </button>
                ))}
              </div>
            )}
            {stats && <p class="muted video-stats">{stats}</p>}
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
