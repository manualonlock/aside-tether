import type { AgentOptions, ModelInfo, RunMeta, SessionMeta } from '@aside-tether/protocol';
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
      // This connection's skills and models lists no longer count: none is counted or sent until the next one
      // lists them (B-039, B-073).
      setOpts((o) => (o ? { ...o, skills: [], models: [] } : o));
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

const KEY = 'tether.runPrefs.v1';

type Stored = { lastProfileId: string | null; byProfile: Record<string, Omit<RunPrefs, 'profileId'>> };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Stored prefs from `tether.runPrefs.v1`; a missing or corrupt value (e.g. 'null') gives empty prefs. */
export function parseRunPrefs(raw: string | null): Stored {
  const empty: Stored = { lastProfileId: null, byProfile: {} };
  let v: unknown;
  try {
    v = JSON.parse(raw ?? '');
  } catch {
    return empty;
  }
  if (!isObject(v) || !isObject(v.byProfile)) return empty;
  const lastProfileId = v.lastProfileId === null || typeof v.lastProfileId === 'string' ? v.lastProfileId : undefined;
  if (lastProfileId === undefined) return empty;
  const byProfile: Stored['byProfile'] = {};
  for (const [id, per] of Object.entries(v.byProfile)) if (isObject(per)) byProfile[id] = per as Stored['byProfile'][string];
  return { lastProfileId, byProfile };
}

function load(): Stored {
  return parseRunPrefs(safeGet());
}

function safeGet(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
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
  // A saved value that is not a list of names (an older or damaged save) counts as none.
  const savedSkills = Array.isArray(per?.skills) ? per.skills.filter((n): n is string => typeof n === 'string') : [];
  // Chosen skills this connection lists. The saved choice is never pruned by a list: the bridge can publish a
  // brief empty or partial one while Aside updates its folders (B-039).
  const listed = new Set(opts?.skills.map((k) => k.name) ?? []);
  const defaultRef = opts?.defaultModel ? `${opts.defaultModel.provider}/${opts.defaultModel.modelId}` : null;
  // A chosen model, or Aside's default model, counts only while this connection lists it (its provider can be
  // disconnected); else the run sends no model and Aside picks. The saved choice is kept for when it is listed
  // again (B-073).
  const ref = per?.model ?? defaultRef;
  const prefs: RunPrefs = {
    profileId,
    model: ref && opts?.models.some((m) => m.ref === ref) ? ref : null,
    effort: per?.effort ?? opts?.defaultModel?.thinkingLevel ?? null,
    fast: per?.fast ?? opts?.defaultModel?.fastMode ?? false,
    // Only skills the Mac lists on this connection: none until its list has arrived (count, runs; B-039).
    skills: savedSkills.filter((name) => listed.has(name)),
  };
  const update = (patch: Partial<RunPrefs>) => {
    setStored((s) => {
      const pid = patch.profileId !== undefined ? patch.profileId : profileId;
      const base = (pid && s.byProfile[pid]) || { model: prefs.model, effort: prefs.effort, fast: prefs.fast, skills: [] };
      const { profileId: _ignored, ...rest } = patch;
      if (rest.skills) {
        // The picker shows only listed skills: keep saved ones the current list lacks (B-039).
        const had = Array.isArray(base.skills) ? base.skills.filter((n): n is string => typeof n === 'string') : [];
        const picked = rest.skills;
        rest.skills = [...picked, ...had.filter((n) => !listed.has(n) && !picked.includes(n))];
      }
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

/** What a new session's `agent.run` carries from the run prefs (besides the prompt and attachments). */
export function newRunParams(prefs: RunPrefs, opts: AgentOptions | null) {
  const model = findModel(opts?.models ?? [], prefs.model);
  return {
    profileId: prefs.profileId ?? undefined,
    model: prefs.model ?? undefined,
    effort: prefs.effort ?? undefined,
    speed: prefs.fast && model?.fastMode ? ('fast' as const) : undefined,
    skills: prefs.skills.length ? prefs.skills : undefined,
  };
}

/**
 * Effort to keep when the model changes: `ultrabrowse` is offered for every model, so an explicit
 * choice of it stays; another level the new model lacks falls back to medium, else its first level.
 */
export function effortForModel(m: ModelInfo | null, effort: string | null): string | null {
  if (!m || !effort || effort === 'ultrabrowse' || m.thinkingLevels.includes(effort)) return effort;
  return m.thinkingLevels.includes('medium') ? 'medium' : (m.thinkingLevels[0] ?? null);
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

/** Convert a session's stored profile/model into the RunMeta shape used for the first-turn caption. */
export function sessionToRunMeta(s: SessionMeta | null | undefined): RunMeta | undefined {
  if (!s || (!s.profileId && !s.model)) return undefined;
  return {
    ...(s.profileId ? { profileId: s.profileId } : {}),
    ...(s.model ? { model: `${s.model.provider}/${s.model.modelId}`, effort: s.model.thinkingLevel, speed: s.model.fastMode ? 'fast' : undefined } : {}),
  };
}

/** One-line caption under the first prompt: profile, model, effort, fast, and any skills. */
export function formatRunCaption(meta: RunMeta | null | undefined, opts: AgentOptions | null, extraSkills: string[] = []): string | null {
  const model = meta?.model ? (findModel(opts?.models ?? [], meta.model)?.name ?? meta.model.split('/')[1] ?? meta.model) : null;
  const skills = meta?.skills?.length ? meta.skills : extraSkills;
  const parts = [
    profileLabel(opts, meta?.profileId),
    model,
    meta?.effort,
    meta?.speed === 'fast' ? 'fast' : null,
    skills.length ? `skills: ${skills.join(', ')}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}
