import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { Hub } from './hub.ts';

const sessionId = 'testSession01';
const client = {} as ClientSession;

function testHub(t: TestContext): Hub {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-hub-'));
  const hub = new Hub({ asideBin: join(asideHome, 'unused'), asideHome, asideProfile: null } as Config, () => {});
  t.after(async () => {
    await hub.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  return hub;
}

const invalidRequests = [
  ['agent.run', { sessionId, prompt: 5 }],
  ['agent.run', { sessionId }],
  ['agent.run', { sessionId: '', prompt: 'Continue' }],
  ['agent.run', { prompt: 'Start', profileId: '--help' }],
  ['agent.run', { prompt: 'Start', profileId: 5 }],
  ['agent.run', { prompt: 'Start', profileId: null }],
  ['agent.run', { prompt: 'Start', profileId: ['p1'] }],
  ['browser.profile', {}],
  ['browser.profile', { profileId: '' }],
  ['browser.profile', { profileId: 5 }],
  ['browser.profile', { profileId: null }],
  ['agent.steer', { sessionId }],
  ['agent.queue', { sessionId, prompt: '  ' }],
  ['agent.stop', {}],
  ['agent.inspect', { sessionId: '-invalid' }],
  ['agent.handback', {}],
  ['agent.handback', { sessionId, note: false }],
  ['agent.history', { sessionId, before: -1 }],
  ['agent.history', { sessionId, limit: '2' }],
  ['nav.suggest', {}],
  ['nav.suggest', { q: 5 }],
  ['nav.suggest', { q: 'x'.repeat(201) }],
  ['nav.suggest', { q: 'git', limit: 0 }],
  ['nav.suggest', { q: 'git', limit: 2.5 }],
  ['bookmarks.list', { profileId: 5 }],
  ['bookmarks.list', { profileId: '' }],
  ['bookmarks.list', { profileId: '../Default' }],
  ['agent.sessions', { offset: 0.5 }],
  ['agent.sessions', { limit: Infinity }],
] as const;

for (const [type, params] of invalidRequests) {
  test(`rejects invalid parameters before dispatching ${type} ${inspect(params)}`, async (t) => {
    const hub = testHub(t);
    const dispatch = () => assert.fail('Invalid request reached its dispatcher');
    for (const method of ['run', 'steer', 'queue', 'stop', 'inspect', 'handback', 'sessions'] as const) {
      t.mock.method(hub.agent, method, dispatch);
    }
    t.mock.method(hub.history, 'page', dispatch);
    t.mock.method(hub.suggester, 'suggest', dispatch);
    t.mock.method(hub.suggester, 'bookmarkTree', dispatch);
    t.mock.method((hub as unknown as { profiles: { list: () => unknown } }).profiles, 'list', dispatch);
    await assert.rejects(hub.handlers[type](client, params as never), { code: 'bad_request' });
  });
}

test('agent.run rejects a second resume for a session still tracked as running', async (t) => {
  const hub = testHub(t);
  const run = t.mock.method(hub.agent, 'run', () => 'first-run');
  t.mock.method(hub.agent, 'isRunning', (id: string) => id === sessionId && run.mock.callCount() > 0);

  const first = hub.handlers['agent.run'](client, { sessionId, prompt: 'First' });
  const duplicate = hub.handlers['agent.run'](client, { sessionId, prompt: 'Second' });
  await assert.rejects(duplicate, { code: 'agent_failed', message: /session is already running/i });
  assert.deepEqual(await first, { runId: 'first-run' });
  assert.equal(run.mock.callCount(), 1);
});

test('nav.suggest asks the suggester for the streamed profile, 8 rows by default', async (t) => {
  const hub = testHub(t);
  (hub as unknown as { browserProfileId: string }).browserProfileId = 'work-id';
  const calls: unknown[][] = [];
  t.mock.method(hub.suggester, 'suggest', (...args: unknown[]) => {
    calls.push(args);
    return [{ url: 'https://github.com/', title: 'GitHub', source: 'history' }];
  });
  assert.deepEqual(await hub.handlers['nav.suggest'](client, { q: 'git' }), { items: [{ url: 'https://github.com/', title: 'GitHub', source: 'history' }] });
  await hub.handlers['nav.suggest'](client, { q: 'git', limit: 3 });
  assert.deepEqual(calls, [['work-id', 'git', 8], ['work-id', 'git', 3]]);
});

test('bookmarks.list reads the streamed profile by default and any profile asked for, without switching the stream', async (t) => {
  const hub = testHub(t);
  (hub as unknown as { browserProfileId: string }).browserProfileId = 'work-id';
  const asked: (string | null)[] = [];
  const tree = [{ id: '1', title: 'Bookmarks bar', children: [{ id: '2', title: 'Jira', url: 'https://jira.example.com/' }] }];
  t.mock.method(hub.suggester, 'bookmarkTree', (id: string | null) => {
    asked.push(id);
    return id === 'work-id' ? tree : [];
  });
  const switchProfile = t.mock.method(hub as unknown as { switchProfile: () => Promise<void> }, 'switchProfile', async () => {});
  assert.deepEqual(await hub.handlers['bookmarks.list'](client, {}), { profileId: 'work-id', roots: tree });
  assert.deepEqual(await hub.handlers['bookmarks.list'](client, { profileId: 'home-id' }), { profileId: 'home-id', roots: [] });
  assert.deepEqual(asked, ['work-id', 'home-id']);
  assert.equal(switchProfile.mock.callCount(), 0);
});
