import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentSessionSummary, ModelRef, PendingApproval } from '@aside-tether/protocol';

interface Row {
  id: string;
  title: string;
  status: string;
  model: string | null;
  browser_binding: string | null;
  active_tab_target_id: string | null;
  source: string | null;
  created_at: number;
  updated_at: number;
}

// CLI runs (including Aside Tether's) are stored ephemeral while `aside settings save-sessions` is
// off, which hides them from Aside's sidebar. They are still real, resumable sessions: keep them.
// REPL/MCP sessions (incl. the bridge's own browser driver) are incognito plumbing, not chats.
/** A session waiting on a prompt is `suspended` in Aside, but it is still live: it resumes once answered. */
const LIVE_STATUSES = "('running', 'suspended')";

interface Suspension {
  id?: unknown;
  kind?: unknown;
  toolCallId?: unknown;
  request?: { scope?: { type?: unknown; app?: { name?: unknown } } };
  response?: unknown;
  error?: unknown;
  resolvedAt?: unknown;
}

const VISIBLE_WHERE = [
  'archived_at IS NULL',
  'parent_id IS NULL',
  'incognito = 0',
  "(ephemeral = 0 OR json_extract(trigger, '$.source') = 'cli')",
];

/**
 * Reads the session list straight from Aside's `state.db` (read-only). One query gives what
 * `aside session list` lacks (profile, model, anchor tab) without N `session inspect` calls.
 * The schema is Aside-internal: callers must fall back to the CLI when `list` throws.
 */
export class SessionStore {
  private path: string;
  private db: DatabaseSync | null = null;
  /** Closed for good (bridge shutdown): late callers must not reopen the handle. */
  private closed = false;

  constructor(asideHome: string) {
    this.path = join(asideHome, 'state.db');
  }

  get available(): boolean {
    return !this.closed && existsSync(this.path);
  }

  private open(): DatabaseSync {
    if (this.closed) throw new Error('session store is closed');
    return (this.db ??= new DatabaseSync(this.path, { readOnly: true }));
  }

  list(opts: { profileId?: string; limit: number; offset: number }): { items: AgentSessionSummary[]; hasMore: boolean } {
    const db = this.open();
    const where = [...VISIBLE_WHERE];
    const params: (string | number)[] = [];
    if (opts.profileId) {
      where.push("json_extract(browser_binding, '$.profileId') = ?");
      params.push(opts.profileId);
    }
    const rows = db
      .prepare(
        `SELECT id, title, status, model, browser_binding, active_tab_target_id,
                json_extract(trigger, '$.source') AS source, created_at, updated_at
           FROM sessions WHERE ${where.join(' AND ')}
          ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, opts.limit + 1, opts.offset) as unknown as Row[];
    const hasMore = rows.length > opts.limit;
    return { items: rows.slice(0, opts.limit).map(toSummary), hasMore };
  }

  runningIds(): string[] {
    const db = this.open();
    const rows = db
      .prepare(`SELECT id FROM sessions WHERE ${[...VISIBLE_WHERE, `status IN ${LIVE_STATUSES}`].join(' AND ')} ORDER BY updated_at DESC`)
      .all() as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Sessions waiting on an unanswered Aside prompt. Aside sets a waiting session `suspended` and keeps
   * the answered suspension (with `response`/`error`/`resolvedAt`) after it resumes. Sub-agent rows
   * count too: their prompt blocks the parent. JSON is parsed per row, so one bad value hides nothing
   * else. Older schemas have no `suspension` column: callers treat a throw as "none known".
   */
  pendingApprovals(): PendingApproval[] {
    const rows = this.open()
      .prepare(
        `SELECT id, suspension FROM sessions
          WHERE archived_at IS NULL AND incognito = 0
            AND status IN ${LIVE_STATUSES} AND suspension IS NOT NULL
          ORDER BY updated_at DESC, id ASC`,
      )
      .all() as unknown as { id: string; suspension: string }[];
    const out: PendingApproval[] = [];
    for (const r of rows) {
      const p = pendingFrom(r.id, parse<Suspension>(r.suspension));
      if (p) out.push(p);
    }
    return out;
  }

  status(sessionId: string): string | null {
    const db = this.open();
    const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as unknown as { status: string } | undefined;
    return row?.status ?? null;
  }

  get(sessionId: string): AgentSessionSummary | null {
    const db = this.open();
    const row = db
      .prepare(
        `SELECT id, title, status, model, browser_binding, active_tab_target_id,
                json_extract(trigger, '$.source') AS source, created_at, updated_at
           FROM sessions WHERE id = ?`,
      )
      .get(sessionId) as unknown as Row | undefined;
    return row ? toSummary(row) : null;
  }

  close(): void {
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}

export function toSummary(r: Row): AgentSessionSummary {
  const binding = parse<{ profileId?: string; anchorTargetId?: string }>(r.browser_binding);
  const model = parse<ModelRef>(r.model);
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    createdAt: new Date(r.created_at * 1000).toISOString(),
    updatedAt: new Date(r.updated_at * 1000).toISOString(),
    profileId: binding?.profileId,
    model: model?.provider && model.modelId ? model : undefined,
    anchorTargetId: binding?.anchorTargetId ?? r.active_tab_target_id ?? undefined,
    source: r.source ?? undefined,
  };
}

function pendingFrom(sessionId: string, s: Suspension | null): PendingApproval | null {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  if (typeof s.kind !== 'string' || !s.kind) return null;
  if (s.response != null || s.error != null || s.resolvedAt != null) return null;
  const id = typeof s.id === 'string' && s.id ? s.id : typeof s.toolCallId === 'string' && s.toolCallId ? s.toolCallId : null;
  if (!id) return null;
  const scope = s.request?.scope;
  const app = scope?.type === 'computer' && typeof scope.app?.name === 'string' && scope.app.name.trim() ? scope.app.name.trim() : undefined;
  return { id, sessionId, kind: s.kind, ...(app ? { app } : {}) };
}

function parse<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}
