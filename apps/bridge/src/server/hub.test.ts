import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  ['agent.run', { prompt: 'Start', idempotencyKey: 5 }],
  ['agent.run', { prompt: 'Start', idempotencyKey: 'short' }],
  ['agent.run', { prompt: 'Start', idempotencyKey: 'not a key with spaces' }],
  ['agent.steer', { sessionId, prompt: 'x', idempotencyKey: 'short' }],
  ['agent.queue', { sessionId, prompt: 'x', idempotencyKey: 7 }],
  ['browser.profile', {}],
  ['browser.profile', { profileId: '' }],
  ['browser.profile', { profileId: 5 }],
  ['browser.profile', { profileId: null }],
  ['agent.steer', { sessionId }],
  ['agent.queue', { sessionId, prompt: '  ' }],
  ['agent.queueRemove', {}],
  ['agent.run', { sessionId, prompt: 'x', continueFrom: sessionId }],
  ['agent.run', { prompt: 'x', continueFrom: '-invalid' }],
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
  ['pins.list', { profileId: 5 }],
  ['pins.list', { profileId: '../Default' }],
  ['agent.sessions', { offset: 0.5 }],
  ['agent.sessions', { limit: Infinity }],
] as const;

for (const [type, params] of invalidRequests) {
  test(`rejects invalid parameters before dispatching ${type} ${inspect(params)}`, async (t) => {
    const hub = testHub(t);
    const dispatch = () => assert.fail('Invalid request reached its dispatcher');
    for (const method of ['run', 'steer', 'stop', 'inspect', 'handback', 'sessions'] as const) {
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

test('B-034 agent.run with a key already seen returns the first run instead of starting another', async (t) => {
  const hub = testHub(t);
  const run = t.mock.method(hub.agent, 'run', () => `run-${run.mock.callCount() + 1}`);
  const key = 'k-0123456789abcdef';
  const phoneA = { user: null } as ClientSession;
  const phoneB = { user: null } as ClientSession;

  const first = hub.handlers['agent.run'](phoneA, { prompt: 'Start', idempotencyKey: key });
  const resent = hub.handlers['agent.run'](phoneB, { prompt: 'Start', idempotencyKey: key });
  assert.deepEqual(await first, { runId: 'run-1' });
  assert.deepEqual(await resent, { runId: 'run-1' }, 'a resend while the first is in flight waits for it');
  assert.deepEqual(await hub.handlers['agent.run'](phoneA, { prompt: 'Start', idempotencyKey: key }), { runId: 'run-1' }, 'a resend after the reply was lost');
  assert.equal(run.mock.callCount(), 1, 'one aside exec');

  assert.deepEqual(await hub.handlers['agent.run'](phoneA, { prompt: 'Start', idempotencyKey: 'k-other-0123456789' }), { runId: 'run-2' }, 'another key is another run');
  assert.deepEqual(await hub.handlers['agent.run'](phoneA, { prompt: 'Start' }), { runId: 'run-3' }, 'a phone without keys works as before');
  assert.deepEqual(await hub.handlers['agent.run'](phoneA, { prompt: 'Start' }), { runId: 'run-4' });
  assert.equal(run.mock.callCount(), 4);
});

test('B-034 an agent.run that failed to start can be retried with the same key', async (t) => {
  const hub = testHub(t);
  let fail = true;
  const run = t.mock.method(hub.agent, 'run', () => {
    if (fail) throw new Error('spawn aside ENOENT');
    return 'run-ok';
  });
  const key = 'k-retry-0123456789';
  await assert.rejects(hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key }), /ENOENT/);
  fail = false;
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key }), { runId: 'run-ok' });
  assert.equal(run.mock.callCount(), 2);
});

test('B-034 agent.run keys expire after a while', async (t) => {
  const hub = testHub(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const run = t.mock.method(hub.agent, 'run', () => `run-${run.mock.callCount() + 1}`);
  const key = 'k-expire-0123456789';
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key }), { runId: 'run-1' });
  t.mock.timers.tick(9 * 60_000);
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key }), { runId: 'run-1' });
  t.mock.timers.tick(2 * 60_000);
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key }), { runId: 'run-2' });
});

test('B-034 at capacity a retry of the oldest unexpired key still gets its run, and the key map stays bounded', async (t) => {
  const hub = testHub(t);
  const run = t.mock.method(hub.agent, 'run', () => `run-${run.mock.callCount() + 1}`);
  const keys = (hub as unknown as { runKeys: Map<string, unknown> }).runKeys;
  const key = (i: number) => `k-cap-${String(i).padStart(6, '0')}`;
  for (let i = 1; i <= 500; i++) await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key(i) });
  assert.equal(run.mock.callCount(), 500);
  assert.equal(keys.size, 500);
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key(1) }), { runId: 'run-1' }, 'the oldest key answers its own run');
  assert.equal(run.mock.callCount(), 500, 'no second aside exec');
  assert.deepEqual(await hub.handlers['agent.run'](client, { prompt: 'Start', idempotencyKey: key(501) }), { runId: 'run-501' });
  assert.ok(keys.size <= 500, `bounded (${keys.size})`);
});

test('B-033 an agent.run with a key failing with an odd error (non-string or throwing message) rejects without an unhandled rejection', async (t) => {
  const hub = testHub(t);
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  const odd = [
    { message: { toString: 1 } },
    Object.defineProperty({}, 'message', {
      get() {
        throw new Error('getter boom');
      },
    }),
  ];
  let i = 0;
  // Thrown before the upload wrapper, so the keyed-run cleanup sees the value as thrown.
  t.mock.method(hub.agent, 'isRunning', () => {
    throw odd[i++];
  });
  for (const n of [0, 1]) {
    const res = hub.handlers['agent.run'](client, { sessionId, prompt: 'Start', idempotencyKey: `k-odd-error-${n}-0123` });
    await assert.rejects(res);
  }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(rejections, [], 'no unhandled rejection (it would end the bridge)');
});

for (const kind of ['steer'] as const) {
  test(`B-048 agent.${kind} with a key already seen answers with the first result instead of sending it to Aside again`, async (t) => {
    const hub = testHub(t);
    t.mock.method(hub.agent, 'isSessionRunning', async () => true);
    const call = t.mock.method(hub.agent, kind, async () => '');
    const key = `k-${kind}-0123456789`;
    const first = hub.handlers[`agent.${kind}`](client, { sessionId, prompt: 'Also this', idempotencyKey: key });
    const inFlight = hub.handlers[`agent.${kind}`](client, { sessionId, prompt: 'Also this', idempotencyKey: key });
    assert.deepEqual(await first, {});
    assert.deepEqual(await inFlight, {});
    assert.deepEqual(await hub.handlers[`agent.${kind}`](client, { sessionId, prompt: 'Also this', idempotencyKey: key }), {}, 'a resend after the reply was lost');
    assert.equal(call.mock.callCount(), 1, `one aside session ${kind}`);

    await hub.handlers[`agent.${kind}`](client, { sessionId: 'otherSession1', prompt: 'Also this', idempotencyKey: key });
    assert.equal(call.mock.callCount(), 2, 'keys are per session');
    await hub.handlers[`agent.${kind}`](client, { sessionId, prompt: 'Also this' });
    await hub.handlers[`agent.${kind}`](client, { sessionId, prompt: 'Also this' });
    assert.equal(call.mock.callCount(), 4, 'without a key every request is sent, as before');
  });

  test(`B-048 a deduped agent.${kind} resend does not copy its uploads a second time`, async (t) => {
    const hub = testHub(t);
    const dir = join(hub.cfg.asideHome, 'sessions', `2026-12-06_${sessionId}`);
    mkdirSync(dir, { recursive: true });
    const info = await hub.uploads.put('a.txt', 'text/plain', Readable.from([Buffer.from('a')]));
    t.mock.method(hub.agent, 'isSessionRunning', async () => true);
    const call = t.mock.method(hub.agent, kind, async () => '');
    const params = { sessionId, prompt: 'See file', uploads: [info.id], idempotencyKey: `k-${kind}-up-0123456789` };
    assert.deepEqual(await hub.handlers[`agent.${kind}`](client, params), {});
    assert.deepEqual(await hub.handlers[`agent.${kind}`](client, params), {}, 'the spent upload id is not looked up again');
    assert.equal(call.mock.callCount(), 1);
    assert.deepEqual(readdirSync(join(dir, 'attachments')), ['a.txt'], 'one copy');
  });

  test(`B-048 an agent.${kind} Aside refused can be sent again with the same key`, async (t) => {
    const hub = testHub(t);
    t.mock.method(hub.agent, 'isSessionRunning', async () => true);
    let fail = true;
    const call = t.mock.method(hub.agent, kind, async () => {
      if (fail) throw new Error('aside refused');
      return '';
    });
    const params = { sessionId, prompt: 'x', idempotencyKey: `k-${kind}-fail-0123456789` };
    await assert.rejects(hub.handlers[`agent.${kind}`](client, params), /aside refused/);
    fail = false;
    assert.deepEqual(await hub.handlers[`agent.${kind}`](client, params), {});
    assert.equal(call.mock.callCount(), 2);
  });
}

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

for (const mode of ['steer'] as const) {
  test(`a rejected ${mode} keeps its staged files for the retry and removes only its own copies (B-009)`, async (t) => {
    const hub = testHub(t);
    const dir = join(hub.cfg.asideHome, 'sessions', `2026-12-06_${sessionId}`);
    mkdirSync(join(dir, 'attachments'), { recursive: true });
    writeFileSync(join(dir, 'attachments', 'report.pdf'), 'older');
    const info = await hub.uploads.put('report.pdf', 'application/pdf', Readable.from([Buffer.from('%PDF-1.7')]));
    t.mock.method(hub.agent, 'isSessionRunning', async () => true);
    const seen: string[][] = [];
    let fail = true;
    const call = t.mock.method(hub.agent, mode, async () => {
      // Aside may read the files as soon as it has the prompt: they are in place before the call.
      seen.push(readdirSync(join(dir, 'attachments')).sort());
      if (fail) throw new Error(`aside session ${mode} failed: session is busy`);
      return '';
    });
    await assert.rejects(hub.handlers[`agent.${mode}`](client, { sessionId, prompt: 'Read it', uploads: [info.id] }), /busy/);
    assert.deepEqual(seen[0], ['report (2).pdf', 'report.pdf']);
    assert.equal(hub.uploads.resolve([info.id]).length, 1, 'the staged id still resolves');
    assert.deepEqual(readdirSync(join(dir, 'attachments')), ['report.pdf'], "only the attempt's copy is removed");
    assert.equal(readFileSync(join(dir, 'attachments', 'report.pdf'), 'utf8'), 'older');

    fail = false;
    await hub.handlers[`agent.${mode}`](client, { sessionId, prompt: 'Read it', uploads: [info.id] });
    assert.equal(call.mock.callCount(), 2);
    assert.deepEqual(readdirSync(join(dir, 'attachments')).sort(), ['report (2).pdf', 'report.pdf']);
    assert.equal(readFileSync(join(dir, 'attachments', 'report (2).pdf'), 'utf8'), '%PDF-1.7');
    assert.throws(() => hub.uploads.resolve([info.id]), { status: 410 }, 'the id is spent once the call succeeded');
  });
}

/** Runs `body` while the staging folder refuses removals, as a filesystem error while dropping staged files would. */
async function withStagingLocked<T>(stagedPath: string, body: () => T | Promise<T>): Promise<T> {
  const root = dirname(dirname(stagedPath));
  chmodSync(root, 0o555);
  try {
    return await body();
  } finally {
    chmodSync(root, 0o755);
  }
}

for (const mode of ['steer'] as const) {
  test(`a ${mode} Aside took stays a success when dropping its staged files fails; the ids are spent`, async (t) => {
    const hub = testHub(t);
    const dir = join(hub.cfg.asideHome, 'sessions', `2026-12-06_${sessionId}`);
    mkdirSync(dir, { recursive: true });
    const info = await hub.uploads.put('a.txt', 'text/plain', Readable.from([Buffer.from('a')]));
    const staged = hub.uploads.resolve([info.id])[0]!.path;
    t.mock.method(hub.agent, 'isSessionRunning', async () => true);
    const call = t.mock.method(hub.agent, mode, async () => '');
    await withStagingLocked(staged, () => hub.handlers[`agent.${mode}`](client, { sessionId, prompt: 'Read it', uploads: [info.id] }));
    assert.equal(call.mock.callCount(), 1);
    assert.equal(readFileSync(join(dir, 'attachments', 'a.txt'), 'utf8'), 'a', 'the copy Aside reads stays');
    assert.throws(() => hub.uploads.resolve([info.id]), { status: 410 }, 'the accepted id is retired');
  });
}

test('a resume Aside refuses at launch keeps its staged files and removes its copies (B-009)', async (t) => {
  const hub = testHub(t);
  const dir = join(hub.cfg.asideHome, 'sessions', `2026-12-06_${sessionId}`);
  mkdirSync(dir, { recursive: true });
  const info = await hub.uploads.put('a.txt', 'text/plain', Readable.from([Buffer.from('a')]));
  t.mock.method(hub.agent, 'run', () => {
    throw new Error('bridge is shutting down');
  });
  await assert.rejects(hub.handlers['agent.run'](client, { sessionId, prompt: 'x', uploads: [info.id] }));
  assert.equal(hub.uploads.resolve([info.id]).length, 1);
  assert.deepEqual(readdirSync(join(dir, 'attachments')), []);
});

test('a send naming a gone upload reports that id so only its card asks for a new upload (B-009)', async (t) => {
  const hub = testHub(t);
  const ok = await hub.uploads.put('a.txt', 'text/plain', Readable.from([Buffer.from('a')]));
  const goneId = '00000000-0000-0000-0000-000000000000';
  t.mock.method(hub.agent, 'isSessionRunning', async () => true);
  t.mock.method(hub.agent, 'steer', async () => assert.fail('a send with a gone file must not reach Aside'));
  await assert.rejects(hub.handlers['agent.steer'](client, { sessionId, prompt: 'x', uploads: [ok.id, goneId] }), { code: 'not_found', uploadIds: [goneId] });
});

/** Late delivery for a new session, with a fake clock; the run's `started` is in the agent's replay. */
async function lateRun(t: TestContext, extra: string[] = []) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00Z') });
  const hub = testHub(t);
  const info = await hub.uploads.put('photo.jpg', 'image/jpeg', Readable.from([Buffer.from('jpeg')]));
  const extras = [];
  for (const n of extra) extras.push(await hub.uploads.put(n, 'text/plain', Readable.from([Buffer.from(n)])));
  t.mock.method(hub.agent, 'run', () => 'run-1');
  const push = (hub.agent as unknown as { push: (r: { id: string; sessionId?: string; seq: number }, k: string, x?: object) => void }).push.bind(hub.agent);
  const run = { id: 'run-1', sessionId: undefined as string | undefined, seq: 0 };
  // As AsideAgent.run does: live in `runs` until its `done`.
  const runs = (hub.agent as unknown as { runs: Map<string, unknown> }).runs;
  runs.set('run-1', run);
  push(run, 'started', { text: 'Upload this' });
  await hub.handlers['agent.run'](client, { prompt: 'Upload this', uploads: [info.id, ...extras.map((x) => x.id)] });
  const events = () => hub.agent.replay().filter((e) => e.runId === 'run-1');
  const warnings = () => events().filter((e) => e.kind === 'warning');
  const session = () => {
    run.sessionId = 'newSession001';
    push(run, 'session');
  };
  const done = () => {
    runs.delete('run-1');
    push(run, 'done', { exitCode: 0 });
  };
  const dir = join(hub.cfg.asideHome, 'sessions', '2026-12-06_newSession001');
  return { hub, info, extras, events, warnings, session, done, dir };
}

const flush = () => new Promise<void>((r) => queueMicrotask(r));

test("a new session's folder that never appears gives the run one replayable warning; the files stay staged (B-012)", async (t) => {
  const { hub, info, events, warnings, session, done } = await lateRun(t);
  session();
  t.mock.timers.tick(5_000);
  assert.equal(warnings().length, 0, 'still waiting for the folder');
  t.mock.timers.tick(6_000);
  await flush();
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0]!.text!, /not attached/);
  assert.match(warnings()[0]!.text!, /photo\.jpg/);
  done();
  await flush();
  t.mock.timers.tick(20_000);
  assert.equal(warnings().length, 1, 'exactly one warning');
  const seqs = events().map((e) => e.seq);
  assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b), 'the warning takes the next seq of its run');
  assert.equal(hub.uploads.resolve([info.id]).length, 1, 'left to normal expiry');
});

test("a run that ends before its new session's folder appears warns once instead of dropping the files silently (B-012)", async (t) => {
  const { warnings, session, done } = await lateRun(t);
  session();
  done();
  await flush();
  assert.equal(warnings().length, 1);
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(warnings().length, 1);
});

test("a new session's folder that appears in time gets the files and no warning (B-012)", async (t) => {
  const { hub, info, warnings, session, done, dir } = await lateRun(t);
  session();
  t.mock.timers.tick(150);
  mkdirSync(dir, { recursive: true });
  t.mock.timers.tick(100);
  assert.equal(readFileSync(join(dir, 'attachments', 'photo.jpg'), 'utf8'), 'jpeg');
  done();
  await flush();
  t.mock.timers.tick(20_000);
  assert.equal(warnings().length, 0);
  assert.throws(() => hub.uploads.resolve([info.id]), { status: 410 });
  assert.ok(existsSync(dir));
});

test("a new session's file that cannot be copied is the only one reported; the message's other files reach the session (B-071)", async (t) => {
  const { hub, info, extras, warnings, session, done, dir } = await lateRun(t, ['a.txt', 'b.txt']);
  session();
  t.mock.timers.tick(150);
  mkdirSync(join(dir, 'attachments'), { recursive: true });
  writeFileSync(join(dir, 'attachments', 'photo.jpg'), 'not ours');
  t.mock.timers.tick(100);
  await flush();
  assert.equal(readFileSync(join(dir, 'attachments', 'a.txt'), 'utf8'), 'a.txt');
  assert.equal(readFileSync(join(dir, 'attachments', 'b.txt'), 'utf8'), 'b.txt');
  assert.equal(readFileSync(join(dir, 'attachments', 'photo.jpg'), 'utf8'), 'not ours', 'never replaced');
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0]!.text!, /Files not attached: photo\.jpg\./);
  assert.match(warnings()[0]!.text!, /EEXIST/);
  for (const x of extras) assert.throws(() => hub.uploads.resolve([x.id]), { status: 410 }, 'delivered files are retired');
  assert.equal(hub.uploads.resolve([info.id]).length, 1, 'the failed file is left to normal expiry');
  done();
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(warnings().length, 1, 'exactly one warning');
});

test("a new session's files delivered in time give no warning even when dropping the staged copies fails", async (t) => {
  const { hub, info, warnings, session, done, dir } = await lateRun(t);
  const staged = hub.uploads.resolve([info.id])[0]!.path;
  await withStagingLocked(staged, async () => {
    session();
    t.mock.timers.tick(150);
    mkdirSync(dir, { recursive: true });
    t.mock.timers.tick(100);
    await flush();
  });
  assert.equal(readFileSync(join(dir, 'attachments', 'photo.jpg'), 'utf8'), 'jpeg');
  done();
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(warnings().length, 0, 'no false "Files not attached"');
  assert.throws(() => hub.uploads.resolve([info.id]), { status: 410 });
});

test('P-cache-res M1 switching to another browser profile drops the resource store of the old one', async (t) => {
  const hub = testHub(t);
  const store = hub.resources;
  const oldKey = store.runKey;
  const path = store.register('https://cdn.test/me.png', 'asset')!;
  const internals = hub as unknown as { switchProfile: (p: { profileId: string; order: number }) => Promise<void>; settleProfileWaiters: (e?: unknown) => void };
  const switching = internals.switchProfile.call(hub, { profileId: 'other', order: 1 });
  assert.notEqual(store.runKey, oldKey);
  assert.equal(store.lookup(oldKey, path.split('/')[3]!), null);
  internals.settleProfileWaiters.call(hub);
  await switching;
  // The same profile again (a reconnect) keeps the store.
  const key = store.runKey;
  const again = internals.switchProfile.call(hub, { profileId: 'other', order: 2 });
  assert.equal(store.runKey, key);
  internals.settleProfileWaiters.call(hub);
  await again.catch(() => {});
});
