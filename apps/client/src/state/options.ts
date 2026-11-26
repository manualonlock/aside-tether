import type { AgentOptions, ModelInfo } from '@beside/protocol';
import { useEffect, useState } from 'preact/hooks';
import type { BridgeConnection, ConnState } from '../net/connection.ts';
import { resolveProfile } from './profile.ts';

/** Profiles, models and skills from the bridge; skills update live when Aside's folders change. */
export function useAgentOptions(conn: BridgeConnection, state: ConnState): AgentOptions | null {
  const [opts, setOpts] = useState<AgentOptions | null>(null);
  useEffect(() => {
    if (state !== 'open') return;
    let alive = true;
    conn.request('agent.options', {}).then((o) => alive && setOpts(o), () => {});
    const offSkills = conn.on('agent.skills', (m) => setOpts((o) => (o ? { ...o, skills: m.skills } : o)));
    const offDriver = conn.on('driver.state', (m) => setOpts((o) => (o ? { ...o, browserProfileId: m.profileId } : o)));
    return () => {
      alive = false;
      offSkills();
      offDriver();
    };
  }, [conn, state]);
  return opts;
}

/** Choices for the next new session. Remembered per profile, so "Home" and "nShift" can differ. */
export interface RunPrefs {
  profileId: string | null;
  model: string | null;
  effort: string | null;
  fast: boolean;
  skills: string[];
}

const KEY = 'beside.runPrefs.v1';

type Stored = { lastProfileId: string | null; byProfile: Record<string, Omit<RunPrefs, 'profileId'>> };

function load(): Stored {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '') as Stored;
  } catch {
    return { lastProfileId: null, byProfile: {} };
  }
}

function save(s: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode: prefs just don't persist */
  }
}

export function useRunPrefs(opts: AgentOptions | null): [RunPrefs, (patch: Partial<RunPrefs>) => void] {
  const [stored, setStored] = useState<Stored>(load);
  // A remembered profile counts only while the bridge lists it as connected (state/profile.ts).
  const { profileId, forget } = resolveProfile(stored.lastProfileId, opts);
  useEffect(() => {
    if (!forget) return;
    // The profile was removed in Aside: drop its id, so it is never sent or saved again.
    setStored((s) => {
      const next: Stored = { ...s, lastProfileId: null };
      save(next);
      return next;
    });
  }, [forget]);
  const per = (profileId && stored.byProfile[profileId]) || null;
  const defaultRef = opts?.defaultModel ? `${opts.defaultModel.provider}/${opts.defaultModel.modelId}` : null;
  const prefs: RunPrefs = {
    profileId,
    model: per?.model ?? defaultRef,
    effort: per?.effort ?? opts?.defaultModel?.thinkingLevel ?? null,
    fast: per?.fast ?? opts?.defaultModel?.fastMode ?? false,
    skills: per?.skills ?? [],
  };
  const update = (patch: Partial<RunPrefs>) => {
    setStored((s) => {
      const pid = patch.profileId !== undefined ? patch.profileId : profileId;
      const base = (pid && s.byProfile[pid]) || { model: prefs.model, effort: prefs.effort, fast: prefs.fast, skills: [] };
      const { profileId: _ignored, ...rest } = patch;
      const next: Stored = {
        lastProfileId: pid,
        byProfile: pid && Object.keys(rest).length ? { ...s.byProfile, [pid]: { ...base, ...rest } } : s.byProfile,
      };
      save(next);
      return next;
    });
  };
  return [prefs, update];
}

/** Model entry for a stored ref, or null if the catalog no longer lists it. */
export function findModel(models: ModelInfo[], ref: string | null): ModelInfo | null {
  return (ref && models.find((m) => m.ref === ref)) || null;
}

export function profileLabel(opts: AgentOptions | null, id: string | undefined | null): string {
  if (!id) return '';
  const p = opts?.profiles.find((x) => x.id === id);
  // "Egor Ena (nShift)" -> "nShift": the part in parentheses is what distinguishes profiles.
  return p ? (/\(([^)]+)\)\s*$/.exec(p.label)?.[1] ?? p.label) : id.slice(0, 6);
}
