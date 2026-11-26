import type { AgentOptions } from '@beside/protocol';
import { useMemo, useState } from 'preact/hooks';
import { findModel, profileLabel, type RunPrefs } from '../state/options.ts';
import { IconChevronDown } from './icons.tsx';

interface Props {
  opts: AgentOptions | null;
  prefs: RunPrefs;
  onChange: (patch: Partial<RunPrefs>) => void;
}

/** Compact one-line summary shown above the composer for a new session; tap to expand. */
export function RunOptionsSummary({ opts, prefs, onClick }: { opts: AgentOptions | null; prefs: RunPrefs; onClick: () => void }) {
  const model = findModel(opts?.models ?? [], prefs.model);
  const parts = [
    profileLabel(opts, prefs.profileId) || 'Profile',
    model?.name ?? prefs.model?.split('/')[1] ?? 'Default model',
    prefs.effort ?? undefined,
    prefs.fast && model?.fastMode ? 'fast' : undefined,
    prefs.skills.length ? `${prefs.skills.length} skill${prefs.skills.length === 1 ? '' : 's'}` : undefined,
  ].filter(Boolean);
  return (
    <button type="button" class="opts-summary" onClick={onClick} aria-label="New session options">
      {parts.join(' · ')} <IconChevronDown size={14} />
    </button>
  );
}

/** Profile (required), model + effort + fast (required), skills (optional). */
export function RunOptions({ opts, prefs, onChange }: Props) {
  const [skillQuery, setSkillQuery] = useState('');
  const models = opts?.models ?? [];
  const model = findModel(models, prefs.model);
  const byProvider = useMemo(() => {
    const groups = new Map<string, typeof models>();
    for (const m of models) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
    return [...groups];
  }, [models]);
  const levels = model?.thinkingLevels.length ? model.thinkingLevels : ['low', 'medium', 'high'];
  const skills = (opts?.skills ?? []).filter((s) => !skillQuery || s.name.includes(skillQuery.toLowerCase()) || s.description.toLowerCase().includes(skillQuery.toLowerCase()));

  if (!opts) return <div class="opts muted">Loading options…</div>;

  return (
    <div class="opts">
      <label class="opt-label">Profile</label>
      <div class="segmented" role="radiogroup" aria-label="Browser profile">
        {opts.profiles.map((p) => (
          <button
            type="button"
            key={p.id}
            role="radio"
            aria-checked={p.id === prefs.profileId}
            class={p.id === prefs.profileId ? 'on' : ''}
            disabled={!p.connected}
            onClick={() => onChange({ profileId: p.id })}
          >
            {profileLabel(opts, p.id)}
          </button>
        ))}
      </div>

      <label class="opt-label" for="opt-model">
        Model
      </label>
      <div class="row">
        <select
          id="opt-model"
          value={prefs.model ?? ''}
          onChange={(e) => {
            const ref = (e.target as HTMLSelectElement).value;
            const m = findModel(models, ref);
            // Keep the effort if the new model supports it, else fall back to medium/first.
            const effort = m && prefs.effort && !m.thinkingLevels.includes(prefs.effort) ? (m.thinkingLevels.includes('medium') ? 'medium' : m.thinkingLevels[0]) : prefs.effort;
            onChange({ model: ref, effort: effort ?? null });
          }}
        >
          {!model && prefs.model && <option value={prefs.model}>{prefs.model}</option>}
          {byProvider.map(([provider, list]) => (
            <optgroup key={provider} label={provider}>
              {list.map((m) => (
                <option key={m.ref} value={m.ref}>
                  {m.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <select aria-label="Effort" value={prefs.effort ?? 'medium'} onChange={(e) => onChange({ effort: (e.target as HTMLSelectElement).value })}>
          {[...levels, 'ultrabrowse'].map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        {model?.fastMode && (
          <label class="toggle">
            <input type="checkbox" checked={prefs.fast} onChange={(e) => onChange({ fast: (e.target as HTMLInputElement).checked })} />
            fast
          </label>
        )}
      </div>

      {opts.skills.length > 0 && (
        <>
          <label class="opt-label" for="opt-skill-q">
            Skills <small>(optional: a hint to the agent, not enforced)</small>
          </label>
          <input id="opt-skill-q" class="search" placeholder="Filter skills" value={skillQuery} onInput={(e) => setSkillQuery((e.target as HTMLInputElement).value)} />
          <div class="chips scroll">
            {skills.map((s) => {
              const on = prefs.skills.includes(s.name);
              return (
                <button
                  type="button"
                  key={`${s.source}:${s.name}`}
                  class={`chip ${on ? 'on' : ''} ${s.source}`}
                  title={s.description}
                  aria-pressed={on}
                  onClick={() => onChange({ skills: on ? prefs.skills.filter((x) => x !== s.name) : [...prefs.skills, s.name] })}
                >
                  {s.source === 'user' ? '★ ' : ''}
                  {s.name}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
