import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@beside/protocol';
import { LATEST, createSender, groupRuns, pinFor, resolveChat, settleSend, type ChatSel, type Composer, type SendMode, type Sendable } from './chat.ts';

let clock = 0;
const ev = (runId: string, kind: AgentEvent['kind'], sessionId?: string): AgentEvent => ({
  runId,
  sessionId,
  seq: ++clock,
  ts: ++clock,
  kind,
  text: kind === 'started' ? `prompt ${runId}` : undefined,
  exitCode: kind === 'done' ? 0 : undefined,
});

/** One phone's chat, wired the way ChatSheet wires the pure module. */
function phone(sel: ChatSel = LATEST) {
  const sender = createSender();
  const p = {
    c: { sel, draft: '', refs: [] } as Composer,
    events: [] as AgentEvent[],
    online: true,
    requests: [] as Sendable[],
    reply: (async () => ({ runId: 'own' })) as (plan: Sendable) => Promise<{ runId?: string }>,
    sender,
    get runs() {
      return groupRuns(p.events);
    },
    get view() {
      return resolveChat(p.c.sel, p.runs);
    },
    type(draft: string, refs: string[] = []) {
      p.c = { ...p.c, draft, refs };
    },
    /** The pin effect, once it fires. */
    pin() {
      const pin = pinFor(p.c, p.runs);
      if (pin) p.c = { ...p.c, sel: pin.to };
      return pin;
    },
    /** Enter and the Send button pass `running ? 'steer' : 'run'`; Queue passes 'queue'. */
    async submit(mode?: SendMode) {
      const sent = p.c;
      const res = await sender.submit(sent, p.runs, p.online, mode ?? (p.view.running ? 'steer' : 'run'), (plan) => {
        p.requests.push(plan);
        return p.reply(plan);
      });
      p.c = settleSend(p.c, sent, res);
      return res;
    },
  };
  return p;
}

test('M2 B-004: a chat bound to a session ignores a run started by another phone; the draft goes to its own session', async () => {
  const p = phone();
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  p.pin(); // follow-latest adopts run a / session S
  p.type('follow up for S');
  p.events.push(ev('b', 'started', 'SB')); // another phone resumes its own session

  assert.equal(p.view.sessionId, 'S');
  assert.equal(p.view.running, false);
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['a']);
  await p.submit();
  assert.deepEqual(p.requests, [{ kind: 'resume', sessionId: 'S', prompt: 'follow up for S', tabRefs: undefined }]);
});

test('M2 B-004: follow-latest adopts at most one run, then stays on it', () => {
  const p = phone();
  assert.equal(pinFor(p.c, p.runs), null); // nothing to adopt yet
  p.events.push(ev('a', 'started'));
  assert.deepEqual(p.pin(), { to: { kind: 'run', runId: 'a' }, settle: true });
  p.events.push(ev('b', 'started', 'SB'));
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['a']);
  assert.equal(p.view.sessionId, null);

  p.events.push(ev('a', 'session', 'SA'));
  assert.deepEqual(p.pin(), { to: { kind: 'session', id: 'SA' }, settle: false });
  p.events.push(ev('c', 'started', 'SC'));
  assert.equal(p.pin(), null);
  assert.equal(p.view.sessionId, 'SA');
});

test('M2 B-004: a draft typed before any run exists is not handed to a run that starts elsewhere', async () => {
  const p = phone();
  p.type('my own new task');
  assert.deepEqual(p.pin(), { to: { kind: 'new' }, settle: false });
  p.events.push(ev('b', 'started', 'SB'));
  assert.equal(p.pin(), null);
  assert.equal(p.view.running, false);
  await p.submit();
  assert.deepEqual(p.requests.map((r) => r.kind), ['new']);
});

test('M2 B-004: a chat started here binds to the returned runId, then to that run\'s session', async () => {
  const p = phone({ kind: 'new' });
  p.type('do the thing');
  p.reply = async () => {
    p.events.push(ev('own', 'started')); // `started` is broadcast before the reply
    return { runId: 'own' };
  };
  await p.submit();
  assert.deepEqual(p.c.sel, { kind: 'run', runId: 'own' });

  p.events.push(ev('b', 'started', 'SB'), ev('c', 'started'));
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['own']);
  p.events.push(ev('own', 'session', 'SO'));
  assert.equal(p.view.sessionId, 'SO');
  assert.deepEqual(p.pin(), { to: { kind: 'session', id: 'SO' }, settle: false });
  assert.equal(p.view.sessionId, 'SO');
  assert.equal(p.view.running, true);
});

test('M3 B-004/B-005: a rejected agent.run leaves the selection where it was', async () => {
  const p = phone({ kind: 'new' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  const before = p.c.sel;
  p.type('new task');
  p.reply = async () => {
    throw new Error('bad_request: unknown model');
  };
  const res = await p.submit();
  assert.equal(res.status, 'failed');
  assert.equal(p.c.sel, before);
  assert.equal(p.view.isNew, true);
});

test('M3 B-004: a late agent.run reply does not pull the chat off the session opened meanwhile', async () => {
  const p = phone({ kind: 'new' });
  p.type('new task');
  let release!: () => void;
  p.reply = () => new Promise((resolve) => (release = () => resolve({ runId: 'own' })));
  const pending = p.submit();
  const mail: ChatSel = { kind: 'session', id: 'mail' };
  p.c = { ...p.c, sel: mail, draft: 'note for mail' }; // user opened another session and typed
  p.events.push(ev('own', 'started'));
  release();
  await pending;
  assert.equal(p.c.sel, mail);
  assert.equal(p.c.draft, 'note for mail');
  assert.equal(p.view.sessionId, 'mail');
});

test('M4 B-005: a failed send keeps the draft and @tab refs and reports the error', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.type('keep me', ['tab-1']);
  p.reply = async () => {
    throw new Error('connection lost');
  };
  const res = await p.submit();
  assert.equal(res.status, 'failed');
  assert.equal(res.status === 'failed' && res.error.message, 'connection lost');
  assert.equal(p.c.draft, 'keep me');
  assert.deepEqual(p.c.refs, ['tab-1']);
});

test('M4 B-005: Enter while offline sends nothing and keeps the draft', async () => {
  const p = phone({ kind: 'new' });
  p.type('typed offline', ['tab-1']);
  p.online = false;
  const res = await p.submit();
  assert.deepEqual(res, { status: 'blocked', reason: 'offline' });
  assert.equal(p.requests.length, 0);
  assert.equal(p.c.draft, 'typed offline');
  assert.deepEqual(p.c.refs, ['tab-1']);
  assert.deepEqual(p.c.sel, { kind: 'new' });
});

test('M4: a successful send clears the draft and refs', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.type('  hello  ', ['tab-1']);
  const res = await p.submit();
  assert.deepEqual(res, { status: 'sent', kind: 'resume', runId: 'own' });
  assert.deepEqual(p.requests, [{ kind: 'resume', sessionId: 'S', prompt: 'hello', tabRefs: ['tab-1'] }]);
  assert.equal(p.c.draft, '');
  assert.deepEqual(p.c.refs, []);
});

test('M5 B-017: two submits in the same tick make one request', async () => {
  const p = phone({ kind: 'new' });
  p.type('once');
  const first = p.submit();
  const second = p.submit();
  assert.equal(p.sender.busy, true);
  assert.deepEqual(await second, { status: 'blocked', reason: 'busy' });
  assert.equal((await first).status, 'sent');
  assert.equal(p.requests.length, 1);
  assert.equal(p.sender.busy, false);

  // The lock is released after a failure too.
  p.type('again');
  p.reply = async () => {
    throw new Error('nope');
  };
  await p.submit();
  assert.equal(p.sender.busy, false);
  assert.equal(p.requests.length, 2);
});

test('M6 B-003: before the session id arrives Steer/Queue/Enter are blocked and the draft is kept', async () => {
  const p = phone({ kind: 'run', runId: 'own' });
  p.events.push(ev('a', 'started', 'S1'), ev('a', 'done', 'S1'), ev('own', 'started'));
  p.type('do not lose me', ['tab-1']);
  assert.equal(p.view.starting, true);
  assert.equal(p.view.running, true);

  for (const mode of ['steer', 'queue', undefined] as const) {
    assert.deepEqual(await p.submit(mode), { status: 'blocked', reason: 'starting' });
  }
  assert.equal(p.requests.length, 0);
  assert.equal(p.c.draft, 'do not lose me');
  assert.deepEqual(p.c.refs, ['tab-1']);

  p.events.push(ev('own', 'session', 'S2'));
  assert.equal(p.view.starting, false);
  await p.submit('queue');
  assert.deepEqual(p.requests, [{ kind: 'queue', sessionId: 'S2', prompt: 'do not lose me', tabRefs: ['tab-1'] }]);
  assert.equal(p.c.draft, '');
});

test('M6 B-003: an id-less run shows only its own events, never other sessions\' turns', () => {
  const p = phone();
  p.events.push(ev('a', 'started', 'S1'), ev('a', 'answer', 'S1'), ev('a', 'done', 'S1'), ev('own', 'started'), ev('own', 'log'));
  // Not adopted yet (follow latest), adopted, and bound by runId: always just the id-less run.
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['own']);
  p.pin();
  assert.deepEqual(p.c.sel, { kind: 'run', runId: 'own' });
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['own']);
  assert.equal(p.view.sessionId, null);
});

test('M6 B-003: a starting run elsewhere does not turn the New-session composer into Steer', async () => {
  const p = phone({ kind: 'new' });
  p.events.push(ev('b', 'started'));
  assert.equal(p.view.running, false);
  assert.equal(p.view.isNew, true);
  assert.deepEqual(p.view.shown, []);
  p.type('fresh task');
  await p.submit();
  assert.deepEqual(p.requests.map((r) => r.kind), ['new']);
});
