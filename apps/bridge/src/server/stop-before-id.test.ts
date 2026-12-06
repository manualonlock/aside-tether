import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentEvent } from '@aside-tether/protocol';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { Hub } from './hub.ts';

/** Hub over a fake `aside` CLI and no state.db (the running set comes from `session list --json`). */
function fixtureHub(t: TestContext, script: (home: string) => string) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-stop-before-id-'));
  const asideBin = join(asideHome, 'fake-aside');
  writeFileSync(asideBin, '#!/usr/bin/env node\n' + script(asideHome), { mode: 0o700 });
  const hub = new Hub({ asideBin, asideHome, asideProfile: null, token: 'test-token' } as Config, () => {});
  t.after(async () => {
    await hub.shutdown();
    for (const pid of pids(asideHome)) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(asideHome, { recursive: true, force: true });
  });
  return { hub, asideHome };
}

const COMMON = (home: string) => `
  const fs = require('node:fs');
  const path = require('node:path');
  const home = ${JSON.stringify(home)};
  const args = process.argv.slice(2);
  fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
  const marker = (name) => path.join(home, name);
`;

function pids(home: string): number[] {
  const f = join(home, 'exec.pids');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(Number) : [];
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cliCalls(home: string): string[][] {
  const f = join(home, 'cli.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];
}

function waitForEvent(hub: Hub, predicate: (ev: AgentEvent) => boolean, timeoutMs = 6000): Promise<AgentEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hub.agent.off('event', onEvent);
      reject(new Error('timed out waiting for agent event'));
    }, timeoutMs);
    const onEvent = (ev: AgentEvent) => {
      if (!predicate(ev)) return;
      clearTimeout(timer);
      hub.agent.off('event', onEvent);
      resolve(ev);
    };
    hub.agent.on('event', onEvent);
  });
}

async function waitFor(cond: () => boolean, timeoutMs = 4000, what = 'condition'): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const S = {} as ClientSession;

test('GA-cancel-before-id: Stop by runId before any session id kills the CLI child and ends the run stopped', { timeout: 8000 }, async (t) => {
  // `[[noid]]`-like run: the session id is never announced.
  const { hub, asideHome } = fixtureHub(t, (home) => `${COMMON(home)}
    if (args[0] === 'exec') {
      fs.appendFileSync(marker('exec.pids'), process.pid + '\\n');
      console.error('Connecting to browser');
      setTimeout(() => { console.log('finished anyway'); process.exit(0); }, 20000);
    } else if (args[0] === 'session' && args[1] === 'list') {
      console.log(JSON.stringify({ sessions: [] }));
    }
  `);
  const started = waitForEvent(hub, (e) => e.kind === 'log');
  const { runId } = await hub.handlers['agent.run'](S, { prompt: 'never announces an id' });
  await started;
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  await hub.handlers['agent.stop'](S, { runId });
  const ev = await done;
  assert.equal(ev.stopped, true);
  assert.equal(ev.sessionId, undefined);
  assert.equal(ev.kind, 'done');
  assert.equal(pids(asideHome).filter(pidAlive).length, 0, 'the run\'s CLI child is gone');
  assert.ok(!cliCalls(asideHome).some((a) => a[0] === 'session' && a[1] === 'stop'), 'no session to stop');
  assert.deepEqual(hub.agent.state().activeRunIds, []);
});

test('GA-cancel-before-id: a stubborn CLI child is SIGKILLed after the grace', { timeout: 8000 }, async (t) => {
  const { hub, asideHome } = fixtureHub(t, (home) => `${COMMON(home)}
    if (args[0] === 'exec') {
      fs.appendFileSync(marker('exec.pids'), process.pid + '\\n');
      process.on('SIGTERM', () => {});
      console.error('Connecting to browser');
      setTimeout(() => process.exit(0), 20000);
    } else if (args[0] === 'session' && args[1] === 'list') {
      console.log(JSON.stringify({ sessions: [] }));
    }
  `);
  const started = waitForEvent(hub, (e) => e.kind === 'log');
  const { runId } = await hub.handlers['agent.run'](S, { prompt: 'ignores SIGTERM' });
  await started;
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  await hub.handlers['agent.stop'](S, { runId });
  const ev = await done;
  assert.equal(ev.stopped, true);
  assert.equal(pids(asideHome).filter(pidAlive).length, 0);
});

test('GA-cancel-before-id: a session id that still arrives after a runId Stop is stopped in Aside at once', { timeout: 8000 }, async (t) => {
  // The id line is late: the CLI announces it while it handles the SIGTERM.
  const { hub, asideHome } = fixtureHub(t, (home) => `${COMMON(home)}
    if (args[0] === 'exec') {
      fs.appendFileSync(marker('exec.pids'), process.pid + '\\n');
      // The handler is in place before the line the test waits for: a Stop sent on that line must never
      // find the default SIGTERM action (the child killed before it can announce the id; B-062).
      process.on('SIGTERM', () => {
        console.error('created new session: sessLate000001');
        setTimeout(() => process.exit(1), 100);
      });
      console.error('Connecting to browser');
      setTimeout(() => process.exit(0), 20000);
    } else if (args[0] === 'session' && args[1] === 'list') {
      console.log(JSON.stringify({ sessions: [] }));
    }
  `);
  const started = waitForEvent(hub, (e) => e.kind === 'log');
  const { runId } = await hub.handlers['agent.run'](S, { prompt: 'late id' });
  await started;
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  await hub.handlers['agent.stop'](S, { runId });
  const ev = await done;
  assert.equal(ev.stopped, true);
  assert.equal(ev.sessionId, 'sessLate000001');
  await waitFor(() => cliCalls(asideHome).some((a) => a.join(' ') === 'session stop sessLate000001'), 3000, 'session stop for the late id');
});

test('GA-cancel-before-id: Stop by runId once the run has its session id stops the session as before', { timeout: 8000 }, async (t) => {
  const { hub, asideHome } = fixtureHub(t, (home) => `${COMMON(home)}
    if (args[0] === 'exec') {
      fs.appendFileSync(marker('exec.pids'), process.pid + '\\n');
      console.error('created new session: sessKnown00001');
      const iv = setInterval(() => { if (fs.existsSync(marker('stopped'))) { clearInterval(iv); process.exit(1); } }, 25);
      setTimeout(() => process.exit(0), 20000);
    } else if (args[0] === 'session' && args[1] === 'stop') {
      fs.writeFileSync(marker('stopped'), '1');
    } else if (args[0] === 'session' && args[1] === 'list') {
      console.log(JSON.stringify({ sessions: [] }));
    }
  `);
  const session = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run'](S, { prompt: 'has an id' });
  await session;
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  await hub.handlers['agent.stop'](S, { runId });
  const ev = await done;
  assert.equal(ev.stopped, true);
  assert.ok(cliCalls(asideHome).some((a) => a.join(' ') === 'session stop sessKnown00001'));
});

test('B-056: a Stop that lands before the turn starts is re-issued when the turn starts', { timeout: 10000 }, async (t) => {
  // Aside drops a stop for a session whose turn has not started yet; the turn starts 400 ms later.
  const { hub, asideHome } = fixtureHub(t, (home) => `${COMMON(home)}
    if (args[0] === 'exec') {
      fs.appendFileSync(marker('exec.pids'), process.pid + '\\n');
      fs.writeFileSync(marker('alive'), '1');
      console.error('created new session: sessEarly00001');
      const finish = (code, out) => { fs.rmSync(marker('alive'), { force: true }); if (out) console.log(out); process.exit(code); };
      setTimeout(() => {
        fs.writeFileSync(marker('turn'), '1');
        const iv = setInterval(() => { if (fs.existsSync(marker('stopped'))) { clearInterval(iv); finish(1); } }, 25);
      }, 400);
      setTimeout(() => finish(0, 'completed despite the stop'), 3000);
    } else if (args[0] === 'session' && args[1] === 'stop') {
      if (fs.existsSync(marker('turn'))) fs.writeFileSync(marker('stopped'), '1');
    } else if (args[0] === 'session' && args[1] === 'list') {
      const running = fs.existsSync(marker('turn')) && fs.existsSync(marker('alive')) && !fs.existsSync(marker('stopped'));
      console.log(JSON.stringify({ sessions: [{ id: 'sessEarly00001', status: running ? 'running' : 'idle' }] }));
    }
  `);
  const session = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run'](S, { prompt: 'stop me early' });
  await session;
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done', 8000);
  await hub.handlers['agent.stop'](S, { sessionId: 'sessEarly00001' });
  assert.ok(!existsSync(join(asideHome, 'turn')), 'the first Stop landed before the turn started');
  const ev = await done;
  assert.equal(ev.exitCode, 1, 'the run was stopped, it did not complete');
  assert.equal(ev.stopped, true);
  assert.ok(cliCalls(asideHome).filter((a) => a.join(' ') === 'session stop sessEarly00001').length >= 2, 'Stop re-issued after the turn started');
});

test('agent.stop validates its target: a sessionId or a runId', async (t) => {
  const { hub } = fixtureHub(t, (home) => COMMON(home));
  await assert.rejects(hub.handlers['agent.stop'](S, {} as never), { code: 'bad_request' });
  await assert.rejects(hub.handlers['agent.stop'](S, { runId: '--help' } as never), { code: 'bad_request' });
  await assert.rejects(hub.handlers['agent.stop'](S, { runId: 5 } as never), { code: 'bad_request' });
  // An unknown or finished run has nothing left to stop.
  assert.deepEqual(await hub.handlers['agent.stop'](S, { runId: '00000000-0000-4000-8000-000000000000' }), {});
});
