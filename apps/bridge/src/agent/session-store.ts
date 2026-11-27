import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentSessionSummary, ModelRef } from '@aside-tether/protocol';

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
      .prepare(`SELECT id FROM sessions WHERE ${[...VISIBLE_WHERE, "status = 'running'"].join(' AND ')} ORDER BY updated_at DESC`)
      .all() as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  status(sessionId: string): string | null {
    const db = this.open();
    const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as unknown as { status: string } | undefined;
    return row?.status ?? null;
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

function parse<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}
