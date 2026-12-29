import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PROTOCOL_VERSION, type AgentEvent, type ServerMessage, type ServerMessageOf } from '@aside-tether/protocol';
import type WebSocket from 'ws';
import type { Config } from '../config.ts';
import { ClientSession } from './client-session.ts';
import { Hub } from './hub.ts';

interface SeedRow {
  id: string;
  status: string;
  title?: string;
  ephemeral?: number;
  incognito?: number;
  archived_at?: number | null;
  parent_id?: string | null;
  source?: string;
  updated_at?: number;
}

function createStateDb(asideHome: string, rows: SeedRow[] = []): DatabaseSync {
  const db = new DatabaseSync(join(asideHome, 'state.db'));
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT,
      browser_binding TEXT,
      active_tab_target_id TEXT,
      trigger TEXT,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      incognito INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      parent_id TEXT,
      created_at INTEGER NOT NULL DEFAULT 1764000000,
      updated_at INTEGER NOT NULL DEFAULT 1764000000
    );
  `);
  const insert = db.prepare(`
    INSERT INTO sessions (id, title, status, trigger, ephemeral, incognito, archived_at, parent_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    const ts = r.updated_at ?? 1_764_000_000;
    insert.run(
      r.id,
      r.title ?? r.id,
      r.status,
      JSON.stringify({ source: r.source ?? 'sidepanel' }),
      r.ephemeral ?? 0,
      r.incognito ?? 0,
      r.archived_at ?? null,
      r.parent_id ?? null,
      ts,
      ts,
    );
  }
  return db;
}

function writeFakeAside(asideHome: string, script: string): string {
  const bin = join(asideHome, 'fake-aside');
  writeFileSync(bin, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
  return bin;
}

function createFixtureHub(
  t: TestContext,
  opts: { rows?: SeedRow[]; withDb?: boolean; script?: string | ((asideHome: string) => string); token?: string } = {},
) {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-runstate-'));
  const db = opts.withDb === false ? null : createStateDb(asideHome, opts.rows ?? []);
  const src = typeof opts.script === 'function' ? opts.script(asideHome) : (opts.script ?? 'process.exit(0);\n');
  const asideBin = writeFakeAside(asideHome, src);
  const hub = new Hub(
    { asideBin, asideHome, asideProfile: null, token: opts.token ?? 'test-token' } as Config,
    () => {},
  );
  t.after(async () => {
    await hub.shutdown();
    db?.close();
    rmSync(asideHome, { recursive: true, force: true });
  });
  return { hub, db, asideHome, asideBin };
}

class FakeWebSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  bufferedAmount = 0;
  sent: ServerMessage[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Buffer): void {
    if (typeof data === 'string') this.sent.push(JSON.parse(data) as ServerMessage);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit('close');
  }
}

function connectClient(hub: Hub, token = 'test-token'): { ws: FakeWebSocket; session: ClientSession } {
  const ws = new FakeWebSocket();
  const session = new ClientSession(ws as unknown as WebSocket, hub, null);
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token, clientVersion: 'test' })), false);
  return { ws, session };
}

function waitForEvent(hub: Hub, predicate: (ev: AgentEvent) => boolean, timeoutMs = 4000): Promise<AgentEvent> {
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

test('(a) snapshot contains agent.state after replayed agent.events with running sessions from state.db', { timeout: 5000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    rows: [
      { id: 'sessRun000001', status: 'running' },
      { id: 'sessCliRun002', status: 'running', ephemeral: 1, source: 'cli' },
      { id: 'sessIdle00003', status: 'idle' },
      { id: 'sessArch00004', status: 'running', archived_at: 1764000001 },
      { id: 'sessChild0005', status: 'running', parent_id: 'sessRun000001' },
      { id: 'sessIncog0006', status: 'running', incognito: 1 },
      { id: 'sessEphem0007', status: 'running', ephemeral: 1, source: 'sidepanel' },
    ],
    script: (home) => `
      const fs = require('node:fs');
      console.error('created new session: sessOwned0008');
      const iv = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(join(home, 'release'))})) {
          clearInterval(iv);
          process.exit(0);
        }
      }, 20);
    `,
  });

  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'keep alive' });
  await sessionKnown;

  const snap = hub.snapshot();
  const lastEventIdx = snap.map((m) => m.t).lastIndexOf('agent.event');
  const stateIdx = snap.findIndex((m) => m.t === 'agent.state');

  assert.ok(lastEventIdx >= 0, 'expected replayed agent.event in snapshot');
  assert.ok(stateIdx > lastEventIdx, 'expected agent.state after replayed agent.events');

  const stateMsg = snap[stateIdx] as ServerMessageOf<'agent.state'>;
  assert.deepEqual(stateMsg.runningSessionIds, ['sessCliRun002', 'sessOwned0008', 'sessRun000001']);
  assert.deepEqual(stateMsg.activeRunIds, [runId]);

  writeFileSync(join(asideHome, 'release'), 'go');
  await waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
});

test('(b) after a fake run finishes, broadcast agent.state no longer lists its runId', { timeout: 5000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    script: (home) => `
      const fs = require('node:fs');
      console.error('created new session: sessFinish001');
      const iv = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(join(home, 'finish'))})) {
          clearInterval(iv);
          console.log('all done');
          process.exit(0);
        }
      }, 20);
    `,
  });

  const { ws } = connectClient(hub);
  const states = () => ws.sent.filter((m): m is ServerMessageOf<'agent.state'> => m.t === 'agent.state');

  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  const done = waitForEvent(hub, (e) => e.kind === 'done');
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'quick task' });
  await sessionKnown;

  assert.ok(states().some((s) => s.activeRunIds.includes(runId) && s.runningSessionIds.includes('sessFinish001')));

  writeFileSync(join(asideHome, 'finish'), '1');
  await done;
  await new Promise((r) => setTimeout(r, 30));

  const latest = states().at(-1);
  assert.ok(latest, 'expected broadcast agent.state after run finished');
  assert.equal(latest.activeRunIds.includes(runId), false, 'finished runId should not be in activeRunIds');
  assert.equal(latest.runningSessionIds.includes('sessFinish001'), false, 'finished sessionId should not be in runningSessionIds');
});

test('(c) poll timer not created with zero/unauthed clients, active while authed, deduplicated, cleared after last disconnect', { timeout: 5000 }, async (t) => {
  const { hub, db } = createFixtureHub(t, {
    rows: [{ id: 'sessPoll00001', status: 'idle' }],
  });

  assert.equal(hub.agentPollActive, false, 'poll timer must not exist with zero clients');

  const unauthedWs = new FakeWebSocket();
  new ClientSession(unauthedWs as unknown as WebSocket, hub, null);
  assert.equal(hub.agentPollActive, false, 'poll timer must not start for unauthenticated client');

  const c1 = connectClient(hub);
  assert.equal(hub.agentPollActive, true, 'poll timer must start when first client authenticates');

  const c2 = connectClient(hub);
  const countStates = (ws: FakeWebSocket) => ws.sent.filter((m) => m.t === 'agent.state').length;
  const beforeNoChange = countStates(c2.ws);

  await hub.refreshAgentState();
  assert.equal(countStates(c2.ws), beforeNoChange, 'must not broadcast when sets did not change');

  db!.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run('sessPoll00001');
  await hub.refreshAgentState();
  assert.equal(countStates(c2.ws), beforeNoChange + 1, 'must broadcast once when running set changes');
  await hub.refreshAgentState();
  assert.equal(countStates(c2.ws), beforeNoChange + 1, 'must not re-broadcast unchanged set');

  c1.ws.close();
  assert.equal(hub.agentPollActive, true, 'poll timer must stay active while another authed client remains');

  c2.ws.close();
  unauthedWs.close();
  assert.equal(hub.agentPollActive, false, 'poll timer must be cleared after last authed client disconnects');
});

test('(d) stop-requested run and state.db interrupted run emit done.stopped === true; plain failure does not', { timeout: 6000 }, async (t) => {
  const { hub, db } = createFixtureHub(t, {
    rows: [
      { id: 'sessStop00001', status: 'running' },
      { id: 'sessExtInt002', status: 'running' },
      { id: 'sessFail00003', status: 'running' },
    ],
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const { DatabaseSync } = require('node:sqlite');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      const marker = path.join(home, 'stop-marker');
      if (args[0] === 'session' && args[1] === 'stop') {
        fs.writeFileSync(marker, args[2]);
        process.exit(0);
      }
      const prompt = args.at(-1) || '';
      if (prompt === 'wait-stop') {
        console.error('created new session: sessStop00001');
        const iv = setInterval(() => {
          if (fs.existsSync(marker)) {
            clearInterval(iv);
            process.exit(1);
          }
        }, 20);
      } else if (prompt === 'ext-interrupt') {
        console.error('created new session: sessExtInt002');
        setTimeout(() => {
          const d = new DatabaseSync(path.join(home, 'state.db'));
          d.prepare("UPDATE sessions SET status = 'interrupted' WHERE id = 'sessExtInt002'").run();
          d.close();
          process.exit(1);
        }, 40);
      } else {
        console.error('created new session: sessFail00003');
        setTimeout(() => {
          const d = new DatabaseSync(path.join(home, 'state.db'));
          d.prepare("UPDATE sessions SET status = 'failed' WHERE id = 'sessFail00003'").run();
          d.close();
          process.exit(1);
        }, 40);
      }
    `,
  });

  // 1. Bridge-requested stop (even when state.db is not 'interrupted')
  const stopSessionEv = waitForEvent(hub, (e) => e.kind === 'session' && e.sessionId === 'sessStop00001');
  const stopDoneEv = waitForEvent(hub, (e) => e.kind === 'done' && e.sessionId === 'sessStop00001');
  await hub.handlers['agent.run']({} as ClientSession, { prompt: 'wait-stop' });
  await stopSessionEv;
  db!.prepare("UPDATE sessions SET status = 'idle' WHERE id = 'sessStop00001'").run();
  await hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessStop00001' });
  const stopDone = await stopDoneEv;
  assert.equal(stopDone.exitCode, 1);
  assert.equal(stopDone.stopped, true);

  // 2. External interruption (state.db shows 'interrupted' at child close, no bridge stop)
  const extDoneEv = waitForEvent(hub, (e) => e.kind === 'done' && e.sessionId === 'sessExtInt002');
  await hub.handlers['agent.run']({} as ClientSession, { prompt: 'ext-interrupt' });
  const extDone = await extDoneEv;
  assert.equal(extDone.exitCode, 1);
  assert.equal(extDone.stopped, true);

  // 3. Plain failure (exit 1, DB 'failed', no stop)
  const failDoneEv = waitForEvent(hub, (e) => e.kind === 'done' && e.sessionId === 'sessFail00003');
  await hub.handlers['agent.run']({} as ClientSession, { prompt: 'plain-fail' });
  const failDone = await failDoneEv;
  assert.equal(failDone.exitCode, 1);
  assert.equal(failDone.stopped, undefined);
});

test('(e) steer/queue on idle session reject without invoking CLI; running session invokes CLI', { timeout: 5000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    rows: [
      { id: 'sessIdle00001', status: 'idle' },
      { id: 'sessInt000002', status: 'interrupted' },
      { id: 'sessRun000003', status: 'running' },
    ],
    script: (home) => `
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(join(home, 'cli.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
      process.exit(0);
    `,
  });

  const logPath = join(asideHome, 'cli.log');

  await assert.rejects(
    hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessIdle00001', prompt: 'late steer' }),
    { code: 'agent_failed', message: 'Session is not running — send it as a follow-up' },
  );
  await assert.rejects(
    hub.handlers['agent.queue']({} as ClientSession, { sessionId: 'sessIdle00001', prompt: 'late queue' }),
    { code: 'agent_failed', message: 'Session is not running — send it as a follow-up' },
  );
  await assert.rejects(
    hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessInt000002', prompt: 'after stop' }),
    { code: 'agent_failed', message: 'Session is not running — send it as a follow-up' },
  );
  assert.equal(existsSync(logPath), false, 'fake CLI must not be invoked for non-running sessions');

  await hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessRun000003', prompt: 'mid-run steer' });
  await hub.handlers['agent.queue']({} as ClientSession, { sessionId: 'sessRun000003', prompt: 'mid-run queue' });

  const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.deepEqual(calls, [
    ['session', 'steer', 'sessRun000003', '--', 'mid-run steer'],
  ]);
  assert.deepEqual(hub.queue.list().map((m) => [m.sessionId, m.text]), [['sessRun000003', 'mid-run queue']], 'the bridge keeps a queued message, Aside does not get it');
});

test('(f) CLI fallback when state.db is absent uses session list --json and retains last known set on error', { timeout: 5000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const mode = fs.readFileSync(${JSON.stringify(join(home, 'mode'))}, 'utf8').trim();
      if (mode === 'fail') {
        console.error('cli unavailable');
        process.exit(1);
      }
      console.log(JSON.stringify({
        sessions: [
          { id: 'sessCliOnly01', title: 'Live', status: 'running', createdAt: '', updatedAt: '' },
          { id: 'sessCliIdle02', title: 'Idle', status: 'idle', createdAt: '', updatedAt: '' },
        ],
      }));
    `,
  });

  const modePath = join(asideHome, 'mode');
  writeFileSync(modePath, 'ok');

  await hub.refreshAgentState();
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessCliOnly01']);

  writeFileSync(modePath, 'fail');
  await hub.refreshAgentState();
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessCliOnly01'], 'fallback error must keep last known set');
});

// ------------------------------------------------------------------ attempt 2 (review a1 required changes)

async function waitFor(cond: () => boolean, timeoutMs = 4000, what = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const agentStates = (ws: FakeWebSocket) => ws.sent.filter((m): m is ServerMessageOf<'agent.state'> => m.t === 'agent.state');

test('(g) identified live run stays in runningSessionIds while its Stop is pending; steer passes, duplicate resume is still refused', { timeout: 6000 }, async (t) => {
  const { hub, db, asideHome } = createFixtureHub(t, {
    rows: [{ id: 'sessPend00001', status: 'running' }],
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
      const wait = (file, then) => { const iv = setInterval(() => { if (fs.existsSync(path.join(home, file))) { clearInterval(iv); then(); } }, 20); };
      if (args[0] === 'session' && args[1] === 'stop') wait('stop-release', () => process.exit(0));
      else if (args[0] === 'session' && (args[1] === 'steer' || args[1] === 'queue')) process.exit(0);
      else { console.error('created new session: sessPend00001'); wait('stop-release', () => process.exit(1)); }
    `,
  });

  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'long task' });
  await sessionKnown;
  // Aside already flipped the row (e.g. "stopping"): SQLite no longer reports it as running.
  db!.prepare("UPDATE sessions SET status = 'idle' WHERE id = 'sessPend00001'").run();

  const stopping = hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessPend00001' });
  await waitFor(() => readFileSync(join(asideHome, 'cli.log'), 'utf8').includes('"stop"'), 3000, 'stop CLI call');

  const st = hub.agent.state({ refreshSync: true });
  assert.ok(st.runningSessionIds.includes('sessPend00001'), 'identified live run must stay running while its Stop is pending');
  assert.deepEqual(st.activeRunIds, [runId]);

  await hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessPend00001', prompt: 'still there?' });
  await assert.rejects(
    hub.handlers['agent.run']({} as ClientSession, { sessionId: 'sessPend00001', prompt: 'follow-up' }),
    { code: 'agent_failed', message: 'session is already running' },
  );

  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  writeFileSync(join(asideHome, 'stop-release'), '1');
  await stopping;
  assert.equal((await done).stopped, true);
});

test('(h) activeRunIds follows child liveness: exit with delayed stdio close, and a failed spawn', { timeout: 8000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    rows: [{ id: 'sessExit00001', status: 'idle' }],
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn } = require('node:child_process');
      console.error('created new session: sessExit00001');
      // A grandchild inherits stdout/stderr and keeps them open after this process exits.
      const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      fs.writeFileSync(path.join(${JSON.stringify(home)}, 'grandchild.pid'), String(g.pid));
      setTimeout(() => process.exit(0), 50);
    `,
  });
  t.after(() => {
    try {
      const pid = Number(readFileSync(join(asideHome, 'grandchild.pid'), 'utf8'));
      if (pid && pidAlive(pid)) process.kill(pid, 'SIGKILL');
    } catch {}
  });

  const { ws } = connectClient(hub);
  let doneSeen = false;
  const done = waitForEvent(hub, (e) => e.kind === 'done').then((e) => ((doneSeen = true), e));
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'exit early' });
  await waitFor(() => existsSync(join(asideHome, 'grandchild.pid')), 3000, 'grandchild');
  await waitFor(() => !hub.agent.state().activeRunIds.includes(runId), 1000, 'runId to leave activeRunIds after child exit');
  assert.equal(doneSeen, false, 'stdio still open: output collection (done) must not have finished yet');
  const last = agentStates(ws).at(-1);
  assert.ok(last && !last.activeRunIds.includes(runId), 'a state frame must publish the exit before close');
  await done;

  // A spawn that fails is never a live child.
  const broken = new Hub({ asideBin: join(asideHome, 'does-not-exist'), asideHome, asideProfile: null, token: 'x' } as Config, () => {});
  t.after(() => broken.shutdown());
  const failedDone = waitForEvent(broken, (e) => e.kind === 'done');
  const { runId: deadRun } = await broken.handlers['agent.run']({} as ClientSession, { prompt: 'nope' });
  assert.equal(broken.agent.state().activeRunIds.includes(deadRun), false, 'failed spawn must not be in activeRunIds');
  await failedDone;
});

test('(i) cold hello without state.db: first agent.state waits for the slow successful fallback', { timeout: 6000 }, async (t) => {
  const { hub } = createFixtureHub(t, {
    withDb: false,
    script: `
      setTimeout(() => {
        console.log(JSON.stringify({ sessions: [{ id: 'sessCold00001', title: 'x', status: 'running', createdAt: '', updatedAt: '' }] }));
        process.exit(0);
      }, 300);
    `,
  });
  const { ws } = connectClient(hub);
  await waitFor(() => agentStates(ws).length > 0, 3000, 'first agent.state');
  assert.deepEqual(agentStates(ws)[0]!.runningSessionIds, ['sessCold00001'], 'first agent.state must carry the fallback result');
  const types = ws.sent.map((m) => m.t);
  assert.ok(types.indexOf('agent.state') > types.lastIndexOf('agent.event'), 'replay before state');
});

test('(j) a stale fallback result never overwrites a newer SQLite read', { timeout: 6000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: `
      setTimeout(() => {
        console.log(JSON.stringify({ sessions: [{ id: 'sessOldList01', title: 'x', status: 'running', createdAt: '', updatedAt: '' }] }));
        process.exit(0);
      }, 400);
    `,
  });
  const pending = hub.refreshAgentState();
  await new Promise((r) => setTimeout(r, 100));
  const db = createStateDb(asideHome, [{ id: 'sessNewDb0001', status: 'running' }]);
  t.after(() => db.close());
  assert.equal(hub.agent.tryRefreshExternalSync(), true);
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessNewDb0001']);
  await pending;
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessNewDb0001'], 'older fallback result must be discarded');
});

test('(k) running-session actions acknowledge without waiting on a slow fallback list', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      if (args[0] === 'session' && args[1] === 'list') {
        fs.appendFileSync(path.join(home, 'list.pids'), process.pid + '\\n');
        setTimeout(() => { console.log(JSON.stringify({ sessions: [] })); process.exit(0); }, 3000);
      } else if (args[0] === 'session') {
        process.exit(0);
      } else {
        console.error('created new session: sessFast00001');
        const iv = setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) { clearInterval(iv); process.exit(0); } }, 20);
      }
    `,
  });
  t.after(() => {
    try {
      for (const pid of readFileSync(join(asideHome, 'list.pids'), 'utf8').split('\n').map(Number)) if (pid && pidAlive(pid)) process.kill(pid, 'SIGKILL');
    } catch {}
  });
  connectClient(hub);
  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'slow world' });
  await sessionKnown;

  for (const [name, call] of [
    ['steer', () => hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessFast00001', prompt: 'a' })],
    ['queue', () => hub.handlers['agent.queue']({} as ClientSession, { sessionId: 'sessFast00001', prompt: 'b' })],
    ['handback', () => hub.handlers['agent.handback']({} as ClientSession, { sessionId: 'sessFast00001' })],
    ['stop', () => hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessFast00001' })],
  ] as const) {
    const t0 = Date.now();
    await (call as () => Promise<unknown>)();
    assert.ok(Date.now() - t0 < 1500, `${name} must not wait on the fallback list (took ${Date.now() - t0} ms)`);
  }
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');
  writeFileSync(join(asideHome, 'release'), '1');
  await done;
});

test('(l) poll-owned fallback child is cancelled on last disconnect and on shutdown', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      process.on('SIGTERM', () => {}); // a stubborn child
      fs.appendFileSync(path.join(${JSON.stringify(home)}, 'list.pids'), process.pid + '\\n');
      setTimeout(() => process.exit(0), 20000);
    `,
  });
  const pids = () => (existsSync(join(asideHome, 'list.pids')) ? readFileSync(join(asideHome, 'list.pids'), 'utf8').split('\n').filter(Boolean).map(Number) : []);
  t.after(() => {
    for (const pid of pids()) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  });

  const c1 = connectClient(hub);
  await waitFor(() => pids().length === 1, 3000, 'first fallback child');
  const first = pids()[0]!;
  c1.ws.close();
  await waitFor(() => !pidAlive(first), 3000, 'fallback child to die after last disconnect');

  connectClient(hub);
  await waitFor(() => pids().length === 2, 3000, 'second fallback child');
  const second = pids()[1]!;
  await hub.shutdown();
  await waitFor(() => !pidAlive(second), 3000, 'fallback child to die after shutdown');
});

test('(m) no SessionStore reopen when a run closes after shutdown', { timeout: 6000 }, async (t) => {
  const { hub } = createFixtureHub(t, {
    rows: [{ id: 'sessShut00001', status: 'running' }],
    script: `
      console.error('created new session: sessShut00001');
      process.on('SIGTERM', () => setTimeout(() => process.exit(1), 50));
      setInterval(() => {}, 1000);
    `,
  });
  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  await hub.handlers['agent.run']({} as ClientSession, { prompt: 'x' });
  await sessionKnown;
  hub.agent.state({ refreshSync: true }); // opens the store
  const done = waitForEvent(hub, (e) => e.kind === 'done');
  await hub.shutdown();
  await done;
  const store = Reflect.get(hub.agent, 'store') as object;
  assert.equal(Reflect.get(store, 'db'), null, 'store must stay closed after shutdown');
});

test('(n) overlapping Stops: first fails, second terminates the run -> done.stopped', { timeout: 6000 }, async (t) => {
  const { hub, db, asideHome } = createFixtureHub(t, {
    rows: [{ id: 'sessTwoStop01', status: 'running' }],
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      if (args[0] === 'session' && args[1] === 'stop') {
        let first = true;
        try { fs.writeFileSync(path.join(home, 'stop1'), '1', { flag: 'wx' }); } catch { first = false; }
        if (first) {
          const iv = setInterval(() => { if (fs.existsSync(path.join(home, 'stop2-ok'))) { clearInterval(iv); console.error('Error: busy'); process.exit(1); } }, 10);
        } else {
          fs.writeFileSync(path.join(home, 'stop2-ok'), '1');
          process.exit(0);
        }
      } else {
        console.error('created new session: sessTwoStop01');
        const iv = setInterval(() => {
          if (fs.existsSync(path.join(home, 'stop2-ok'))) { clearInterval(iv); setTimeout(() => process.exit(1), 400); }
        }, 10);
      }
    `,
  });
  const sessionKnown = waitForEvent(hub, (e) => e.kind === 'session');
  const { runId } = await hub.handlers['agent.run']({} as ClientSession, { prompt: 'x' });
  await sessionKnown;
  db!.prepare("UPDATE sessions SET status = 'idle' WHERE id = 'sessTwoStop01'").run();
  const done = waitForEvent(hub, (e) => e.runId === runId && e.kind === 'done');

  const a = hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessTwoStop01' });
  await waitFor(() => existsSync(join(asideHome, 'stop1')), 3000, 'first stop to start');
  const b = hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessTwoStop01' });
  await assert.rejects(a);
  await b;
  const ev = await done;
  assert.equal(ev.exitCode, 1);
  assert.equal(ev.stopped, true, 'successful overlapping Stop must keep the stopped attribution');
});

// ------------------------------------------------------------------ attempt 3 (review a2 required changes)

const cliCalls = (logPath: string): string[][] =>
  existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];

test('(o) bridge shutdown completes stubborn fallback child termination before it resolves', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      process.on('SIGTERM', () => {}); // ignores SIGTERM: only the SIGKILL escalation ends it
      fs.appendFileSync(path.join(${JSON.stringify(home)}, 'list.pids'), process.pid + '\\n');
      setTimeout(() => process.exit(0), 20000);
    `,
  });
  const pids = () => (existsSync(join(asideHome, 'list.pids')) ? readFileSync(join(asideHome, 'list.pids'), 'utf8').split('\n').filter(Boolean).map(Number) : []);
  t.after(() => {
    for (const pid of pids()) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  });

  connectClient(hub);
  await waitFor(() => pids().length === 1, 3000, 'fallback child');
  const pid = pids()[0]!;
  await hub.shutdown();
  assert.equal(pidAlive(pid), false, 'fallback child must be terminated by the time shutdown resolves');
});

test('(p) concurrent handbacks on an idle session start at most one resume; the other steers', { timeout: 8000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    rows: [{ id: 'sessHand00001', status: 'idle' }],
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
      if (args[1] === 'resume') {
        const iv = setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) { clearInterval(iv); process.exit(0); } }, 20);
      } else process.exit(0);
    `,
  });
  const logPath = join(asideHome, 'cli.log');
  const results = await Promise.all([
    hub.handlers['agent.handback']({} as ClientSession, { sessionId: 'sessHand00001' }),
    hub.handlers['agent.handback']({} as ClientSession, { sessionId: 'sessHand00001' }),
  ]);
  const done = results[0]!.runId ?? results[1]!.runId;
  const resumes = () => cliCalls(logPath).filter((a) => a[1] === 'resume');
  await waitFor(() => cliCalls(logPath).length >= 2, 3000, 'both handback commands');
  assert.equal(resumes().length, 1, `exactly one resume expected, got ${JSON.stringify(cliCalls(logPath))}`);
  assert.equal(cliCalls(logPath).filter((a) => a[1] === 'steer').length, 1, 'the second handback steers the owned run');
  assert.equal(results.filter((r) => r.runId).length, 1);
  const finished = waitForEvent(hub, (e) => e.runId === done && e.kind === 'done');
  writeFileSync(join(asideHome, 'release'), '1');
  await finished;
});

test('(q) shutdown during the handback lookup sends no action command', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
      if (args[1] === 'list') {
        setTimeout(() => { console.log(JSON.stringify({ sessions: [{ id: 'sessHand00002', status: 'idle' }] })); process.exit(0); }, 3000);
      } else process.exit(0);
    `,
  });
  const logPath = join(asideHome, 'cli.log');
  const handback = hub.handlers['agent.handback']({} as ClientSession, { sessionId: 'sessHand00002' });
  handback.catch(() => {});
  await waitFor(() => cliCalls(logPath).some((a) => a[1] === 'list'), 3000, 'handback lookup to start');
  await hub.shutdown();
  await handback.catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(
    cliCalls(logPath).filter((a) => a[1] !== 'list'),
    [],
    'no resume/steer may be spawned after shutdown',
  );
});

test('(r) steer/queue never act on a lookup sampled before a completed Stop', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
      if (args[1] === 'list') {
        const status = fs.existsSync(path.join(home, 'stopped')) ? 'idle' : 'running'; // sampled at start
        let first = true;
        try { fs.writeFileSync(path.join(home, 'list1'), '1', { flag: 'wx' }); } catch { first = false; }
        const out = () => { console.log(JSON.stringify({ sessions: [{ id: 'sessStop00001', status }] })); process.exit(0); };
        if (!first) out();
        else { const iv = setInterval(() => { if (fs.existsSync(path.join(home, 'release'))) { clearInterval(iv); out(); } }, 20); }
      } else if (args[1] === 'stop') {
        fs.writeFileSync(path.join(home, 'stopped'), '1');
        process.exit(0);
      } else process.exit(0);
    `,
  });
  const logPath = join(asideHome, 'cli.log');
  const early = hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessStop00001', prompt: 'early' });
  early.catch(() => {});
  await waitFor(() => existsSync(join(asideHome, 'list1')), 3000, 'pre-Stop lookup to start');
  await hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessStop00001' });
  const lateSteer = hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessStop00001', prompt: 'late steer' });
  const lateQueue = hub.handlers['agent.queue']({} as ClientSession, { sessionId: 'sessStop00001', prompt: 'late queue' });
  lateSteer.catch(() => {});
  lateQueue.catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  writeFileSync(join(asideHome, 'release'), '1');
  const notRunning = { code: 'agent_failed', message: 'Session is not running — send it as a follow-up' };
  await assert.rejects(lateSteer, notRunning);
  await assert.rejects(lateQueue, notRunning);
  await assert.rejects(early, notRunning);
  assert.deepEqual(
    cliCalls(logPath).filter((a) => a[1] === 'steer' || a[1] === 'queue'),
    [],
    'no action CLI call may follow a lookup that predates the completed Stop',
  );
});

// ------------------------------------------------------------------ P1c-stale-steer (review a3 item 1)

test('(s) after a completed Stop, a failed status lookup never lets the cached running set authorize steer/queue', { timeout: 10000 }, async (t) => {
  const { hub, asideHome } = createFixtureHub(t, {
    withDb: false,
    script: (home) => `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = ${JSON.stringify(home)};
      const args = process.argv.slice(2);
      fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
      if (args[1] === 'list') {
        if (fs.readFileSync(path.join(home, 'mode'), 'utf8').trim() === 'fail') { console.error('cli unavailable'); process.exit(1); }
        console.log(JSON.stringify({ sessions: [{ id: 'sessStale0001', status: 'running' }] }));
        process.exit(0);
      } else if (args[1] === 'stop') {
        fs.writeFileSync(path.join(home, 'mode'), 'fail');
        process.exit(0);
      } else process.exit(0);
    `,
  });
  const logPath = join(asideHome, 'cli.log');
  const modePath = join(asideHome, 'mode');
  writeFileSync(modePath, 'ok');
  const actions = () => cliCalls(logPath).filter((a) => a[1] === 'steer' || a[1] === 'queue');

  await hub.refreshAgentState();
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessStale0001'], 'seeded cached running status');

  await hub.handlers['agent.stop']({} as ClientSession, { sessionId: 'sessStale0001' });
  const notRunning = { code: 'agent_failed', message: 'Session is not running — send it as a follow-up' };
  await assert.rejects(hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessStale0001', prompt: 'after stop' }), notRunning);
  await assert.rejects(hub.handlers['agent.queue']({} as ClientSession, { sessionId: 'sessStale0001', prompt: 'after stop' }), notRunning);
  assert.deepEqual(actions(), [], 'no steer/queue CLI call may follow a failed post-Stop lookup');
  assert.ok(cliCalls(logPath).filter((a) => a[1] === 'list').length >= 3, 'each action attempted a fresh lookup');
  assert.deepEqual(hub.agent.state().runningSessionIds, ['sessStale0001'], 'agent.state keeps the last known set on lookup failure');

  // A successful read taken after the Stop authorizes again.
  writeFileSync(modePath, 'ok');
  await hub.handlers['agent.steer']({} as ClientSession, { sessionId: 'sessStale0001', prompt: 'confirmed running' });
  assert.deepEqual(actions().map((a) => a[1]), ['steer']);
});

test('(t) a Mac-only prompt alone changes agent.state: snapshot carries it, poll broadcasts appear and clear once', { timeout: 5000 }, async (t) => {
  const { hub, db } = createFixtureHub(t, { rows: [{ id: 'sessSusp0001', status: 'running' }] });
  db!.exec('ALTER TABLE sessions ADD COLUMN suspension TEXT');
  const prompt = JSON.stringify({ id: 'susp-1', kind: 'approval', toolCallId: 't1', request: { scope: { type: 'computer', app: { name: 'Calculator' } } } });
  db!.prepare("UPDATE sessions SET status = 'suspended', suspension = ? WHERE id = ?").run(prompt, 'sessSusp0001');

  const c = connectClient(hub);
  const states = () => c.ws.sent.filter((m): m is Extract<ServerMessage, { t: 'agent.state' }> => m.t === 'agent.state');
  assert.deepEqual(states().at(-1)?.pendingApprovals, [{ id: 'susp-1', sessionId: 'sessSusp0001', kind: 'approval', app: 'Calculator' }]);
  assert.deepEqual(states().at(-1)?.runningSessionIds, ['sessSusp0001'], 'a suspended session stays running');

  const before = states().length;
  await hub.refreshAgentState();
  assert.equal(states().length, before, 'unchanged prompt is not re-broadcast');

  const answered = JSON.stringify({ ...JSON.parse(prompt), response: { verdict: 'allow' }, resolvedAt: '2026-11-27T07:00:00Z' });
  db!.prepare("UPDATE sessions SET status = 'running', suspension = ? WHERE id = ?").run(answered, 'sessSusp0001');
  await hub.refreshAgentState();
  assert.equal(states().length, before + 1, 'answering only the prompt broadcasts once');
  assert.deepEqual(states().at(-1)?.pendingApprovals, []);
  assert.deepEqual(states().at(-1)?.runningSessionIds, ['sessSusp0001']);
});
