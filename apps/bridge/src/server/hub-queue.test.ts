import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Config } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { Hub } from './hub.ts';

const sid = 'sessQueue0001';
const client = {} as ClientSession;

/** A hub over a fake `aside`: a run lasts until `end(code)`; every call is logged. `status` is the session's row in Aside's db. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'tether-hub-queue-'));
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', status TEXT, model TEXT, browser_binding TEXT, active_tab_target_id TEXT, trigger TEXT DEFAULT '{}',
    ephemeral INTEGER DEFAULT 0, incognito INTEGER DEFAULT 0, archived_at INTEGER, parent_id TEXT, suspension TEXT, created_at INTEGER DEFAULT 1764000000, updated_at INTEGER DEFAULT 1764000000)`);
  db.prepare('INSERT INTO sessions (id, status) VALUES (?, ?)').run(sid, 'idle');
  const bin = join(home, 'aside');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const home = ${JSON.stringify(home)}; const args = process.argv.slice(2);
fs.appendFileSync(path.join(home, 'cli.log'), JSON.stringify(args) + '\\n');
if (args[1] === 'steer' && fs.existsSync(path.join(home, 'refuse'))) { console.error('refused'); process.exit(1); }
if (args[1] === 'steer' || args[1] === 'stop' || args[1] === 'list') process.exit(0);
const n = fs.readFileSync(path.join(home, 'cli.log'), 'utf8').split('\\n').filter((l) => l.includes('"resume"') || l.startsWith('["exec"')).length;
setInterval(() => { try { process.exit(JSON.parse(fs.readFileSync(path.join(home, 'end-' + n), 'utf8'))); } catch {} }, 10);
`,
    { mode: 0o700 },
  );
  const hub = new Hub({ asideBin: bin, asideHome: home, asideProfile: null, token: 't', port: 1, stateDir: join(home, 'tether') } as Config, () => {});
  t.after(async () => {
    await hub.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  // Whole lines only: the fake CLI may be writing its line right now.
  const calls = () => (existsSync(join(home, 'cli.log')) ? readFileSync(join(home, 'cli.log'), 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l) as string[]) : []);
  let ended = 0;
  return {
    hub,
    home,
    calls,
    prompts: (cmd: string) => calls().filter((a) => a[1] === cmd).map((a) => a.at(-1)),
    end: (code = 0) => writeFileSync(join(home, `end-${++ended}`), String(code)),
    status: (s: string) => db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(s, sid),
    follow: async (prompt: string) => {
      await hub.handlers['agent.run'](client, { sessionId: sid, prompt });
      await until(() => calls().length > 0, 'the CLI to start');
    },
    queue: (prompt: string) => hub.handlers['agent.queue'](client, { sessionId: sid, prompt }),
  };
}

async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out: ${what}`);
}
const settle = () => new Promise((r) => setTimeout(r, 150));

test('queued messages go out one by one as follow-ups when the run ends, with no phone connected', async (t) => {
  const h = setup(t);
  await h.follow('first');
  await h.queue('second');
  await h.queue('third');
  await settle();
  assert.deepEqual(h.prompts('resume'), ['first'], 'nothing is sent while the run goes on');
  h.end();
  await until(() => h.prompts('resume').length === 2, 'the second message');
  await settle();
  assert.deepEqual(h.prompts('resume'), ['first', 'second'], 'the third waits for the second');
  h.end();
  await until(() => h.prompts('resume').length === 3, 'the third message');
  assert.deepEqual(h.hub.queue.list(), []);
});

test('Send now steers the running session with that message only, once', async (t) => {
  const h = setup(t);
  await h.follow('first');
  await h.queue('second');
  const { queuedId } = await h.queue('third');
  const [a, b] = await Promise.allSettled([h.hub.handlers['agent.queueSend'](client, { queuedId }), h.hub.handlers['agent.queueSend'](client, { queuedId })]);
  assert.deepEqual(a, { status: 'fulfilled', value: { runId: null } });
  assert.equal((b as PromiseRejectedResult).reason.code, 'not_found', 'a double tap sends one message');
  assert.deepEqual(h.prompts('steer'), ['third']);
  assert.deepEqual(h.hub.queue.list().map((m) => m.text), ['second']);
  h.end();
  await until(() => h.prompts('resume').length === 2, 'the rest of the queue');
  assert.deepEqual(h.prompts('resume'), ['first', 'second']);
});

test('a Send now that Aside refuses puts the message back in its place, held', async (t) => {
  const h = setup(t);
  await h.follow('first');
  const { queuedId } = await h.queue('second');
  await h.queue('third');
  writeFileSync(join(h.home, 'refuse'), '');
  await assert.rejects(h.hub.handlers['agent.queueSend'](client, { queuedId }), /refused/);
  assert.deepEqual(h.hub.queue.list().map((m) => [m.text, m.held]), [['second', 'unsent'], ['third', undefined]]);
  h.end();
  await settle();
  assert.deepEqual(h.prompts('resume'), ['first'], 'the order is kept: nothing overtakes the held message');
});

for (const [how, held] of [['stopped', 'stopped'], ['failed', 'failed']] as const) {
  test(`after a ${how} run the queue waits; Send now resumes the session and the rest follows`, async (t) => {
    const h = setup(t);
    await h.follow('first');
    const { queuedId } = await h.queue('second');
    await h.queue('third');
    if (how === 'stopped') await h.hub.handlers['agent.stop'](client, { sessionId: sid });
    h.end(how === 'stopped' ? 0 : 1);
    await until(() => !h.hub.agent.isRunning(sid), 'the run to end');
    await settle();
    assert.deepEqual(h.prompts('resume'), ['first'], 'nothing is sent by itself');
    assert.deepEqual(h.hub.queue.list().map((m) => m.held), [held, held]);
    const { runId } = await h.hub.handlers['agent.queueSend'](client, { queuedId });
    assert.ok(runId, 'an idle session is resumed');
    h.end();
    await until(() => h.prompts('resume').length === 3, 'the third message');
    assert.deepEqual(h.prompts('resume'), ['first', 'second', 'third']);
  });
}

test('a run outside this bridge: the message goes out once Aside shows the session idle, and waits when it was interrupted', async (t) => {
  const h = setup(t);
  h.status('running');
  await h.queue('after the sidebar run');
  await h.hub.refreshAgentState();
  await settle();
  assert.deepEqual(h.prompts('resume'), []);
  h.status('interrupted');
  await h.hub.refreshAgentState();
  await until(() => h.hub.queue.list()[0]?.held === 'stopped', 'held');
  h.status('running');
  h.hub.queue.release(sid);
  h.status('idle');
  await h.hub.refreshAgentState();
  await until(() => h.prompts('resume').length === 1, 'the message');
});

test('the bridge polls for the end of a run while something is queued, and stops after', async (t) => {
  const h = setup(t);
  h.status('running');
  assert.equal(h.hub.agentPollActive, false);
  const { queuedId } = await h.queue('later');
  assert.equal(h.hub.agentPollActive, true);
  await h.hub.handlers['agent.queueRemove'](client, { queuedId });
  await h.hub.handlers['agent.queueRemove'](client, { queuedId });
  assert.equal(h.hub.agentPollActive, false);
  assert.deepEqual(h.hub.queue.list(), []);
});

test('B-048 a resent agent.queue is queued once, and a session takes at most 20', async (t) => {
  const h = setup(t);
  h.status('running');
  const params = { sessionId: sid, prompt: 'x', idempotencyKey: 'k-queue-0123456789' };
  const first = await h.hub.handlers['agent.queue'](client, params);
  assert.deepEqual(await h.hub.handlers['agent.queue'](client, params), first);
  assert.equal(h.hub.queue.list().length, 1);
  for (let i = 1; i < 20; i++) await h.queue(`m${i}`);
  await assert.rejects(h.queue('one more'), { code: 'bad_request' });
});

test("a queued message's files are in the session folder before it waits, and its run names them", async (t) => {
  const h = setup(t);
  const dir = join(h.home, 'sessions', `2026-12-29_${sid}`);
  mkdirSync(dir, { recursive: true });
  h.status('running');
  const info = await h.hub.uploads.put('a.txt', 'text/plain', Readable.from([Buffer.from('a')]));
  await h.hub.handlers['agent.queue'](client, { sessionId: sid, prompt: 'Read it', uploads: [info.id] });
  assert.equal(readFileSync(join(dir, 'attachments', 'a.txt'), 'utf8'), 'a');
  assert.throws(() => h.hub.uploads.resolve([info.id]), { status: 410 }, 'the upload is spent');
  h.status('idle');
  await h.hub.refreshAgentState();
  await until(() => h.prompts('resume').length === 1, 'the message');
  assert.match(h.prompts('resume')[0]!, /attachments\/a\.txt \| text\/plain[\s\S]*Read it$/);
  const started = h.hub.agent.replay().find((e) => e.kind === 'started')!;
  assert.equal(started.text, 'Read it');
  assert.deepEqual(started.meta?.files, [{ name: 'a.txt', size: 1, mime: 'text/plain' }]);
});

test('continueFrom starts a new session on the chosen model with the earlier conversation in its prompt', async (t) => {
  const h = setup(t);
  const dir = join(h.home, 'sessions', `2026-12-29_${sid}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'messages.jsonl'),
    [
      { role: 'user', content: 'Find tea', timestamp: 1000 },
      { role: 'assistant', content: [{ type: 'text', text: 'Ahmad, 4.51' }], timestamp: 2000 },
    ].map((r) => JSON.stringify(r)).join('\n'),
  );
  await h.hub.handlers['agent.run'](client, { prompt: 'Buy it', continueFrom: sid, model: 'claude-code/claude-opus-5-5', effort: 'high' });
  await until(() => h.calls().some((a) => a[0] === 'exec'), 'the new session');
  const args = h.calls().find((a) => a[0] === 'exec')!;
  assert.deepEqual(args.slice(0, 5), ['exec', '--model', 'claude-code/claude-opus-5-5', '--effort', 'high']);
  assert.match(args.at(-1)!, /^\[Context from Aside Tether\]\n[^>]*\n> User: Find tea\n> Agent: Ahmad, 4\.51\n\[\/Context\]\n\nBuy it$/);
  await assert.rejects(h.hub.handlers['agent.run'](client, { prompt: 'x', continueFrom: 'sessUnknown01' }), { code: 'not_found' }, 'never silently without the conversation');
});
