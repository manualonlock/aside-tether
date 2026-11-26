import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PROTOCOL_VERSION, type AgentEvent, type ServerMessage, type ServerMessageOf } from '@beside/protocol';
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
  const asideHome = mkdtempSync(join(tmpdir(), 'beside-runstate-'));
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
    ['session', 'queue', 'sessRun000003', '--', 'mid-run queue'],
  ]);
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
