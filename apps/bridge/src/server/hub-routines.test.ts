// The Aside routine fixture below has a Warsaw TZID: its words are read only in that zone.
process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { Hub } from './hub.ts';

const client = {} as ClientSession;
const draft = { name: 'Every 5 min', prompt: 'Say hi in one word', schedule: { kind: 'every', minutes: 5 } };

function testHub(t: TestContext): { hub: Hub; asideHome: string } {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-routines-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null } as Config, () => {});
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  return { hub, asideHome };
}

const invalid = [
  ['routines.get', { routineId: '../x', source: 'tether' }],
  ['routines.get', { routineId: 'abc', source: 'other' }],
  ['routines.save', { ...draft, name: '' }],
  ['routines.save', { ...draft, prompt: 5 }],
  ['routines.save', { ...draft, schedule: { kind: 'every', minutes: 1 } }],
  ['routines.save', { ...draft, schedule: { kind: 'weekly', days: [], time: '09:00' } }],
  ['routines.save', { ...draft, schedule: { kind: 'once', at: '2020-01-01T10:00' } }],
  ['routines.save', { ...draft, effort: 'turbo' }],
  ['routines.save', { ...draft, routineId: '' }],
  ['routines.delete', {}],
  ['routines.toggle', { routineId: 'abc', enabled: 'yes' }],
  ['routines.run', { routineId: 5 }],
] as const;

for (const [type, params] of invalid) {
  test(`rejects ${type} ${inspect(params, { depth: 3 })}`, async (t) => {
    const { hub } = testHub(t);
    t.mock.method(hub.agent, 'run', () => assert.fail('an invalid request started a run'));
    await assert.rejects(hub.handlers[type](client, params as never), { code: 'bad_request' });
  });
}

test('save, list, toggle, run now and delete a routine through the hub; every change is pushed', async (t) => {
  const { hub } = testHub(t);
  const pushed: string[] = [];
  t.mock.method(hub, 'broadcast', (m: { t: string }) => pushed.push(m.t));
  const run = t.mock.method(hub.agent, 'run', () => 'run-1');

  const { routine } = await hub.handlers['routines.save'](client, draft as never);
  assert.equal(routine.scheduleText, 'Every 5 min');
  assert.ok(routine.nextRunAt);
  assert.equal((await hub.handlers['routines.list'](client, {})).tether.length, 1);

  const off = await hub.handlers['routines.toggle'](client, { routineId: routine.id, enabled: false });
  assert.equal(off.routine.nextRunAt, null);

  assert.deepEqual(await hub.handlers['routines.run'](client, { routineId: routine.id }), { runId: 'run-1' });
  assert.equal(run.mock.calls[0]!.arguments[0]!.display, 'Say hi in one word');
  await assert.rejects(hub.handlers['routines.run'](client, { routineId: routine.id }), { code: 'agent_failed' });

  await hub.handlers['routines.delete'](client, { routineId: routine.id });
  await assert.rejects(hub.handlers['routines.get'](client, { routineId: routine.id, source: 'tether' }), { code: 'not_found' });
  assert.ok(pushed.filter((x) => x === 'routines.changed').length >= 4);
});

test("lists Aside's own routines from a copy of state.db (both schemas), with their runs", async (t) => {
  const { hub, asideHome } = testHub(t);
  const db = new DatabaseSync(join(asideHome, 'state.db'));
  db.exec(`
    CREATE TABLE routines (id TEXT, name TEXT, prompt TEXT, rrule TEXT, parent_session_id TEXT, status TEXT, next_run_at INTEGER, deleted_at INTEGER, created_at INTEGER, session_config TEXT);
    CREATE TABLE routines_v1 (id TEXT, name TEXT, prompt TEXT, state TEXT, schedule_kind TEXT, rrule TEXT, run_at INTEGER, model TEXT, browser_binding TEXT, next_run_at INTEGER, created_by_session_id TEXT, created_at INTEGER);
    CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, routine_id TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO routines VALUES ('old1', 'Check mail', 'Check my mail', 'DTSTART;TZID=Europe/Warsaw:20261102T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'parentSess01', 'active', 1796500000, NULL, 1793615433, '{"model":{"provider":"anthropic","modelId":"claude-x","thinkingLevel":"high"}}');
    INSERT INTO routines_v1 VALUES ('new1', 'Once', 'Do it', 'active', 'once', NULL, 1796600000, NULL, '{"profileId":"prof1"}', 1796600000, 'creator0001', 1793700000);
    INSERT INTO sessions VALUES ('runA0000001', 'Check mail', 'idle', 'old1', 1793700000, 1793700100);
    INSERT INTO sessions VALUES ('runB0000001', 'Check mail', 'running', 'old1', 1793800000, 1793800100);
  `);
  db.close();

  const { aside } = await hub.handlers['routines.list'](client, {});
  assert.deepEqual(aside.map((r) => r.id), ['new1', 'old1']);
  const old = aside.find((r) => r.id === 'old1')!;
  assert.equal(old.scheduleText, 'Weekdays · 09:00');
  assert.equal(old.originSessionId, 'parentSess01');
  assert.equal(old.model?.modelId, 'claude-x');
  assert.equal(old.runningSessionId, 'runB0000001');
  assert.match(aside[0]!.scheduleText!, /^Once · /);
  assert.equal(aside[0]!.profileId, 'prof1');

  const { runs } = await hub.handlers['routines.get'](client, { routineId: 'old1', source: 'aside' });
  assert.deepEqual(runs.map((r) => [r.sessionId, r.status]), [['runB0000001', 'running'], ['runA0000001', 'ok']]);
});

test('an Aside state.db without routine tables lists none', async (t) => {
  const { hub, asideHome } = testHub(t);
  new DatabaseSync(join(asideHome, 'state.db')).close();
  assert.deepEqual((await hub.handlers['routines.list'](client, {})).aside, []);
});

test('routines.save refuses a stale updatedAt with conflict; deleting a running routine stops its run', async (t) => {
  const { hub } = testHub(t);
  t.mock.method(hub.agent, 'run', () => 'run-9');
  const stop = t.mock.method(hub.agent, 'stopRun', async () => {});
  const { routine } = await hub.handlers['routines.save'](client, draft as never);
  await hub.handlers['routines.save'](client, { ...draft, name: 'A', routineId: routine.id, updatedAt: routine.updatedAt } as never);
  await assert.rejects(hub.handlers['routines.save'](client, { ...draft, name: 'B', routineId: routine.id, updatedAt: routine.updatedAt } as never), { code: 'conflict' });
  await assert.rejects(hub.handlers['routines.save'](client, { ...draft, routineId: routine.id, updatedAt: 5 } as never), { code: 'bad_request' });
  await hub.handlers['routines.run'](client, { routineId: routine.id });
  await hub.handlers['routines.delete'](client, { routineId: routine.id });
  assert.deepEqual(stop.mock.calls.map((c) => c.arguments[0]), ['run-9']);
});

test('agent.sessions tags sessions that a Tether or an Aside routine started', async (t) => {
  const { hub, asideHome } = testHub(t);
  const db = new DatabaseSync(join(asideHome, 'state.db'));
  db.exec(`
    CREATE TABLE routines_v1 (id TEXT, name TEXT, prompt TEXT, state TEXT, schedule_kind TEXT, rrule TEXT, run_at INTEGER, model TEXT, browser_binding TEXT, next_run_at INTEGER, created_by_session_id TEXT, created_at INTEGER);
    CREATE TABLE sessions (id TEXT, title TEXT, status TEXT, routine_id TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO routines_v1 VALUES ('as1', 'Aside digest', 'Do it', 'active', 'once', NULL, 1796600000, NULL, NULL, 1796600000, NULL, 1793700000);
    INSERT INTO sessions VALUES ('asideRunSes1', 'x', 'idle', 'as1', 1, 2);
  `);
  db.close();
  t.mock.method(hub.agent, 'run', () => 'run-1');
  const { routine } = await hub.handlers['routines.save'](client, { ...draft, name: 'Morning check' } as never);
  const runId = (await hub.handlers['routines.run'](client, { routineId: routine.id })).runId;
  hub.routines.onAgentEvent({ runId, seq: 1, ts: 0, kind: 'session', sessionId: 'tetherRunSes1' });
  const item = (id: string) => ({ id, title: id, status: 'idle' as const, createdAt: '', updatedAt: '' });
  t.mock.method(hub.agent, 'sessions', async () => ({ items: [item('tetherRunSes1'), item('asideRunSes1'), item('plainSession1')], hasMore: false }));
  const { items } = await hub.handlers['agent.sessions'](client, {});
  assert.deepEqual(items.map((s) => s.routine), [{ id: routine.id, name: 'Morning check', source: 'tether' }, { id: 'as1', name: 'Aside digest', source: 'aside' }, undefined]);
});

test('B-063 a save resent with the same key after a lost reply is taken once: one routine, and an edit is not a conflict', async (t) => {
  const { hub } = testHub(t);
  const first = await hub.handlers['routines.save'](client, { ...draft, idempotencyKey: 'save-key-0001' } as never);
  const again = await hub.handlers['routines.save'](client, { ...draft, idempotencyKey: 'save-key-0001' } as never);
  assert.equal(again.routine.id, first.routine.id, 'the resend gets the first save\'s routine');
  assert.equal((await hub.handlers['routines.list'](client, {})).tether.length, 1, 'exactly one routine');

  const edit = { ...draft, name: 'Renamed', routineId: first.routine.id, updatedAt: first.routine.updatedAt, idempotencyKey: 'save-key-0002' };
  const edited = await hub.handlers['routines.save'](client, edit as never);
  const resent = await hub.handlers['routines.save'](client, edit as never);
  assert.equal(resent.routine.updatedAt, edited.routine.updatedAt, 'the resent edit is the first one, not a conflict');
  assert.equal(resent.routine.name, 'Renamed');

  // Without a key, the old behaviour: a second create is a second routine, a stale edit a conflict.
  await hub.handlers['routines.save'](client, draft as never);
  assert.equal((await hub.handlers['routines.list'](client, {})).tether.length, 2);
  await assert.rejects(hub.handlers['routines.save'](client, { ...edit, idempotencyKey: undefined } as never), { code: 'conflict' });
  await assert.rejects(hub.handlers['routines.save'](client, { ...draft, idempotencyKey: 'bad key' } as never), { code: 'bad_request' });
});
