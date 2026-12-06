import { ChildProcess } from 'node:child_process';
import { on } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AsideAgent, extractSessionId } from './aside-agent.ts';
import { ModelCatalog, buildModelList, parseFrontMatter } from './catalog.ts';
import { OptionError, buildPrompt, validateRunOptions } from './prompt.ts';
import { toSummary } from './session-store.ts';

const cache = {
  '["models","aside-catalog","v2"]': {
    value: { models: [{ id: 'gpt-6-sol', name: 'GPT-6 Sol', availableThinkingLevels: ['low', 'medium', 'high', 'xhigh'] }] },
  },
  '["models","provider-catalog","openai-codex"]': {
    value: {
      visibleModelIds: ['gpt-6-sol', 'gpt-5.6-sol', 'hidden-for-account'],
      models: [
        { id: 'gpt-6-sol', name: 'x', supportsFastMode: true },
        { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', supportsFastMode: false, thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' } },
        { id: 'hidden-for-account', name: 'nope' },
      ],
    },
  },
  '["models","provider-catalog","anthropic"]': {
    value: { visibleModelIds: ['claude-opus-5-5'], models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', supportsFastMode: true }] },
  },
};
const connected = {
  providers: {
    'openai-codex': { accountModelCatalog: { modelIds: ['gpt-6-sol', 'gpt-5.6-sol'] } },
    'claude-code': { accountModelCatalog: {} },
  },
};

test('model list: connected providers only, account allowlist, v2 names and levels', () => {
  const models = buildModelList(connected, cache);
  assert.deepEqual(
    models.map((m) => m.ref),
    ['openai-codex/gpt-6-sol', 'openai-codex/gpt-5.6-sol', 'claude-code/claude-opus-5-5'],
  );
  assert.equal(models[0]!.name, 'GPT-6 Sol');
  assert.deepEqual(models[0]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0]!.fastMode, true);
  assert.deepEqual(models[1]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(models[2]!.name, 'Claude Opus 5.5');
});

test('model list: missing catalogs degrade to empty', () => {
  assert.deepEqual(buildModelList({}, {}), []);
  assert.deepEqual(buildModelList({ providers: { unknown: {} } }, cache), []);
});

// B-045: Aside lists only some providers in models.json (claude-code with its account catalog);
// a provider connected by sign-in (openai-codex) shows up only as a credentials.json key.
test('model list: providers connected in credentials.json but absent from models.json are listed from their catalog', () => {
  const claudeOnly = { providers: { 'claude-code': { accountModelCatalog: { credentialFingerprint: 'f', scopes: { s: { modelIds: ['claude-opus-5-5'] } } } } } };
  const models = buildModelList(claudeOnly, cache, ['openai-codex', 'claude-code']);
  assert.deepEqual(
    models.map((m) => m.ref),
    ['claude-code/claude-opus-5-5', 'openai-codex/gpt-6-sol', 'openai-codex/gpt-5.6-sol', 'openai-codex/hidden-for-account'],
  );
  assert.deepEqual(new Set(models.map((m) => m.provider)), new Set(['claude-code', 'openai-codex']));
  assert.equal(models[1]!.name, 'GPT-6 Sol');
  // Without credentials the old behaviour stands.
  assert.deepEqual(buildModelList(claudeOnly, cache).map((m) => m.ref), ['claude-code/claude-opus-5-5']);
});

test('model catalog: reads credentials.json keys only, ignores signed-out ones, and re-reads when credentials change', (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-models-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'cache'));
  writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: { 'claude-code': { accountModelCatalog: { credentialFingerprint: 'f', scopes: {} } } } }));
  writeFileSync(join(home, 'cache', 'models.json'), JSON.stringify(cache));
  const secret = 'SECRET-TOKEN-VALUE-1234';
  const creds = (codexState: string) =>
    JSON.stringify({
      'openai-codex': { type: 'oauth', state: codexState, access: secret, refresh: `${secret}-r`, accountId: `${secret}-acct`, expires: 1 },
      'claude-code': { type: 'oauth', state: 'active', access: secret, refresh: `${secret}-r`, expires: 1 },
    });
  const credPath = join(home, 'credentials.json');
  writeFileSync(credPath, creds('revoked'));
  const catalog = new ModelCatalog(home);
  assert.deepEqual(catalog.list().map((m) => m.provider), ['claude-code']);

  writeFileSync(credPath, creds('active'));
  utimesSync(credPath, new Date(), new Date(Date.now() + 5_000));
  const models = catalog.list();
  assert.ok(models.some((m) => m.ref === 'openai-codex/gpt-6-sol'), JSON.stringify(models.map((m) => m.ref)));
  assert.ok(!JSON.stringify(models).includes('SECRET'), 'no credential value in the model list');
});

test('front matter: quoted and bare values', () => {
  assert.deepEqual(parseFrontMatter('---\nname: "nshift-relogin"\ndescription: "Check \\"all\\" tabs"\n---\n# x'), { name: 'nshift-relogin', description: 'Check "all" tabs' });
  assert.deepEqual(parseFrontMatter('---\nname: slack\ndescription: Read this.\nicon: x\n---'), { name: 'slack', description: 'Read this.' });
  assert.deepEqual(parseFrontMatter('# no front matter'), {});
});

test('prompt: unchanged without context, delimited preamble with skills and tabs', () => {
  assert.equal(buildPrompt('hi', {}), 'hi');
  const p = buildPrompt('compare them', { skills: ['slack'], tabs: [{ id: 'T1', title: 'Jira\nboard', url: 'https://x' }] });
  assert.match(p, /^\[Context from Aside Tether\]\nUse these Aside skills for this task: slack\./);
  assert.match(p, /\[1\] Jira board \| https:\/\/x \| targetId T1/);
  assert.ok(p.endsWith('[/Context]\n\ncompare them'));
});

test('run options: rejects values that are not plain identifiers', () => {
  validateRunOptions({ model: 'openai-codex/gpt-5.6-sol', effort: 'high', speed: 'fast', profileId: 'c4cb80f3-2b92', skills: ['nshift-relogin'] });
  for (const bad of [{ model: '--help' }, { model: 'a/b c' }, { effort: 'turbo' }, { speed: 'slow' }, { profileId: '../x' }, { profileId: 5 }, { profileId: null }, { profileId: ['p1'] }, { skills: ['$(x)'] }]) {
    assert.throws(() => validateRunOptions(bad as never), OptionError, JSON.stringify(bad));
  }
});

test('run options reject leading dashes in identifiers', () => {
  for (const bad of [{ profileId: '--help' }, { model: '-provider/model' }, { model: 'provider/-model' }, { effort: '-high' }, { skills: ['-skill'] }]) {
    assert.throws(() => validateRunOptions(bad), OptionError);
  }
});

test('session row -> summary', () => {
  const s = toSummary({
    id: 'abc',
    title: 'T',
    status: 'idle',
    model: '{"provider":"openai-codex","modelId":"gpt-6-sol","thinkingLevel":"high","fastMode":true}',
    browser_binding: '{"profileId":"P1","windowId":1,"anchorTargetId":"TAB"}',
    active_tab_target_id: null,
    source: 'cli',
    created_at: 1_764_000_000,
    updated_at: 1_764_000_060,
  });
  assert.equal(s.profileId, 'P1');
  assert.equal(s.anchorTargetId, 'TAB');
  assert.equal(s.model?.modelId, 'gpt-6-sol');
  assert.equal(s.updatedAt, new Date(1_764_000_060_000).toISOString());
  assert.equal(toSummary({ ...({} as any), id: 'x', title: '', status: 'idle', model: '{}', browser_binding: null, created_at: 0, updated_at: 0 }).model, undefined);
});

test('driver errors become readable messages', async () => {
  const { toRequestError } = await import('../server/client-session.ts');
  assert.match(toRequestError(new Error('MCP tools/call timed out after 30000ms')).message, /didn't respond within 30 s/);
  assert.equal(toRequestError(new Error('Error: Error: No active browser tab is available to attach.\n at <eval>')).code, 'driver_unavailable');
  assert.equal(toRequestError(new Error('Error: Error: boom\n at <eval> (repl.js:3:1)')).message, 'boom');
});


test('session ID extraction requires a separator on the announcement', () => {
  const id = 'abcDef0123456789';
  const lines = ['Session connecting to browser', 'Session restarting browser binding.', 'created new session: ' + id];
  assert.deepEqual(lines.map(extractSessionId), [null, null, id]);
  assert.equal(extractSessionId('session id=abc-def_012345'), 'abc-def_012345');
});

test('session ID extraction ignores status lines before the announcement', () => {
  const id = 'vkmh1Dsk3CB6BCGp';
  const lines = ['Session: stopped', 'Session: running', 'Session: connecting...', 'Session id: pending', 'Resuming session: restarting browser', 'created new session: ' + id];
  assert.deepEqual(lines.map(extractSessionId), [null, null, null, null, null, id]);
  assert.equal(lines.map(extractSessionId).find(Boolean), id);
});

function testAgent(t: TestContext, script: string, opts: { cliTimeoutMs?: number } = {}): AsideAgent {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-agent-'));
  const asideBin = join(asideHome, 'fake-aside');
  writeFileSync(asideBin, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
  const agent = new AsideAgent({ asideBin, asideHome, profile: null, ...opts });
  t.after(() => {
    agent.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  return agent;
}

test('agent replay retains the live run start through 600 log events', { timeout: 5000 }, async (t) => {
  const agent = testAgent(t, `
    for (let i = 1; i <= 600; i++) console.error('progress ' + i);
    setTimeout(() => {}, 5000);
  `);
  const done = new Promise<void>((resolve) => {
    agent.on('event', (event) => { if (event.kind === 'done') resolve(); });
  });
  const runId = agent.run({ sessionId: 'testSession01', prompt: 'Keep this prompt', meta: { effort: 'low' } });
  try {
    let logCount = 0;
    for await (const [event] of on(agent, 'event')) {
      if (event.kind === 'done') assert.fail('Run finished before all progress arrived');
      if (event.kind === 'log' && ++logCount === 600) break;
    }
    const events = agent.replay();
    assert.equal(events[0]?.kind, 'started');
    assert.equal(events[0]?.runId, runId);
    assert.equal(events[0]?.text, 'Keep this prompt');
    assert.deepEqual(events[0]?.meta, { effort: 'low' });
    assert.equal(events.at(-1)?.text, 'progress 600');
    assert.equal(events.length, 500);
  } finally {
    agent.shutdown();
    await done;
  }
});

test('agent CLI rejects exit-zero output only when it is a single Error line', async (t) => {
  const agent = testAgent(t, `
    const output = process.argv.at(-1);
    if (output === 'nonzero') {
      console.error('failed command');
      process.exitCode = 1;
    } else {
      console.log(output);
    }
  `);
  const sessionId = 'testSession01';
  assert.equal(await agent.steer(sessionId, 'Delivered\nError: quoted'), 'Delivered\nError: quoted\n');
  assert.equal(await agent.steer(sessionId, 'Error: quoted\nDelivered'), 'Error: quoted\nDelivered\n');
  await assert.rejects(agent.steer(sessionId, 'Error: session not found'), /session not found/);
  await assert.rejects(agent.steer(sessionId, 'nonzero'), /failed command/);
});

test('session list CLI fallback never answers a profile filter with every profile', async (t) => {
  // No state.db in the test home: the agent lists through `aside session list --json`, which has no profiles.
  const agent = testAgent(t, `
    const at = '2026-11-26T10:00:00.000Z';
    console.log(JSON.stringify({ sessions: ['s1', 's2', 's3'].map((id) => ({ id, title: id, status: 'idle', createdAt: at, updatedAt: at })) }));
  `);
  assert.deepEqual((await agent.sessions({})).items.map((s) => s.id), ['s1', 's2', 's3']);
  await assert.rejects(agent.sessions({ profileId: 'work' }), /profile filter/i);
});

// ------------------------------------------------------------------ P-w2-cli-timeout (B-030)

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fake `aside` whose `session <cmd>` calls hang. Commands in `stubborn` also ignore SIGTERM, so
 * only SIGKILL ends them. Every call appends `<cmd> <pid>` to a file once it is ready.
 */
function hungAgent(t: TestContext, stubborn: string[], opts: { cliTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tether-test-hung-'));
  const pidFile = join(dir, 'pids');
  const agent = testAgent(
    t,
    `
    const fs = require('node:fs');
    const cmd = process.argv[2] === 'session' ? process.argv[3] : process.argv[2];
    if (${JSON.stringify(stubborn)}.includes(cmd)) process.on('SIGTERM', () => {});
    fs.appendFileSync(${JSON.stringify(pidFile)}, cmd + ' ' + process.pid + '\\n');
    setTimeout(() => {}, 20000);
  `,
    opts,
  );
  const pids = (cmd?: string): number[] =>
    (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean) : [])
      .map((l) => l.split(' '))
      .filter(([c]) => !cmd || c === cmd)
      .map(([, pid]) => Number(pid));
  t.after(() => {
    for (const pid of pids()) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const waitPids = async (n: number, cmd?: string) => {
    const until = Date.now() + 10000;
    while (pids(cmd).length < n) {
      if (Date.now() > until) assert.fail(`timed out waiting for ${n} fake aside ${cmd ?? ''} call(s)`);
      await sleep(20);
    }
  };
  return { agent, pids, waitPids };
}

/** Settles with the promise or, after `ms`, with 'pending' (a hung call must not hang the test). */
const settledWithin = <T>(p: Promise<T>, ms: number): Promise<{ value: T } | { error: Error } | 'pending'> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve('pending'), ms);
    const settle = (res: { value: T } | { error: Error }) => {
      clearTimeout(timer);
      resolve(res);
    };
    p.then((value) => settle({ value }), (error: Error) => settle({ error }));
  });

test('T1 a hung session steer is rejected "timed out" and its child is killed even if it ignores SIGTERM', { timeout: 15000 }, async (t) => {
  const { agent, pids } = hungAgent(t, ['steer'], { cliTimeoutMs: 1000 });
  const t0 = Date.now();
  // timeout 1 s + SIGKILL grace 1 s + margin
  const res = await settledWithin(agent.steer('testSession01', 'secret prompt text'), 4000);
  assert.notEqual(res, 'pending', 'steer must settle within timeout + grace');
  assert.ok(typeof res === 'object' && 'error' in res, 'steer must be rejected');
  assert.match(res.error.message, /timed out/);
  assert.ok(Date.now() - t0 >= 900, 'not rejected before the timeout');
  // Under heavy load the child can get the SIGTERM before it is ready (it then dies at once and logs no pid).
  const until = Date.now() + 3000;
  const gone = () => pids('steer').every((pid) => !pidAlive(pid));
  while (!(pids('steer').length > 0 && gone()) && Date.now() < until) await sleep(25);
  assert.ok(gone(), 'steer child that ignores SIGTERM must be SIGKILLed after the grace');
});

test('T2 bridge shutdown terminates in-flight steer and stop children before it resolves', { timeout: 15000 }, async (t) => {
  const { agent, pids, waitPids } = hungAgent(t, ['steer', 'stop']);
  const steer = settledWithin(agent.steer('testSession01', 'hello'), 8000);
  const stop = settledWithin(agent.stop('testSession01'), 8000);
  await waitPids(2);
  const [steerPid, stopPid] = [pids('steer')[0]!, pids('stop')[0]!];
  await agent.shutdown();
  assert.equal(pidAlive(steerPid), false, 'steer child must be gone when shutdown resolves');
  assert.equal(pidAlive(stopPid), false, 'stop child must be gone when shutdown resolves');
  for (const res of [await steer, await stop]) {
    assert.ok(typeof res === 'object' && 'error' in res, 'in-flight call must be rejected by shutdown');
    assert.match(res.error.message, /cancelled/);
  }
});

test('T3 a timed-out stop does not mark the later run end as stopped', { timeout: 15000 }, async (t) => {
  const { agent, pids, waitPids } = hungAgent(t, ['stop'], { cliTimeoutMs: 1000 });
  const done = new Promise<{ stopped?: boolean }>((resolve) => {
    agent.on('event', (event) => { if (event.kind === 'done') resolve(event); });
  });
  agent.run({ sessionId: 'testSession01', prompt: 'long task' });
  await waitPids(1, 'resume');
  const res = await settledWithin(agent.stop('testSession01'), 2500);
  // The run then ends on its own (crash), not through a Stop.
  process.kill(pids('resume')[0]!, 'SIGKILL');
  const ev = await done;
  assert.equal(ev.stopped, undefined, 'a Stop that never succeeded must not report the run as stopped');
  assert.ok(typeof res === 'object' && 'error' in res, 'the hung stop must be rejected');
  assert.match(res.error.message, /timed out/);
});

test('T4 CLI timeout and cancel errors never contain the prompt', { timeout: 15000 }, async (t) => {
  // Children die on the first SIGTERM here: the message must still say "timed out", not "exited null".
  const { agent } = hungAgent(t, [], { cliTimeoutMs: 300 });
  const prompt = 'private words --and "flags"';
  for (const call of ['steer', 'queue'] as const) {
    const res = await settledWithin(agent[call]('testSession01', prompt), 3000);
    assert.ok(typeof res === 'object' && 'error' in res, `${call} must be rejected`);
    assert.equal(res.error.message, `aside session ${call} timed out`);
    assert.ok(!res.error.message.includes('private words'), 'no prompt in the error text');
  }
  const { agent: slow, waitPids: waitSlow } = hungAgent(t, []);
  const pending = settledWithin(slow.steer('testSession01', prompt), 5000);
  await waitSlow(1, 'steer');
  await slow.shutdown();
  const res = await pending;
  assert.ok(typeof res === 'object' && 'error' in res, 'steer must be rejected by shutdown');
  assert.equal(res.error.message, 'aside session steer cancelled');
});

// ------------------------------------------------------------------ P-w3-runkill (B-104)

/**
 * Fake `aside` whose run hangs. On SIGTERM it either ignores the signal ('trap': only SIGKILL
 * ends it) or exits 0 by itself a little later ('graceful'). `runPid` is the run child's pid once
 * its SIGTERM handler is in place.
 */
function runChildAgent(t: TestContext, onTerm: 'trap' | 'graceful') {
  const dir = mkdtempSync(join(tmpdir(), 'tether-test-runkill-'));
  const pidFile = join(dir, 'pid');
  const agent = testAgent(
    t,
    `
    const fs = require('node:fs');
    process.on('SIGTERM', () => { ${onTerm === 'graceful' ? 'setTimeout(() => process.exit(0), 150);' : ''} });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setTimeout(() => {}, 20000);
  `,
  );
  const readPid = (): number | null => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) || null : null);
  t.after(() => {
    const pid = readPid();
    if (pid && pidAlive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const runPid = async (): Promise<number> => {
    const until = Date.now() + 10000;
    for (;;) {
      const pid = readPid();
      if (pid) return pid;
      if (Date.now() > until) assert.fail('timed out waiting for the fake aside run child');
      await sleep(20);
    }
  };
  return { agent, runPid };
}

test('R1 a run child that ignores SIGTERM is gone when bridge shutdown resolves (SIGKILL after the grace)', { timeout: 15000 }, async (t) => {
  const { agent, runPid } = runChildAgent(t, 'trap');
  agent.run({ prompt: 'long task' });
  const pid = await runPid();
  const t0 = Date.now();
  // grace 1 s + margin; the bound is 2 x grace
  const res = await settledWithin(agent.shutdown(), 3500);
  assert.notEqual(res, 'pending', 'shutdown must resolve within the bound');
  assert.equal(pidAlive(pid), false, 'run child that ignores SIGTERM must be gone when shutdown resolves');
  assert.ok(Date.now() - t0 >= 900, 'SIGKILL only after the grace');
});

test('R2 a run child that exits on SIGTERM is waited for by shutdown and never SIGKILLed', { timeout: 15000 }, async (t) => {
  const kill = t.mock.method(ChildProcess.prototype, 'kill');
  const { agent, runPid } = runChildAgent(t, 'graceful');
  const done = new Promise<{ exitCode?: number }>((resolve) => {
    agent.on('event', (event) => { if (event.kind === 'done') resolve(event); });
  });
  agent.run({ prompt: 'long task' });
  const pid = await runPid();
  const res = await settledWithin(agent.shutdown(), 3500);
  assert.notEqual(res, 'pending', 'shutdown must resolve within the bound');
  assert.equal(pidAlive(pid), false, 'run child must be gone when shutdown resolves');
  const ev = await settledWithin(done, 3000);
  assert.ok(typeof ev === 'object' && 'value' in ev, 'the run must report done');
  assert.equal(ev.value.exitCode, 0, 'the child ended by itself on SIGTERM');
  // Past the grace: the SIGKILL timer must have been dropped at the exit.
  await sleep(1300);
  assert.deepEqual(kill.mock.calls.map((c) => c.arguments[0]), ['SIGTERM']);
});

test('R3 shutdown resolves within twice the grace even if a run child survives the SIGKILL', { timeout: 15000 }, async (t) => {
  const realKill = ChildProcess.prototype.kill;
  // The SIGKILL is swallowed: the child stays alive, as if the kill were never reported.
  t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal?: NodeJS.Signals | number) {
    return signal === 'SIGKILL' ? true : realKill.call(this, signal);
  });
  const { agent, runPid } = runChildAgent(t, 'trap');
  agent.run({ prompt: 'long task' });
  const pid = await runPid();
  const res = await settledWithin(agent.shutdown(), 3500);
  assert.notEqual(res, 'pending', 'shutdown must not hang past 2 x grace');
  assert.equal(pidAlive(pid), true, 'the child of this test survives (it is killed in the cleanup)');
});
