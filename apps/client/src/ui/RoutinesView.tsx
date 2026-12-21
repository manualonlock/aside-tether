import type { AgentOptions, AgentSessionSummary, AnyRoutine, AsideRoutineSummary, RoutineRun, RoutineSummary } from '@aside-tether/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { findModel, optionsForProfile, profileLabel, retargetPrefs, type RunPrefs } from '../state/options.ts';
import {
  blankForm,
  duration,
  editorBack,
  formDraft,
  formErrors,
  formFromRoutine,
  nextRunLine,
  relIn,
  routineFastOk,
  routinePrefs,
  runDot,
  runNote,
  runSession,
  runStart,
  saveKey,
  scheduleLine,
  seedPrefs,
  unpinDefault,
  visibleAside,
  type RoutineForm,
  type RoutineNav,
  type RoutineSeed,
  type ScheduleKind,
} from '../state/routines.ts';
import { RunOptions } from './RunOptions.tsx';
import { relTime } from './SessionsList.tsx';
import { IconClock } from './icons.tsx';

/** "Delete routine" asks for a second tap within this time (as "Unpair this phone"). */
const DELETE_CONFIRM_MS = 3000;
/** Aside's own routines are not pushed: their detail is re-read this often while open. */
const ASIDE_POLL_MS = 10_000;

interface Props {
  conn: BridgeConnection;
  opts: AgentOptions | null;
  /** The new-session options: a new routine starts from them. */
  prefs: RunPrefs;
  nav: RoutineNav;
  onNav: (nav: RoutineNav) => void;
  /** Back to the chat that opened the editor ("Repeat as routine…"). */
  onLeave: () => void;
  /** A Stop for this session or run id is pending ("Stopping…"). */
  stopping: (key: string) => boolean;
  onStop: (target: { sessionId?: string | null; runId?: string | null }) => void;
  onOpen: (s: AgentSessionSummary) => void;
  onError: (msg: string) => void;
}

/** Sessions sheet → Routines: the list, a routine with its runs, and the editor (M17). */
export function RoutinesView(p: Props) {
  if (p.nav.kind === 'detail') return <RoutineDetail key={`${p.nav.source}:${p.nav.id}`} {...p} id={p.nav.id} source={p.nav.source} />;
  // The key carries the saved version: a form reloaded after a stale save starts from the fresh routine.
  if (p.nav.kind === 'edit') return <RoutineEditor key={p.nav.routine ? `${p.nav.routine.id}:${p.nav.routine.updatedAt}` : 'new'} {...p} edit={p.nav} routine={p.nav.routine} copyOf={p.nav.copyOf} seed={p.nav.seed} />;
  return <RoutineList {...p} />;
}

/** Re-render on a clock, so "in 3 min" keeps up. */
function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Fetch now and again on every `routines.changed` (and on a timer when given); drops replies that a newer fetch overtook. */
function useRoutinesFetch<T>(conn: BridgeConnection, load: () => Promise<T>, onError: (m: string) => void, pollMs?: number, onGone?: () => void): [T | null, boolean] {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    let alive = true;
    const fetch = () => {
      const n = ++seq.current;
      load().then(
        (d) => {
          if (!alive || n !== seq.current) return;
          setData(d);
          setFailed(false);
        },
        (e: Error) => {
          if (!alive || n !== seq.current) return;
          // Deleted elsewhere: leave the stale detail instead of showing buttons that only error.
          if (onGone && (e as { code?: string }).code === 'not_found') {
            onError('This routine was deleted');
            onGone();
            return;
          }
          setFailed(true);
          onError(e.message);
        },
      );
    };
    fetch();
    const off = conn.on('routines.changed', fetch);
    // Aside's own routines are per account: another account's list after a switch.
    const offAccount = conn.on('agent.account', fetch);
    // A change pushed while the socket was down or the page asleep is never replayed: catch up on return.
    const offState = conn.onState((s) => s === 'open' && fetch());
    const onVisible = () => document.visibilityState === 'visible' && fetch();
    document.addEventListener('visibilitychange', onVisible);
    const t = pollMs ? window.setInterval(fetch, pollMs) : undefined;
    return () => {
      alive = false;
      off();
      offAccount();
      offState();
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(t);
    };
  }, [conn]);
  return [data, failed];
}

function Dot({ run }: { run: Pick<RoutineRun, 'status'> }) {
  const d = runDot(run);
  if (d === 'live') return <span class="live" aria-label="running" />;
  return <span class={`dot ${d}`} aria-label={run.status} />;
}

function StopPill({ label, pending, onClick }: { label: string; pending: boolean; onClick: () => void }) {
  return (
    <button
      class={`pill small ${pending ? 'ghost' : 'danger'}`}
      disabled={pending}
      aria-busy={pending}
      aria-label={`Stop ${label}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {pending ? 'Stopping…' : 'Stop'}
    </button>
  );
}

/** A real 44px tap target around the Settings switch. */
function Switch({ on, label, busy, onToggle }: { on: boolean; label: string; busy?: boolean; onToggle: () => void }) {
  return (
    <button class="switch-tap" role="switch" aria-checked={on} aria-label={label} disabled={busy} onClick={onToggle}>
      <span class={`switch ${on ? 'on' : ''}`} aria-hidden="true" />
    </button>
  );
}

// ---------------------------------------------------------------- list

function RoutineList({ conn, nav: _nav, onNav, stopping, onStop, onError }: Props) {
  const now = useNow();
  const [data] = useRoutinesFetch(conn, () => conn.request('routines.list', {}), onError);
  const [showFinished, setShowFinished] = useState(false);
  /** Switch taps waiting for the bridge: shown flipped meanwhile. */
  const [toggling, setToggling] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const toggle = (r: RoutineSummary) => {
    const enabled = !(toggling.get(r.id) ?? r.enabled);
    setToggling((m) => new Map(m).set(r.id, enabled));
    conn
      .request('routines.toggle', { routineId: r.id, enabled })
      .catch((e: Error) => onError(e.message))
      .finally(() =>
        setToggling((m) => {
          const c = new Map(m);
          c.delete(r.id);
          return c;
        }),
      );
  };

  const tether = data?.tether ?? [];
  const aside = visibleAside(data?.aside ?? [], showFinished);

  const card = (r: AnyRoutine) => {
    const key = r.source === 'tether' ? (r.runningSessionId ?? r.runningRunId) : null;
    const showStop = !!key;
    const enabled = r.source === 'tether' ? (toggling.get(r.id) ?? r.enabled) : false;
    const view = r.source === 'tether' ? { ...r, enabled } : r;
    return (
      <li key={`${r.source}:${r.id}`} class="routine-item">
        <button class="session-card" onClick={() => onNav({ kind: 'detail', id: r.id, source: r.source, name: r.name })}>
          <span class="session-title">
            <strong>{r.name}</strong>
          </span>
          <span class="routine-meta">
            <span class="ellipsis">{scheduleLine(view, now)}</span>
            {r.lastRun && (
              <span class="routine-last">
                <Dot run={r.lastRun} />
                {r.lastRun.status === 'running' ? 'now' : relTime(r.lastRun.startedAt)}
              </span>
            )}
          </span>
          {r.source === 'tether' && r.pausedReason && !enabled && <span class="routine-paused">{r.pausedReason}</span>}
        </button>
        {showStop && <StopPill label={r.name} pending={stopping(key!)} onClick={() => onStop({ sessionId: (r as RoutineSummary).runningSessionId, runId: (r as RoutineSummary).runningRunId })} />}
        {r.source === 'tether' ? <Switch on={enabled} label={`Run ${r.name} on schedule`} busy={toggling.has(r.id)} onToggle={() => toggle(r)} /> : <span class="chip tiny routine-src">Aside</span>}
      </li>
    );
  };

  return (
    <div class="sessions routines">
      <button class="new-session" onClick={() => onNav({ kind: 'edit' })}>
        <IconClock size={20} />
        <span>
          <strong>New routine</strong>
          <small>Run a prompt on a schedule</small>
        </span>
      </button>
      {data && <ul>{tether.map(card)}</ul>}
      {data && !tether.length && <p class="muted center small">No routines yet.</p>}
      {(aside.shown.length > 0 || aside.finished > 0) && (
        <>
          <div class="list-heading">
            <span>In Aside</span>
            {aside.finished > 0 && (
              <button class={`chip hit ${showFinished ? 'on' : ''}`} aria-pressed={showFinished} onClick={() => setShowFinished((v) => !v)}>
                {showFinished ? 'Hide finished' : `Show finished · ${aside.finished}`}
              </button>
            )}
          </div>
          <ul>{aside.shown.map(card)}</ul>
        </>
      )}
      {!data && <p class="muted center small">Loading routines…</p>}
      <p class="routines-foot">Tether routines run on this Mac while the bridge is running.</p>
    </div>
  );
}

// ---------------------------------------------------------------- detail

function RoutineDetail({ conn, opts, id, source, onNav, stopping, onStop, onOpen, onError }: Props & { id: string; source: 'tether' | 'aside' }) {
  const now = useNow();
  const [data, failed] = useRoutinesFetch(conn, () => conn.request('routines.get', { routineId: id, source }), onError, source === 'aside' ? ASIDE_POLL_MS : undefined, () => onNav({ kind: 'list' }));
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<'run' | 'toggle' | 'delete' | null>(null);
  const [armed, setArmed] = useState(false);
  const armTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(armTimer.current), []);

  if (!data) return <div class="sessions routines">{!failed ? <p class="muted center small">Loading…</p> : <p class="muted center small">This routine could not be loaded.</p>}</div>;
  const r = data.routine;
  const tether = r.source === 'tether' ? r : null;
  const live = tether ? (tether.runningSessionId ?? tether.runningRunId) : null;

  const act = (kind: 'run' | 'toggle' | 'delete', p: Promise<unknown>, after?: () => void) => {
    setBusy(kind);
    p.then(() => after?.())
      .catch((e: Error) => onError(e.message))
      .finally(() => setBusy(null));
  };
  const tapDelete = () => {
    clearTimeout(armTimer.current);
    if (!armed) {
      setArmed(true);
      armTimer.current = window.setTimeout(() => setArmed(false), DELETE_CONFIRM_MS);
      return;
    }
    act('delete', conn.request('routines.delete', { routineId: id }), () => onNav({ kind: 'list' }));
  };

  const model = tether?.model ? (findModel(opts?.models ?? [], tether.model)?.name ?? tether.model.split('/')[1]) : r.source === 'aside' ? r.model?.modelId : undefined;
  const effort = tether ? tether.effort : r.source === 'aside' ? r.model?.thinkingLevel : undefined;
  const scheduleText = r.scheduleText ?? (r.source === 'aside' ? r.rrule : null);
  const next = (tether ? tether.enabled : r.source === 'aside' && r.status === 'active') ? r.nextRunAt : null;

  return (
    <div class="sessions routines routine-detail">
      <div class="routine-actions">
        {tether ? (
          <>
            {live ? (
              <StopPill label={r.name} pending={stopping(live)} onClick={() => onStop({ sessionId: tether.runningSessionId, runId: tether.runningRunId })} />
            ) : (
              <button class="pill small" disabled={busy !== null} onClick={() => act('run', conn.request('routines.run', { routineId: id }))}>
                {busy === 'run' ? 'Starting…' : 'Run now'}
              </button>
            )}
            <button class="pill small ghost" onClick={() => onNav({ kind: 'edit', routine: tether })}>
              Edit
            </button>
            <span class="spacer" />
            <button class={`pill small ${armed ? 'danger' : 'ghost danger-text'}`} disabled={busy === 'delete'} aria-live="polite" onClick={tapDelete}>
              {armed ? (live ? 'Tap again to stop and delete' : 'Tap again to delete') : 'Delete routine'}
            </button>
          </>
        ) : (
          <>
            <button class="pill small ghost" onClick={() => onNav({ kind: 'edit', copyOf: r as AsideRoutineSummary })}>
              Copy to Tether
            </button>
            {r.source === 'aside' && r.originSessionId && (
              <button
                class="pill small ghost"
                onClick={() => onOpen({ id: r.originSessionId!, title: r.name, status: 'idle', createdAt: '', updatedAt: '', ...(r.profileId ? { profileId: r.profileId } : {}) })}
              >
                Open origin session
              </button>
            )}
          </>
        )}
      </div>

      <button class={`prompt-block ${expanded ? 'open' : ''}`} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        {r.prompt || '—'}
      </button>

      {tether?.pausedReason && !tether.enabled && (
        <p class="routine-paused detail" role="status">
          {tether.pausedReason}
        </p>
      )}

      <div class="chips routine-chips">
        {r.profileId && <span class="chip tiny">{profileLabel(opts, r.profileId)}</span>}
        {model && <span class="chip tiny">{effort ? `${model} · ${effort}` : model}</span>}
        {scheduleText && <span class="chip tiny">{scheduleText}</span>}
        {next ? <span class="chip tiny">Next {relIn(next, now)}</span> : <span class="chip tiny">{r.source === 'aside' && r.status !== 'paused' && r.status !== 'active' ? 'Finished' : 'Paused'}</span>}
        {tether?.continueSession && <span class="chip tiny">One session</span>}
      </div>

      {tether && (
        <div class="routine-toggle">
          <span>On schedule</span>
          <Switch on={tether.enabled} label="Run on schedule" busy={busy === 'toggle'} onToggle={() => act('toggle', conn.request('routines.toggle', { routineId: id, enabled: !tether.enabled }))} />
        </div>
      )}

      <div class="list-heading">
        <span>Runs</span>
      </div>
      {data.runs.length ? (
        <ul class="runs">
          {data.runs.map((run) => {
            const session = runSession(run, r);
            const quiet = run.status === 'skipped' || run.status === 'missed';
            const runKey = run.status === 'running' ? (run.sessionId ?? run.runId) : null;
            return (
              <li key={run.id} class={quiet ? 'quiet' : undefined}>
                <button class="run-row" disabled={!session} onClick={() => session && onOpen(session)}>
                  <Dot run={run} />
                  <span class="run-main">
                    <span class="run-top">
                      <span>{runStart(run.startedAt, now)}</span>
                      <small>{!session && !quiet && run.status !== 'running' ? 'No session' : duration(run)}</small>
                    </span>
                    <small class="ellipsis">{runNote(run)}</small>
                  </span>
                </button>
                {runKey && tether && <StopPill label={`run of ${r.name}`} pending={stopping(runKey)} onClick={() => onStop({ sessionId: run.sessionId, runId: run.runId })} />}
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="muted center small">No runs yet.</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- editor

const KINDS: { kind: ScheduleKind; label: string }[] = [
  { kind: 'once', label: 'Once' },
  { kind: 'every', label: 'Every' },
  { kind: 'daily', label: 'Daily' },
  { kind: 'weekly', label: 'Weekly' },
];
/** Monday first, as people read a week. */
const WEEK = [
  { d: 1, l: 'M', n: 'Monday' },
  { d: 2, l: 'T', n: 'Tuesday' },
  { d: 3, l: 'W', n: 'Wednesday' },
  { d: 4, l: 'T', n: 'Thursday' },
  { d: 5, l: 'F', n: 'Friday' },
  { d: 6, l: 'S', n: 'Saturday' },
  { d: 0, l: 'S', n: 'Sunday' },
];

function RoutineEditor({ conn, opts, prefs: sessionPrefs, edit, routine, copyOf, seed, onNav, onLeave, onError }: Props & { edit: Extract<RoutineNav, { kind: 'edit' }>; routine?: RoutineSummary; copyOf?: AsideRoutineSummary; seed?: RoutineSeed }) {
  const now = useNow(15_000);
  // Routine times are the bridge's wall clock (it schedules them); an older bridge does not say its zone.
  const zone = conn.timeZone ?? undefined;
  const [form, setForm] = useState<RoutineForm>(() =>
    routine
      ? formFromRoutine(routine, Date.now(), zone)
      : { ...blankForm(Date.now(), zone), ...(copyOf ? { name: copyOf.name.slice(0, 80), prompt: copyOf.prompt } : seed ? { name: seed.name, prompt: seed.prompt } : {}) },
  );
  const [prefs, setPrefs] = useState<RunPrefs>(() =>
    routine
      ? routinePrefs(routine, sessionPrefs)
      : retargetPrefs(
          seed
            ? seedPrefs(seed.meta, sessionPrefs, opts?.defaultModel)
            : unpinDefault({ ...sessionPrefs, ...(copyOf?.profileId ? { profileId: copyOf.profileId } : {}), skills: [] }, opts?.defaultModel),
          opts,
        ),
  );
  // Models and skills of the routine's profile's Aside account.
  const runOpts = optionsForProfile(opts, prefs.profileId);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const formEl = useRef<HTMLFormElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  /** The last save's draft and key: a retry of the same draft after a lost reply reuses the key (B-063). */
  const lastSave = useRef<{ body: string; key: string } | null>(null);
  const set = (patch: Partial<RoutineForm>) => setForm((f) => ({ ...f, ...patch }));
  const errors = formErrors(form, now, routine?.schedule, zone);
  const shown = tried ? errors : {};

  // The prompt grows with its text (up to the CSS max-height).
  useLayoutEffect(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [form.prompt]);

  const save = async (e: Event) => {
    e.preventDefault();
    setTried(true);
    setSaveError(null);
    if (Object.keys(formErrors(form, Date.now(), routine?.schedule, zone)).length) return;
    const fastOk = routineFastOk(runOpts, prefs);
    setSaving(true);
    try {
      const payload = { ...formDraft(form, prefs, fastOk), ...(routine ? { routineId: routine.id, updatedAt: routine.updatedAt } : {}) };
      lastSave.current = saveKey(lastSave.current, payload);
      const { routine: saved } = await conn.request('routines.save', { ...payload, idempotencyKey: lastSave.current.key });
      onNav({ kind: 'detail', id: saved.id, source: 'tether', name: saved.name });
    } catch (err) {
      if (routine && (err as { code?: string }).code === 'conflict') {
        // Changed on another device since this form was loaded: show the current routine instead of overwriting it.
        try {
          const fresh = await conn.request('routines.get', { routineId: routine.id, source: 'tether' });
          if (fresh.routine.source === 'tether') {
            onError('This routine was changed on another device. Its current version is shown; make your edit again.');
            onNav({ kind: 'edit', routine: fresh.routine });
            return;
          }
        } catch {
          /* gone, or the bridge is away: the plain error below */
        }
      }
      // One place for the message, under the buttons: a toast on top would cover them.
      setSaveError((err as Error).message);
      formEl.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' });
    } finally {
      setSaving(false);
    }
  };

  const nextLine = nextRunLine(form, now, routine?.schedule, zone);
  const scheduleBad = !!errors.schedule;

  return (
    <form ref={formEl} class="sessions routines routine-editor" onSubmit={save} noValidate>
      <label class="opt-label" for="routine-name">
        Name
      </label>
      <input id="routine-name" class="field" value={form.name} maxLength={80} placeholder="Morning inbox check" aria-invalid={!!shown.name} onInput={(e) => set({ name: (e.target as HTMLInputElement).value })} />
      {shown.name && <p class="field-error">{shown.name}</p>}

      <label class="opt-label" for="routine-prompt">
        Prompt
      </label>
      <textarea
        id="routine-prompt"
        ref={promptRef}
        class="field"
        rows={3}
        value={form.prompt}
        placeholder="What should Aside do each time?"
        aria-invalid={!!shown.prompt}
        onInput={(e) => set({ prompt: (e.target as HTMLTextAreaElement).value })}
      />
      {shown.prompt && <p class="field-error">{shown.prompt}</p>}

      <label class="opt-label">Schedule</label>
      <div class="segmented" role="radiogroup" aria-label="Schedule">
        {KINDS.map((k) => (
          <button type="button" key={k.kind} role="radio" aria-checked={form.kind === k.kind} class={form.kind === k.kind ? 'on' : ''} onClick={() => set({ kind: k.kind })}>
            {k.label}
          </button>
        ))}
      </div>
      <div class="schedule-row">
        {form.kind === 'once' && (
          <>
            <input type="date" class="field" aria-label="Date" value={form.date} onInput={(e) => set({ date: (e.target as HTMLInputElement).value })} />
            <input type="time" class="field" aria-label="Time" value={form.time} onInput={(e) => set({ time: (e.target as HTMLInputElement).value })} />
          </>
        )}
        {form.kind === 'every' && (
          <>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              class="field every-n"
              aria-label={`Interval in ${form.unit === 'h' ? 'hours' : 'minutes'}`}
              value={form.every}
              onInput={(e) => set({ every: (e.target as HTMLInputElement).value.replace(/\D/g, '').slice(0, 4) })}
            />
            <div class="segmented unit" role="radiogroup" aria-label="Unit">
              {(['min', 'h'] as const).map((u) => (
                <button type="button" key={u} role="radio" aria-checked={form.unit === u} class={form.unit === u ? 'on' : ''} onClick={() => set({ unit: u })}>
                  {u}
                </button>
              ))}
            </div>
          </>
        )}
        {form.kind === 'weekly' && (
          <div class="day-chips" role="group" aria-label="Days">
            {WEEK.map((w) => {
              const on = form.days.includes(w.d);
              return (
                <button type="button" key={w.d} class={`day ${on ? 'on' : ''}`} aria-pressed={on} aria-label={w.n} onClick={() => set({ days: on ? form.days.filter((x) => x !== w.d) : [...form.days, w.d] })}>
                  {w.l}
                </button>
              );
            })}
          </div>
        )}
        {(form.kind === 'daily' || form.kind === 'weekly') && <input type="time" class="field" aria-label="Time" value={form.time} onInput={(e) => set({ time: (e.target as HTMLInputElement).value })} />}
      </div>
      <p class={`next-line ${scheduleBad && tried ? 'field-error' : ''}`} aria-live="polite">
        {nextLine}
      </p>

      <RunOptions
        opts={runOpts}
        prefs={prefs}
        // Another account's profile: a model that account lacks is dropped.
        onChange={(patch) => setPrefs((p) => (patch.profileId !== undefined && patch.profileId !== p.profileId ? retargetPrefs({ ...p, ...patch }, opts) : { ...p, ...patch }))}
      />

      <button type="button" class="routine-toggle" role="switch" aria-checked={form.continueSession} onClick={() => set({ continueSession: !form.continueSession })}>
        <span>Continue one session</span>
        <span class={`switch ${form.continueSession ? 'on' : ''}`} aria-hidden="true" />
      </button>
      {form.continueSession && <p class="next-line">Every run resumes the same session, so a profile or model changed later applies only from the next new session.</p>}

      {saveError && (
        <p class="field-error" role="alert">
          {saveError}
        </p>
      )}
      <div class="editor-actions">
        <button
          type="button"
          class="pill ghost"
          onClick={() => {
            const back = editorBack(edit);
            if (back) onNav(back);
            else onLeave();
          }}
        >
          Cancel
        </button>
        <button type="submit" class="pill" disabled={saving}>
          {saving ? 'Saving…' : 'Save routine'}
        </button>
      </div>
    </form>
  );
}
