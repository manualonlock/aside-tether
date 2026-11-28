import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SessionStore } from './session-store.ts';

function seed(home: string, withSuspension = true): void {
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idle',
    model TEXT, browser_binding TEXT, active_tab_target_id TEXT, trigger TEXT,
    ephemeral INTEGER NOT NULL DEFAULT 0, incognito INTEGER NOT NULL DEFAULT 0, archived_at INTEGER, parent_id TEXT,
    ${withSuspension ? 'suspension TEXT,' : ''}
    created_at INTEGER NOT NULL DEFAULT 1764000000, updated_at INTEGER NOT NULL DEFAULT 1764000000)`);
  if (!withSuspension) return db.close();
  const ins = db.prepare('INSERT INTO sessions (id, status, trigger, suspension, incognito, parent_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const computer = (extra: object = {}, scope: object = { type: 'computer', app: { name: 'Company Portal' } }) =>
    JSON.stringify({ id: 'susp-1', kind: 'approval', toolCallId: 't', request: { scope }, ...extra });
  const row = (id: string, status: string, suspension: string | null, o: { incognito?: number; parent?: string; at?: number } = {}) =>
    ins.run(id, status, '{"source":"cli"}', suspension, o.incognito ?? 0, o.parent ?? null, o.at ?? 1);
  row('waitingApp0001', 'suspended', computer(), { at: 5 });
  row('waitingAsk0001', 'running', JSON.stringify({ kind: 'ask-user-question', toolCallId: 'q' }), { at: 4 });
  row('waitingMcp0001', 'suspended', computer({ id: 'susp-2' }, { type: 'mcp', server: 'x' }), { at: 3 });
  row('subAgent00001', 'suspended', computer({ id: 'susp-3' }), { parent: 'waitingAsk0001', at: 2 });
  row('answered00001', 'running', computer({ response: { verdict: 'allow' } }));
  row('failed000001', 'running', computer({ error: 'expired' }));
  row('resolvedOnly1', 'running', computer({ resolvedAt: '2026-11-27T07:00:00Z' }));
  row('finished00001', 'idle', computer());
  row('replPlumbing1', 'suspended', computer(), { incognito: 1 });
  row('malformed0001', 'suspended', '{not json');
  row('emptyString01', 'suspended', '');
  row('jsonNull00001', 'suspended', 'null');
  row('emptyObject01', 'suspended', '{}');
  row('noIdentity001', 'suspended', JSON.stringify({ kind: 'approval' }));
  db.close();
}

test('pendingApprovals lists unanswered prompts of live sessions (sub-agents too), skipping answered and malformed ones', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-store-'));
  try {
    seed(home);
    const store = new SessionStore(home);
    assert.deepEqual(store.pendingApprovals(), [
      { id: 'susp-1', sessionId: 'waitingApp0001', kind: 'approval', app: 'Company Portal' },
      { id: 'q', sessionId: 'waitingAsk0001', kind: 'ask-user-question' },
      { id: 'susp-2', sessionId: 'waitingMcp0001', kind: 'approval' },
      { id: 'susp-3', sessionId: 'subAgent00001', kind: 'approval', app: 'Company Portal' },
    ]);
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pendingApprovals throws on a schema without suspension (caller treats it as none)', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-store-'));
  try {
    seed(home, false);
    const store = new SessionStore(home);
    assert.throws(() => store.pendingApprovals());
    assert.deepEqual(store.runningIds(), []);
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runningIds counts a suspended (prompt-waiting) session as running', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-store-'));
  try {
    seed(home);
    const store = new SessionStore(home);
    const ids = store.runningIds();
    assert.ok(ids.includes('waitingApp0001') && ids.includes('waitingAsk0001'));
    assert.ok(!ids.includes('finished00001') && !ids.includes('subAgent00001'));
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('M7: get returns one session summary with profile and model, or null when missing', () => {
  const home = mkdtempSync(join(tmpdir(), 'tether-store-'));
  try {
    seed(home);
    const db = new DatabaseSync(join(home, 'state.db'));
    db.prepare('INSERT INTO sessions (id, title, status, model, browser_binding) VALUES (?, ?, ?, ?, ?)').run(
      'sessWithMeta1',
      'Check Jira',
      'idle',
      JSON.stringify({ provider: 'openai-codex', modelId: 'gpt-5.6-sol', thinkingLevel: 'high', fastMode: true }),
      JSON.stringify({ profileId: 'prof-nshift', anchorTargetId: 'tab-1' }),
    );
    db.close();
    const store = new SessionStore(home);
    const s = store.get('sessWithMeta1');
    assert.equal(s?.profileId, 'prof-nshift');
    assert.deepEqual(s?.model, { provider: 'openai-codex', modelId: 'gpt-5.6-sol', thinkingLevel: 'high', fastMode: true });
    assert.equal(store.get('doesNotExist1'), null);
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
