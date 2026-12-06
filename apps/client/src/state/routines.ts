import {
  MIN_EVERY_MINUTES,
  formatNextRun,
  localTimeZone,
  nextRun,
  parseLocal,
  scheduleError,
  toLocalInput,
  zonePlace,
  type AgentSessionSummary,
  type AnyRoutine,
  type AsideRoutineSummary,
  type AgentOptions,
  type RoutineDraft,
  type RoutineRun,
  type RunMeta,
  type RoutineSchedule,
  type RoutineSummary,
} from '@aside-tether/protocol';
import { newRunKey } from './chat.ts';
import type { RunPrefs } from './options.ts';
import { shownModel } from './run-pickers.ts';

/** Sessions sheet: the list on screen (M17). */
export type SessionsMode = 'sessions' | 'routines';
const MODE_KEY = 'tether.sessionsMode';

export function loadSessionsMode(): SessionsMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'routines' ? 'routines' : 'sessions';
  } catch {
    return 'sessions';
  }
}

export function saveSessionsMode(mode: SessionsMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* private mode: the choice is just not remembered */
  }
}

/** Where the Routines view is: the list, one routine, or the editor (new, edit, or a copy of an Aside routine). */
export type RoutineNav =
  | { kind: 'list' }
  | { kind: 'detail'; id: string; source: 'tether' | 'aside'; name: string }
  | { kind: 'edit'; routine?: RoutineSummary; copyOf?: AsideRoutineSummary; seed?: RoutineSeed; fromChat?: boolean };

/**
 * Where Cancel (and the header's Back) in the editor goes: the routine being edited, else the list;
 * null for an editor opened by "Repeat as routine…" in a chat, which goes back to that chat (B-101).
 */
export function editorBack(nav: Extract<RoutineNav, { kind: 'edit' }>): RoutineNav | null {
  if (nav.fromChat) return null;
  return nav.routine ? { kind: 'detail', id: nav.routine.id, source: 'tether', name: nav.routine.name } : { kind: 'list' };
}

/** What "Repeat as routine…" in a chat hands the editor: the session's prompt and run options. */
export interface RoutineSeed {
  name: string;
  prompt: string;
  meta?: RunMeta;
}

/**
 * The editor's start for a chat: the first user prompt when the whole conversation is loaded (the
 * task as it was given), else the last one loaded (the first is not known). Null when nobody wrote one.
 */
export function routineSeed(prompts: (string | null | undefined)[], complete: boolean, meta: RunMeta | undefined): RoutineSeed | null {
  const asked = prompts.map((p) => p?.trim()).filter((p): p is string => !!p);
  const prompt = complete ? asked[0] : asked[asked.length - 1];
  if (!prompt) return null;
  const line = prompt.split('\n')[0]!.trim();
  return { name: (line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line).slice(0, 80), prompt: prompt.slice(0, 10_000), ...(meta ? { meta } : {}) };
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "in 3h", "in 12 min", "in 2d"; "now" when due. */
export function relIn(iso: string, now: number): string {
  const s = (Date.parse(iso) - now) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'now';
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}

/** "Today 09:00", "Yesterday 18:30", "Thu 4 Dec 09:00". */
export function runStart(iso: string, now: number): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(now);
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(today) - dayStart(d)) / 86_400_000);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
}

/** "45s", "3m 12s", "1h 4m"; empty while running or unknown. */
export function duration(run: Pick<RoutineRun, 'startedAt' | 'endedAt'> & { status?: string }): string {
  if (!run.endedAt || run.status === 'skipped') return '';
  const s = Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Status dot of a run: green ok, red failed, pulsing live; stopped, skipped and missed are quiet, each its own shape. */
export type RunDot = 'live' | 'ok' | 'bad' | 'stopped' | 'skipped' | 'missed';
export function runDot(run: Pick<RoutineRun, 'status'>): RunDot {
  switch (run.status) {
    case 'running':
      return 'live';
    case 'ok':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'stopped':
      return 'stopped';
    case 'skipped':
      return 'skipped';
    default:
      return 'missed';
  }
}

/** Second line of a run row: the answer, the error, or what happened. */
export function runNote(run: RoutineRun): string {
  if (run.status === 'skipped') {
    const why = `Skipped — ${run.summary ?? 'previous run still going'}`;
    if (!run.count || run.count < 2) return why;
    const last = run.endedAt ? new Date(run.endedAt) : null;
    return `${why} · ${run.count} times${last && Number.isFinite(last.getTime()) ? `, last ${pad(last.getHours())}:${pad(last.getMinutes())}` : ''}`;
  }
  if (run.status === 'missed') return 'Missed while the bridge was off';
  if (run.status === 'running') return run.summary ?? 'Running…';
  if (run.status === 'stopped') return run.summary ? `Stopped — ${run.summary}` : 'Stopped';
  return run.summary ?? (run.status === 'failed' ? 'Failed' : '');
}

/** Card line 2: "Every 20 min · in 3h", "Weekdays · 09:00 · Paused". */
export function scheduleLine(r: AnyRoutine, now: number): string {
  const what = r.scheduleText ?? (r.source === 'aside' ? (r.rrule ?? 'Custom schedule') : '');
  if (r.source === 'tether') {
    if (!r.enabled) return `${what} · Paused`;
    return r.nextRunAt ? `${what} · ${relIn(r.nextRunAt, now)}` : what;
  }
  if (r.status === 'paused') return `${what} · Paused`;
  if (!asideActive(r)) return `${what} · Finished`;
  return r.nextRunAt ? `${what} · ${relIn(r.nextRunAt, now)}` : what;
}

export const asideActive = (r: AsideRoutineSummary) => r.status === 'active' || r.status === 'paused';

/** Aside routines to list: active and paused, plus the rest only on "Show finished". */
export function visibleAside(list: AsideRoutineSummary[], showFinished: boolean): { shown: AsideRoutineSummary[]; finished: number } {
  const finished = list.filter((r) => !asideActive(r)).length;
  return { shown: showFinished ? list : list.filter(asideActive), finished };
}

/** A run row's session, as a card would open it (title: the routine's name). */
export function runSession(run: RoutineRun, r: AnyRoutine): AgentSessionSummary | null {
  if (!run.sessionId) return null;
  const model = r.source === 'aside' ? r.model : undefined;
  return {
    id: run.sessionId,
    title: r.name,
    status: run.status === 'running' ? 'running' : 'idle',
    createdAt: run.startedAt,
    updatedAt: run.endedAt ?? run.startedAt,
    ...(r.profileId ? { profileId: r.profileId } : {}),
    ...(model ? { model } : {}),
  };
}

// ---------------------------------------------------------------- editor

export type ScheduleKind = RoutineSchedule['kind'];

export interface RoutineForm {
  name: string;
  prompt: string;
  kind: ScheduleKind;
  /** once: YYYY-MM-DD and HH:MM */
  date: string;
  time: string;
  /** every: a whole number of `unit` */
  every: string;
  unit: 'min' | 'h';
  /** weekly: 0 = Sunday */
  days: number[];
  continueSession: boolean;
}

/**
 * A blank form: daily at the next full hour, once tomorrow at that hour. `timeZone`: the bridge's, whose
 * wall clock a routine's times are (the phone's own when not given).
 */
export function blankForm(now: number, timeZone?: string): RoutineForm {
  // The bridge's wall clock now; calendar math in UTC fields, so no DST day of the phone's zone moves it.
  const [y, mo, dd, hh] = toLocalInput(new Date(now), timeZone).split(/[-T:]/).map(Number) as [number, number, number, number];
  const tomorrow = new Date(Date.UTC(y, mo - 1, dd + 1));
  return {
    name: '',
    prompt: '',
    kind: 'daily',
    date: tomorrow.toISOString().slice(0, 10),
    time: `${pad((hh + 1) % 24)}:00`,
    every: '30',
    unit: 'min',
    days: [1, 2, 3, 4, 5],
    continueSession: false,
  };
}

export function formFromRoutine(r: Pick<RoutineSummary, 'name' | 'prompt' | 'schedule' | 'continueSession'>, now: number, timeZone?: string): RoutineForm {
  const f = { ...blankForm(now, timeZone), name: r.name, prompt: r.prompt, continueSession: !!r.continueSession };
  const s = r.schedule;
  switch (s.kind) {
    case 'once': {
      const at = parseLocal(s.at, timeZone);
      return { ...f, kind: 'once', ...(at ? { date: s.at.slice(0, 10), time: s.at.slice(11, 16) } : {}) };
    }
    case 'every':
      return { ...f, kind: 'every', ...(s.minutes % 60 === 0 ? { every: String(s.minutes / 60), unit: 'h' as const } : { every: String(s.minutes), unit: 'min' as const }) };
    case 'daily':
      return { ...f, kind: 'daily', time: s.time };
    case 'weekly':
      return { ...f, kind: 'weekly', days: [...s.days], time: s.time };
  }
}

/** The form's schedule (it may still be invalid: see `formErrors`). */
export function formSchedule(f: RoutineForm): RoutineSchedule {
  switch (f.kind) {
    case 'once':
      return { kind: 'once', at: `${f.date}T${f.time}` };
    case 'every': {
      const n = /^\d+$/.test(f.every.trim()) ? Number(f.every.trim()) : NaN;
      return { kind: 'every', minutes: f.unit === 'h' ? n * 60 : n };
    }
    case 'daily':
      return { kind: 'daily', time: f.time };
    case 'weekly':
      return { kind: 'weekly', days: [...f.days].sort((a, b) => a - b), time: f.time };
  }
}

export interface FormErrors {
  name?: string;
  prompt?: string;
  schedule?: string;
}

/**
 * `current`: the stored schedule of the routine being edited; a `once` left as it is may be in the past (rename, new prompt).
 * `timeZone`: the bridge's; a `once` must be in the future on its clock, as the bridge checks it.
 */
export function formErrors(f: RoutineForm, now: number, current?: RoutineSchedule, timeZone?: string): FormErrors {
  const e: FormErrors = {};
  if (!f.name.trim()) e.name = 'Name the routine';
  else if (f.name.trim().length > 80) e.name = 'At most 80 characters';
  if (!f.prompt.trim()) e.prompt = 'Write what the agent should do';
  else if (f.prompt.trim().length > 10_000) e.prompt = 'At most 10,000 characters';
  const err = scheduleCheck(f, now, current, timeZone);
  if (err) e.schedule = f.kind === 'every' && err.startsWith('At least') ? `At least every ${MIN_EVERY_MINUTES} min` : err;
  return e;
}

/** The form's schedule problem, with the same exemption for an unchanged stored schedule as the bridge. */
function scheduleCheck(f: RoutineForm, now: number, current: RoutineSchedule | undefined, timeZone: string | undefined): string | null {
  const s = formSchedule(f);
  return scheduleError(s, current && JSON.stringify(s) === JSON.stringify(current) ? undefined : new Date(now), timeZone);
}

/**
 * "Next run: Mon 8 Dec, 09:00", or the schedule's problem. With the bridge's `timeZone` the time is its
 * wall clock, and named so when the phone is in another zone: "… 09:00 (Mac's time, Warsaw)".
 */
export function nextRunLine(f: RoutineForm, now: number, current?: RoutineSchedule, timeZone?: string): string {
  const s = formSchedule(f);
  const err = scheduleCheck(f, now, current, timeZone);
  if (err) return err;
  const next = nextRun(s, new Date(now), new Date(now), timeZone);
  if (!next) return 'No run left';
  const zone = timeZone && timeZone !== localTimeZone() ? ` (Mac's time, ${zonePlace(timeZone)})` : '';
  return `Next run: ${formatNextRun(next, timeZone)}${zone}`;
}

/** Whether Fast can go with the routine: the model it will run on (the pinned one, else Aside's default) has fast mode, as the chip is offered. */
export function routineFastOk(opts: AgentOptions | null, prefs: RunPrefs): boolean {
  return !!shownModel(opts, prefs).model?.fastMode;
}

export function formDraft(f: RoutineForm, prefs: RunPrefs, fastOk: boolean): RoutineDraft {
  return {
    name: f.name.trim(),
    prompt: f.prompt.trim(),
    schedule: formSchedule(f),
    ...(prefs.profileId ? { profileId: prefs.profileId } : {}),
    ...(prefs.model ? { model: prefs.model } : {}),
    ...(prefs.effort ? { effort: prefs.effort } : {}),
    ...(prefs.fast && fastOk ? { speed: 'fast' as const } : {}),
    ...(f.continueSession ? { continueSession: true } : {}),
  };
}

/**
 * Run options of a routine for RunOptions (skills are not part of a routine). A model that is not
 * pinned stays "Default": it follows Aside's default model at every run, and saving does not pin it.
 */
export function routinePrefs(r: Pick<RoutineSummary, 'profileId' | 'model' | 'effort' | 'speed'>, fallback: RunPrefs): RunPrefs {
  return {
    profileId: r.profileId ?? fallback.profileId,
    model: r.model ?? null,
    effort: r.effort ?? null,
    fast: r.speed === 'fast',
    skills: [],
  };
}

/** Options for a routine that starts from a session's or the new-session choices: the default model stays the default (unpinned). */
export function unpinDefault(p: RunPrefs, defaultModel: AgentOptions['defaultModel'] | undefined): RunPrefs {
  if (!defaultModel || p.model !== `${defaultModel.provider}/${defaultModel.modelId}`) return p;
  return { ...p, model: null, effort: p.effort === (defaultModel.thinkingLevel ?? null) ? null : p.effort, fast: false };
}

/** Options a chat's session was run with, for the editor (an unknown profile falls back to the new-session one). */
export function seedPrefs(meta: RunMeta | undefined, fallback: RunPrefs, defaultModel: AgentOptions['defaultModel'] | undefined): RunPrefs {
  return unpinDefault({ profileId: meta?.profileId ?? fallback.profileId, model: meta?.model ?? null, effort: meta?.effort ?? null, fast: meta?.speed === 'fast', skills: [] }, defaultModel);
}

/**
 * The idempotency key of a routine save (B-063): the last one while the same draft is sent again (a
 * resend after a lost reply is then taken once by the bridge), a new one once the draft changed.
 */
export function saveKey(last: { body: string; key: string } | null, payload: unknown): { body: string; key: string } {
  const body = JSON.stringify(payload);
  return last && last.body === body ? last : { body, key: newRunKey() };
}
