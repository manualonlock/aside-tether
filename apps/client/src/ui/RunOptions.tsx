import type { AgentOptions } from '@aside-tether/protocol';
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import { profileGroups, profileLabel, type RunPrefs } from '../state/options.ts';
import { effortHint, effortLabel, effortLevels, followsDefault, defaultModel, modelsByProvider, pickModel, shortModelName, shownEffort, shownModel, skillRows } from '../state/run-pickers.ts';
import { IconBolt, IconCheck, IconChevronDown, IconClose, IconCompass, IconGauge, IconSearch, IconSparkle, IconStar, IconTab, IconUser, IconWand } from './icons.tsx';
import { ProviderLogo, providerLabel } from './provider-logos.tsx';

type Change = (patch: Partial<RunPrefs>) => void;
type Sheet = 'model' | 'effort' | 'skills' | null;

/**
 * Pickers open on document.body: the chat card is glass (backdrop-filter), which would otherwise
 * be the containing block of a fixed scrim and clip it to the card.
 */
export function Portal({ children }: { children: ComponentChildren }) {
  return typeof document === 'undefined' ? <>{children}</> : createPortal(<>{children}</>, document.body);
}

/** A floating glass bottom sheet with a title and a close (or Done) button. */
function PickerSheet({ title, onClose, done, top, children, class: cls = '' }: { title: string; onClose: () => void; done?: string; top?: ComponentChildren; children: ComponentChildren; class?: string }) {
  const ref = useRef<HTMLElement>(null);
  // Modal: the app behind is inert, focus moves into the sheet, Escape closes, focus returns to the chip.
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const app = document.getElementById('app');
    app?.setAttribute('inert', '');
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      app?.removeAttribute('inert');
      back?.focus?.();
    };
  }, []);
  return (
    <Portal>
      <div class="scrim picker-scrim" onClick={onClose}>
        <section ref={ref} tabIndex={-1} class={`sheet picker ${cls}`} role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
          <div class="sheet-head">
            <h2>{title}</h2>
            {done ? (
              <button type="button" class="pill small picker-done" onClick={onClose}>
                {done}
              </button>
            ) : (
              <button type="button" class="icon" aria-label="Close" onClick={onClose}>
                <IconClose size={18} />
              </button>
            )}
          </div>
          {top}
          <div class="picker-body">{children}</div>
        </section>
      </div>
    </Portal>
  );
}

/** One choice in a picker: icon, label, optional hint, a check when it is the current one. */
function PickRow({ on, icon, label, hint, badge, disabled, onPick }: { on: boolean; icon?: ComponentChildren; label: string; hint?: string; badge?: string; disabled?: boolean; onPick: () => void }) {
  return (
    <li>
      <button type="button" class={`pick-row${on ? ' on' : ''}`} role="menuitemradio" aria-checked={on} disabled={disabled} onClick={onPick}>
        {icon && <span class="pick-icon">{icon}</span>}
        <span class="pick-text">
          <span>
            {label}
            {badge && <span class="pick-badge">{badge}</span>}
          </span>
          {hint && <small>{hint}</small>}
        </span>
        <span class="pick-check" aria-hidden="true">
          {on && <IconCheck size={16} />}
        </span>
      </button>
    </li>
  );
}

function ModelSheet({ opts, prefs, onChange, onClose }: { opts: AgentOptions; prefs: RunPrefs; onChange: Change; onClose: () => void }) {
  const def = defaultModel(opts);
  const usesDefault = followsDefault(opts, prefs);
  const pick = (ref: string | null) => {
    onChange(pickModel(opts, prefs, ref));
    onClose();
  };
  return (
    <PickerSheet title="Model" onClose={onClose}>
      <ul class="pick-list">
        {def.name && (
          <PickRow on={usesDefault} icon={<IconSparkle size={18} />} label="Aside default" hint={def.name} onPick={() => pick(null)} />
        )}
      </ul>
      {modelsByProvider(opts.models).map(([provider, list]) => (
        <div key={provider} class="pick-group">
          <h3 class="pick-group-head">
            {providerLabel(provider)}
          </h3>
          <ul class="pick-list">
            {list.map((m) => (
              <PickRow key={m.ref} on={!usesDefault && prefs.model === m.ref} icon={<ProviderLogo provider={m.provider} model={m.id} size={18} />} label={m.name} badge={m.fastMode ? 'Fast' : undefined} onPick={() => pick(m.ref)} />
            ))}
          </ul>
        </div>
      ))}
    </PickerSheet>
  );
}

function EffortSheet({ opts, prefs, onChange, onClose }: { opts: AgentOptions; prefs: RunPrefs; onChange: Change; onClose: () => void }) {
  const levels = effortLevels(shownModel(opts, prefs).model);
  const current = shownEffort(opts, prefs);
  const pick = (effort: string) => {
    onChange({ effort });
    onClose();
  };
  return (
    <PickerSheet title="Effort" onClose={onClose}>
      <ul class="pick-list">
        {levels.map((l) => (
          <PickRow key={l} on={current === l} icon={<IconGauge size={18} />} label={effortLabel(l)} hint={effortHint(l)} onPick={() => pick(l)} />
        ))}
      </ul>
      <ul class="pick-list pick-apart">
        <PickRow on={current === 'ultrabrowse'} icon={<IconCompass size={18} />} label={effortLabel('ultrabrowse')} hint={effortHint('ultrabrowse')} onPick={() => pick('ultrabrowse')} />
      </ul>
    </PickerSheet>
  );
}

function SkillsSheet({ opts, prefs, onChange, onClose }: { opts: AgentOptions; prefs: RunPrefs; onChange: Change; onClose: () => void }) {
  const [q, setQ] = useState('');
  const rows = skillRows(opts.skills, prefs.skills, q);
  const toggle = (name: string) => onChange({ skills: prefs.skills.includes(name) ? prefs.skills.filter((x) => x !== name) : [...prefs.skills, name] });
  return (
    <PickerSheet
      title="Skills"
      onClose={onClose}
      done={prefs.skills.length ? `Done (${prefs.skills.length})` : 'Done'}
      class="skills-picker"
      top={
        <>
          <p class="picker-note">Optional guidance for this session. The agent sees them as a hint.</p>
          <label class="picker-search">
            <IconSearch size={17} />
            <input type="search" value={q} placeholder="Search skills" aria-label="Search skills" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
          </label>
        </>
      }
    >
      <ul class="pick-list">
        {rows.map((s) => {
          const on = prefs.skills.includes(s.name);
          return (
            <li key={`${s.source}:${s.name}`}>
              <button type="button" class={`pick-row${on ? ' on' : ''}`} role="menuitemcheckbox" aria-checked={on} onClick={() => toggle(s.name)}>
                <span class="pick-icon">{s.source === 'user' ? <IconStar size={17} /> : <IconWand size={17} />}</span>
                <span class="pick-text">
                  <span>{s.name}</span>
                  {s.description && <small class="clamp">{s.description}</small>}
                </span>
                <span class={`check ${on ? 'on' : ''}`} aria-hidden="true">
                  {on && <IconCheck size={14} />}
                </span>
              </button>
            </li>
          );
        })}
        {!rows.length && <li class="muted small center picker-empty">No skills match “{q}”.</li>}
      </ul>
    </PickerSheet>
  );
}

/**
 * Model · effort · fast · skills as chips (T3 Code style): inside the composer's toolbar for a new
 * session, or as the routine editor's run settings (`form`). Each chip opens its picker. `compact`:
 * the effort is only its icon, so the model name fits next to an existing chat's other tools.
 */
export function RunControls({ opts, prefs, onChange, skills: withSkills = true, form = false, compact = false }: { opts: AgentOptions | null; prefs: RunPrefs; onChange: Change; skills?: boolean; form?: boolean; compact?: boolean }) {
  const [sheet, setSheet] = useState<Sheet>(null);
  if (!opts) return <span class="muted small">Loading options…</span>;
  const shown = shownModel(opts, prefs);
  const effort = shownEffort(opts, prefs);
  const fastOffered = !!shown.model?.fastMode;
  const n = prefs.skills.length;
  const open = (s: Sheet) => {
    const el = document.activeElement as HTMLElement | null;
    if (el?.matches('textarea, input')) el.blur(); // the phone keyboard must not cover the sheet
    setSheet(s);
  };
  return (
    <div class={`run-controls${form ? ' form' : ''}`}>
      <button type="button" class="run-chip model" aria-label={`Model: ${shown.name}`} onClick={() => open('model')}>
        <ProviderLogo provider={shown.provider} model={shown.model?.id ?? shown.name} size={16} />
        <span class="run-chip-text">{form ? shown.name : shortModelName(shown.name)}</span>
        {form && <IconChevronDown size={14} />}
      </button>
      <button type="button" class={`run-chip effort${effort === 'ultrabrowse' ? ' on' : ''}`} aria-label={`Effort: ${effortLabel(effort)}`} onClick={() => open('effort')}>
        {effort === 'ultrabrowse' ? <IconCompass size={16} /> : <IconGauge size={16} />}
        {!compact && <span class="run-chip-text">{effortLabel(effort, !form)}</span>}
        {form && <IconChevronDown size={14} />}
      </button>
      {fastOffered && (
        <button type="button" class={`run-chip fast${prefs.fast ? ' on' : ''}`} aria-pressed={prefs.fast} aria-label="Fast" title="Fast mode" onClick={() => onChange({ fast: !prefs.fast })}>
          <IconBolt size={16} filled={prefs.fast} />
          {form && <span class="run-chip-text">Fast</span>}
        </button>
      )}
      {withSkills && opts.skills.length > 0 && (
        <button type="button" class={`run-chip skills${n ? ' on' : ''}`} aria-label={n ? `Skills: ${n} chosen` : 'Skills'} title="Skills" onClick={() => open('skills')}>
          <IconWand size={16} />
          {n > 0 && <span class="run-chip-count">{n}</span>}
        </button>
      )}
      {sheet === 'model' && <ModelSheet opts={opts} prefs={prefs} onChange={onChange} onClose={() => setSheet(null)} />}
      {sheet === 'effort' && <EffortSheet opts={opts} prefs={prefs} onChange={onChange} onClose={() => setSheet(null)} />}
      {sheet === 'skills' && <SkillsSheet opts={opts} prefs={prefs} onChange={onChange} onClose={() => setSheet(null)} />}
    </div>
  );
}

/**
 * Browser profile: a glass segmented control (a disconnected profile stays visible, disabled). With
 * several Aside accounts, one control per account under its name: each has its own models and skills.
 */
function ProfilePicker({ opts, prefs, onChange }: { opts: AgentOptions; prefs: RunPrefs; onChange: Change }) {
  const groups = profileGroups(opts.profiles);
  const seg = (profiles: AgentOptions['profiles'], label: string) => (
    <div class="segmented profile-seg" role="radiogroup" aria-label={label}>
      {profiles.map((p) => (
        <button type="button" key={p.id} role="radio" aria-checked={p.id === prefs.profileId} class={p.id === prefs.profileId ? 'on' : ''} disabled={!p.connected} onClick={() => onChange({ profileId: p.id })}>
          {profileLabel(opts, p.id)}
        </button>
      ))}
    </div>
  );
  if (groups.length < 2) return seg(opts.profiles, 'Browser profile');
  return (
    <div class="profile-groups">
      {groups.map((g) => (
        <div class="profile-group" key={g.accountId ?? 'none'}>
          <span class="profile-account">{g.name || 'Account'}</span>
          {seg(g.profiles, `Browser profile in ${g.name || 'this account'}`)}
        </div>
      ))}
    </div>
  );
}

export interface Suggestion {
  label: string;
  icon: 'page' | 'tabs';
  onPick: () => void;
}

/**
 * The new session's empty state, above the composer: where it runs (profile) and a few starting
 * prompts. Suggestions only fill the prompt; nothing is sent until the user does.
 */
export function NewSessionIntro({ opts, prefs, onChange, suggestions }: { opts: AgentOptions | null; prefs: RunPrefs; onChange: Change; suggestions: Suggestion[] }) {
  const profile = profileLabel(opts, prefs.profileId);
  return (
    <div class="new-intro">
      <div class="new-intro-head">
        <span class="new-intro-mark" aria-hidden="true">
          <IconSparkle size={22} />
        </span>
        <h3>{profile ? `New session in ${profile}` : 'New session'}</h3>
        <p>Runs in this browser profile, with its tabs and logins.</p>
      </div>
      {opts && opts.profiles.length > 1 && (
        <div class="new-intro-profile">
          <span class="new-intro-label">
            <IconUser size={15} /> Profile
          </span>
          <ProfilePicker opts={opts} prefs={prefs} onChange={onChange} />
        </div>
      )}
      {suggestions.length > 0 && (
        <ul class="suggestions" aria-label="Suggestions">
          {suggestions.map((s) => (
            <li key={s.label}>
              <button type="button" class="suggestion" onClick={s.onPick}>
                <span class="suggestion-icon">{s.icon === 'page' ? <IconSparkle size={17} /> : <IconTab size={17} />}</span>
                {s.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The routine editor's run settings: profile, then the same model / effort / fast pickers as the composer. */
export function RunOptions({ opts, prefs, onChange }: { opts: AgentOptions | null; prefs: RunPrefs; onChange: Change }) {
  if (!opts) return <div class="opts muted">Loading options…</div>;
  return (
    <div class="opts">
      <label class="opt-label">Profile</label>
      <ProfilePicker opts={opts} prefs={prefs} onChange={onChange} />
      <label class="opt-label">Model</label>
      <RunControls opts={opts} prefs={prefs} onChange={onChange} skills={false} form />
    </div>
  );
}
