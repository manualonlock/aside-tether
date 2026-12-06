import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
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

test('a follow-up with uploads copies them into the session attachments folder and names them in the prompt', async (t) => {
  const hub = testHub(t);
  const asideHome = hub.cfg.asideHome;
  const dir = join(asideHome, 'sessions', `2026-12-06_${sessionId}`);
  mkdirSync(dir, { recursive: true });
  const info = await hub.uploads.put('report.pdf', 'application/pdf', Readable.from([Buffer.from('%PDF-1.7')]));
  t.mock.method(hub.agent, 'isSessionRunning', async () => true);
  const steer = t.mock.method(hub.agent, 'steer', async () => '');
  await hub.handlers['agent.steer'](client, { sessionId, prompt: 'Summarize this', uploads: [info.id] });
  const abs = join(dir, 'attachments', 'report.pdf');
  assert.equal(readFileSync(abs, 'utf8'), '%PDF-1.7');
  const prompt = steer.mock.calls[0]!.arguments[1] as string;
  assert.match(prompt, /attached these files/);
  assert.ok(prompt.includes(`[1] ${abs} | application/pdf | 8 B`), prompt);
  assert.ok(prompt.endsWith('Summarize this'));
});

test('a new session gets its uploads once Aside has named it and created its folder', async (t) => {
  const hub = testHub(t);
  const info = await hub.uploads.put('photo.jpg', 'image/jpeg', Readable.from([Buffer.from('jpeg')]));
  const run = t.mock.method(hub.agent, 'run', () => 'run-1');
  const res = await hub.handlers['agent.run'](client, { prompt: 'Upload this to the form', uploads: [info.id] });
  assert.deepEqual(res, { runId: 'run-1' });
  const opts = run.mock.calls[0]!.arguments[0] as { prompt: string; meta: { files?: unknown } };
  assert.ok(opts.prompt.includes('[1] ./attachments/photo.jpg | image/jpeg | 4 B'), opts.prompt);
  assert.deepEqual(opts.meta.files, [{ name: 'photo.jpg', size: 4, mime: 'image/jpeg' }]);
  hub.agent.emit('event', { runId: 'run-1', sessionId: 'newSession001', seq: 2, ts: Date.now(), kind: 'session' });
  // The folder appears a moment after the id.
  const dir = join(hub.cfg.asideHome, 'sessions', '2026-12-06_newSession001');
  await new Promise((r) => setTimeout(r, 120));
  mkdirSync(dir, { recursive: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(readFileSync(join(dir, 'attachments', 'photo.jpg'), 'utf8'), 'jpeg');
});

test('agent.run refuses an upload id the bridge does not have', async (t) => {
  const hub = testHub(t);
  const run = t.mock.method(hub.agent, 'run', () => 'run-1');
  await assert.rejects(hub.handlers['agent.run'](client, { prompt: 'x', uploads: ['00000000-0000-0000-0000-000000000000'] }), { code: 'not_found' });
  await assert.rejects(hub.handlers['agent.run'](client, { prompt: 'x', uploads: 'nope' as never }), { code: 'bad_request' });
  assert.equal(run.mock.callCount(), 0);
});
