import type { AgentOptions, AgentSessionSummary } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { sessionBadge, type RunState } from '../state/agent-events.ts';
import { profileLabel } from '../state/options.ts';
import { SessionQueries, mergeSessionPage } from '../state/sessions.ts';
import { cardShowsStop } from '../state/stopping.ts';
import { IconEdit } from './icons.tsx';

const PAGE = 30;

interface Props {
  conn: BridgeConnection;
  opts: AgentOptions | null;
  /** The bridge's run state (live dots follow it); null until the first agent.state. */
  runState: RunState | null;
  /** Sessions of this phone's own live runs, used before the first agent.state. */
  runningIds: ReadonlySet<string>;
  /** Whether this session's Stop is pending ("Stopping…"); shared with the chat's Stop. */
  stopping: (sessionId: string, live: boolean) => boolean;
  /** Stop a running session (same as the chat's Stop). */
  onStop: (sessionId: string) => void;
  /** The session the chat shows: its card is highlighted. */
  currentId?: string | null;
  onOpen: (s: AgentSessionSummary) => void;
  onNew: () => void;
  onError: (msg: string) => void;
}

/** Sessions sheet: New session, profile filter, cards with profile + model chips, paging. */
export function SessionsList({ conn, opts, runState, runningIds, stopping, onStop, currentId, onOpen, onNew, onError }: Props) {
  const [filter, setFilter] = useState<string | null>(null);
  const [items, setItems] = useState<AgentSessionSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const queries = useRef(new SessionQueries()).current;

  const load = async (offset: number) => {
    const q = queries.begin();
    setLoading(true);
    try {
      const r = await conn.request('agent.sessions', { profileId: q.filter ?? undefined, limit: PAGE, offset });
      if (!queries.current(q)) return; // answers a filter that is no longer selected
      setItems((cur) => mergeSessionPage(cur, r.items, offset));
      setHasMore(r.hasMore);
    } catch (e) {
      if (!queries.current(q)) return;
      if (offset === 0) {
        // The cards on screen belong to the previous filter: never leave them under this chip.
        setItems([]);
        setHasMore(false);
      }
      onError((e as Error).message);
    } finally {
      if (queries.current(q)) setLoading(false);
    }
  };

  useEffect(() => {
    queries.select(filter);
    void load(0);
  }, [filter]);

  // The bridge moved to another Aside account: "All" now lists that account's sessions.
  useEffect(() => conn.on('agent.account', () => void load(0)), [conn]);

  return (
    <div class="sessions">
      <button class="new-session" onClick={onNew}>
        <IconEdit size={20} />
        <span>
          <strong>New session</strong>
          <small>Choose profile, model and skills</small>
        </span>
      </button>
      <div class="chips filter" role="tablist" aria-label="Filter by profile">
        <button class={`chip hit ${filter === null ? 'on' : ''}`} role="tab" aria-selected={filter === null} onClick={() => setFilter(null)}>
          All
        </button>
        {opts?.profiles.map((p) => (
          <button key={p.id} class={`chip hit ${filter === p.id ? 'on' : ''}`} role="tab" aria-selected={filter === p.id} onClick={() => setFilter(p.id)}>
            {profileLabel(opts, p.id)}
          </button>
        ))}
      </div>
      <ul>
        {items.map((s) => {
          const { live: running, chip } = sessionBadge(s, runState, runningIds);
          const showStop = cardShowsStop(s, runState, runningIds);
          const pending = showStop && stopping(s.id, true);
          return (
            <li key={s.id} class={[showStop && 'has-stop', s.id === currentId && 'current'].filter(Boolean).join(' ') || undefined}>
              <button class="session-card" onClick={() => onOpen(s)}>
                <span class="session-title">
                  {running && <span class="live" aria-label="running" />}
                  <strong>{s.title || s.id}</strong>
                </span>
                <span class="chips">
                  {s.profileId && <span class="chip tiny">{profileLabel(opts, s.profileId)}</span>}
                  {s.model && (
                    <span class="chip tiny">
                      {s.model.modelId}
                      {s.model.thinkingLevel ? ` · ${s.model.thinkingLevel}` : ''}
                      {s.model.fastMode ? ' · fast' : ''}
                    </span>
                  )}
                  {s.routine && (
                    <span class="chip tiny routine" title={`Started by the routine "${s.routine.name}"`}>
                      Routine · {s.routine.name}
                    </span>
                  )}
                  {chip && <span class="chip tiny warn">{chip}</span>}
                  {s.source === 'cli' && (
                    <span class="chip tiny" title="Started from the CLI or Aside Tether; hidden in Aside's sidebar unless `aside settings save-sessions enable`">
                      CLI
                    </span>
                  )}
                  <small>{relTime(s.updatedAt)}</small>
                </span>
              </button>
              {showStop && (
                <button
                  class={`pill small ${pending ? 'ghost' : 'danger'}`}
                  disabled={pending}
                  aria-busy={pending}
                  aria-label={`Stop ${s.title || s.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onStop(s.id);
                  }}
                >
                  {pending ? 'Stopping…' : 'Stop'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {hasMore && (
        <button class="pill ghost more" disabled={loading} onClick={() => load(items.length)}>
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
      {!items.length && !loading && <p class="muted center">No sessions{filter ? ' in this profile' : ''}.</p>}
    </div>
  );
}

export function relTime(iso: string): string {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(d)) return '';
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  if (d < 7 * 86400) return `${Math.floor(d / 86400)}d`;
  return new Date(iso).toLocaleDateString();
}
