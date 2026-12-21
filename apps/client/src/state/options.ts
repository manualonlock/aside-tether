import type { AgentOptions, ModelInfo, ProfileInfo, RunMeta, SessionMeta } from '@aside-tether/protocol';
import { useEffect, useState } from 'preact/hooks';
import type { BridgeConnection, ConnState } from '../net/connection.ts';
import { resolveProfile } from './profile.ts';

/** Profiles, models and skills from the bridge; skills update live when Aside's folders change. */
export function useAgentOptions(conn: BridgeConnection, state: ConnState): AgentOptions | null {
  const [opts, setOpts] = useState<AgentOptions | null>(null);
  useEffect(() => {
    if (state !== 'open') return;
    let alive = true;
    // Newest request wins: an account switch can ask again while the first answer is on its way.
    let asked = 0;
    const load = () => {
      const n = ++asked;
      conn.request('agent.options', {}).then((o) => alive && n === asked && setOpts(o), () => {});
    };
    load();
    const offSkills = conn.on('agent.skills', (m) => setOpts((o) => (o ? withSkills(o, m.skills, m.accountId) : o)));
    const offDriver = conn.on('driver.state', (m) => setOpts((o) => (o ? { ...o, browserProfileId: m.profileId } : o)));
    // The bridge moved to another Aside account: its models and skills are now the top-level ones.
    const offAccount = conn.on('agent.account', load);
    return () => {
      alive = false;
      offSkills();
      offDriver();
      offAccount();
      // This connection's skills and models lists no longer count: none is counted or sent until the next one
      // lists them (B-039, B-073).
      // Every account's lists too: a profile of another account would show them through optionsForProfile.
      setOpts((o) => (o ? { ...o, skills: [], models: [], ...(o.accounts ? { accounts: o.accounts.map((a) => ({ ...a, skills: [], models: [] })) } : {}) } : o));
    };
  }, [conn, state]);
  return opts;
}

/** A skills update: of one account (`accountId`, multi-account Macs) or of the browser's account (none). */
export function withSkills(o: AgentOptions, skills: AgentOptions['skills'], accountId?: number): AgentOptions {
  if (accountId === undefined) return { ...o, skills };
  const accounts = o.accounts?.map((a) => (a.accountId === accountId ? { ...a, skills } : a));
  return { ...o, ...(accounts ? { accounts } : {}), ...(o.accountId === accountId || o.accountId === undefined ? { skills } : {}) };
}

/**
 * The options a new session in this profile gets: with several Aside accounts, the models, default
 * model and skills of the profile's account (a Claude subscription may be in only one of them).
 */
export function optionsForProfile(opts: AgentOptions | null, profileId: string | null | undefined): AgentOptions | null {
  if (!opts?.accounts || !profileId) return opts;
  const accountId = opts.profiles.find((p) => p.id === profileId)?.accountId;
  const account = accountId === undefined ? undefined : opts.accounts.find((a) => a.accountId === accountId);
  if (!account || account.accountId === opts.accountId) return opts;
  return { ...opts, accountId: account.accountId, models: account.models, defaultModel: account.defaultModel, skills: account.skills };
}

/**
 * Prefs moved to a profile of another Aside account: a model that account does not list is dropped
 * (Aside then picks the account's default), since it would fail every run there. One account: unchanged.
 */
export function retargetPrefs(prefs: RunPrefs, opts: AgentOptions | null): RunPrefs {
  const scoped = optionsForProfile(opts, prefs.profileId);
  if (!scoped?.accounts || !prefs.model || scoped.models.some((m) => m.ref === prefs.model)) return prefs;
  return { ...prefs, model: null, fast: false };
}

/** Profiles by Aside account, in the bridge's order (the current account first); one group without accounts. */
export function profileGroups(profiles: ProfileInfo[]): { accountId: number | null; name: string; profiles: ProfileInfo[] }[] {
  const groups: { accountId: number | null; name: string; profiles: ProfileInfo[] }[] = [];
  for (const p of profiles) {
    const accountId = p.accountId ?? null;
    let g = groups.find((x) => x.accountId === accountId);
    if (!g) groups.push((g = { accountId, name: p.accountName ?? '', profiles: [] }));
    g.profiles.push(p);
  }
  return groups;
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

export function useRunPrefs(all: AgentOptions | null): [RunPrefs, (patch: Partial<RunPrefs>) => void] {
  const [stored, setStored] = useState<Stored>(load);
  // A remembered profile counts only while the bridge lists it as connected (state/profile.ts).
  const { profileId, forget } = resolveProfile(stored.lastProfileId, all);
  // Models and skills are those of the profile's Aside account.
  const opts = optionsForProfile(all, profileId);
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
  if (!p) return id.slice(0, 6);
  const label = shortLabel(p.label);
  // Same name in another Aside account: the account tells them apart.
  const clash = p.accountName && opts!.profiles.some((x) => x.id !== p.id && x.accountId !== p.accountId && shortLabel(x.label) === label);
  return clash ? `${label} · ${p.accountName}` : label;
}

/** "Egor Ena (nShift)" -> "nShift": the part in parentheses is what distinguishes profiles. */
function shortLabel(label: string): string {
  return /\(([^)]+)\)\s*$/.exec(label)?.[1] ?? label;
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
