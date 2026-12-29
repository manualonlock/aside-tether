import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '@aside-tether/protocol';
import { LATEST, compose, createSender, filesOnlyPrompt, groupRuns, openChat, patchFile, pinFor, planSend, resolveChat, settleSend, type AttachedFile, type ChatSel, type Composer, type SendMode, type Sendable } from './chat.ts';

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
    /** The idempotency key each request was sent with. */
    keys: [] as (string | undefined)[],
    reply: (async () => ({ runId: 'own' })) as (plan: Sendable) => Promise<{ runId?: string }>,
    sender,
    get runs() {
      return groupRuns(p.events);
    },
    get view() {
      return resolveChat(p.c.sel, p.runs);
    },
    /** Every compose gesture goes through `compose` with the runs on screen, as in ChatSheet. */
    type(draft: string, refs: string[] = []) {
      p.c = compose(p.c, p.runs, { draft, refs });
    },
    addRef(id: string) {
      p.c = compose(p.c, p.runs, { refs: [...p.c.refs, id] });
    },
    openPicker() {
      p.c = compose(p.c, p.runs);
    },
    /** Opening a session from the list, or "New session" (ChatSheet `setSel`). */
    open(to: ChatSel) {
      p.c = openChat(p.c, to, p.runs);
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
      const res = await sender.submit(sent, p.runs, p.online, mode ?? (p.view.running ? 'steer' : 'run'), (plan, runKey) => {
        p.requests.push(plan);
        p.keys.push(runKey);
        return p.reply(plan);
      });
      p.c = settleSend(p.c, sent, res, p.runs);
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

test('M2 B-004 (review a1): a draft typed for A inside the follow-latest settle window is not captured by another phone\'s run', async () => {
  const p = phone();
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  p.type('follow up for A'); // A is on screen; the settle timer has not fired, nothing called pin()
  p.events.push(ev('b', 'started', 'SB')); // another phone starts B before the timer expires

  assert.equal(p.view.sessionId, 'S');
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['a']);
  await p.submit();
  assert.deepEqual(p.requests, [{ kind: 'resume', sessionId: 'S', prompt: 'follow up for A', tabRefs: undefined }]);
  assert.equal(p.pin(), null); // the late timer has nothing left to adopt
  assert.equal(p.view.sessionId, 'S');
});

test('M2 B-004 (review a1): a draft typed for an id-less run inside the settle window waits for that run, it never steers a foreign one', async () => {
  const p = phone();
  p.events.push(ev('a', 'started'));
  p.type('for A');
  p.events.push(ev('b', 'started', 'SB'));

  assert.deepEqual(await p.submit(), { status: 'blocked', reason: 'starting' });
  assert.equal(p.requests.length, 0);
  p.events.push(ev('a', 'session', 'SA'));
  await p.submit();
  assert.deepEqual(p.requests, [{ kind: 'steer', sessionId: 'SA', prompt: 'for A', tabRefs: undefined }]);
});

test('M2 B-004 (review a1): text or a tab reference entered before the first run event stays a new session', async () => {
  const gestures: Record<string, (p: ReturnType<typeof phone>) => void> = {
    text: (p) => p.type('my own new task'),
    ref: (p) => p.addRef('tab-1'),
    picker: (p) => p.openPicker(),
  };
  for (const [name, gesture] of Object.entries(gestures)) {
    const p = phone();
    gesture(p); // nothing calls pin() between the input and the foreign event
    p.events.push(ev('b', 'started', 'SB'));
    assert.equal(p.view.isNew, true, name);
    assert.equal(p.view.running, false, name);
    p.addRef('tab-2');
    p.type('my own new task', p.c.refs);
    assert.equal(p.pin(), null, name);
    await p.submit();
    assert.deepEqual(p.requests, [{ kind: 'new', prompt: 'my own new task', tabRefs: p.requests[0]?.tabRefs }], name);
    assert.deepEqual(p.requests[0]?.tabRefs, name === 'ref' ? ['tab-1', 'tab-2'] : ['tab-2'], name);
  }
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
  const p = phone({ kind: 'session', id: 'S' }); // not a new session: its run would be pending (Starting…) for the second half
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

test('M6 B-003 (review a1): a run awaiting its session id that fell out of the event buffer keeps the composer in Starting…', async () => {
  const p = phone({ kind: 'new' });
  p.type('first');
  p.reply = async () => {
    p.events.push(ev('own', 'started'));
    return { runId: 'own' };
  };
  await p.submit();
  assert.deepEqual(p.c.sel, { kind: 'run', runId: 'own' });

  // app.tsx keeps the last 1,000 events: 1,000 later events of other runs evict `own`.
  for (let i = 0; i < 500; i++) p.events.push(ev(`x${i}`, 'started', `SX${i}`), ev(`x${i}`, 'done', `SX${i}`));
  p.events = p.events.slice(-1000);
  assert.equal(p.runs.some((r) => r.runId === 'own'), false);
  assert.equal(p.pin(), null);
  assert.equal(p.view.starting, true);
  assert.equal(p.view.isNew, false);
  assert.deepEqual(p.view.shown, []);

  p.type('second', ['tab-1']);
  for (const mode of ['steer', 'queue', undefined] as const) {
    assert.deepEqual(await p.submit(mode), { status: 'blocked', reason: 'starting' });
  }
  assert.equal(p.requests.length, 1); // Enter did not launch a second run
  assert.equal(p.c.draft, 'second');
  assert.deepEqual(p.c.refs, ['tab-1']);

  p.events.push(ev('own', 'session', 'SO')); // the id arrives: the composer recovers
  assert.equal(p.view.starting, false);
  assert.equal(p.view.sessionId, 'SO');
  assert.deepEqual(p.pin(), { to: { kind: 'session', id: 'SO' }, settle: false });
  await p.submit();
  assert.deepEqual(p.requests[1], { kind: 'steer', sessionId: 'SO', prompt: 'second', tabRefs: ['tab-1'] });
  assert.equal(p.c.draft, '');
});

test('M6 B-003 (review a1): a bound run that ended without a session id is still a new-session composer after it leaves the buffer', async () => {
  const p = phone({ kind: 'run', runId: 'own' });
  p.events.push(ev('own', 'started'), ev('own', 'error'), ev('own', 'done'));
  assert.equal(p.view.isNew, true);
  assert.deepEqual(p.pin(), { to: { kind: 'run', runId: 'own', ended: true }, settle: false });
  assert.equal(p.pin(), null);
  assert.deepEqual(p.view.shown.map((r) => r.runId), ['own']); // the failed run stays on screen

  p.events = [];
  assert.equal(p.view.starting, false);
  assert.equal(p.view.isNew, true);
  p.type('try again');
  await p.submit();
  assert.deepEqual(p.requests.map((r) => r.kind), ['new']);
});

const A: ChatSel = { kind: 'session', id: 'A' };
const B: ChatSel = { kind: 'session', id: 'B' };

test('P11 M1 B-054: a draft and its @tab refs stay with the session they were typed for', async () => {
  const p = phone(A);
  p.events = [ev('a', 'started', 'A')]; // A is running
  p.type('Only for A', ['tab-mail']);

  p.open(B);
  assert.equal(p.c.draft, '', 'B opens with an empty composer');
  assert.deepEqual(p.c.refs, []);
  assert.equal(p.view.sessionId, 'B');

  // Enter in B with the empty composer sends nothing.
  assert.deepEqual(await p.submit(), { status: 'none' });
  assert.equal(p.requests.length, 0);

  p.open(A);
  assert.equal(p.c.draft, 'Only for A', 'back in A its draft is restored');
  assert.deepEqual(p.c.refs, ['tab-mail']);
  await p.submit();
  assert.deepEqual(p.requests, [{ kind: 'steer', sessionId: 'A', prompt: 'Only for A', tabRefs: ['tab-mail'] }]);
});

test('P11 M1 B-054: each session and the New-session composer keep their own draft', async () => {
  const p = phone(A);
  p.type('for A', ['tab-1']);
  p.open(B);
  p.type('for B');
  p.open({ kind: 'new' });
  assert.equal(p.c.draft, '');
  p.type('a new task', ['tab-2']);
  p.open(A);
  assert.deepEqual([p.c.draft, p.c.refs], ['for A', ['tab-1']]);
  p.open(B);
  assert.deepEqual([p.c.draft, p.c.refs], ['for B', []]);
  await p.submit();
  assert.deepEqual(p.requests, [{ kind: 'resume', sessionId: 'B', prompt: 'for B', tabRefs: undefined }]);
  p.open({ kind: 'new' });
  assert.deepEqual([p.c.draft, p.c.refs], ['a new task', ['tab-2']]);
  p.open(B);
  assert.equal(p.c.draft, '', 'the draft B already sent does not come back');
});

test('P11 M1 B-054: opening the session that is already open keeps its draft; a send error stays with its chat', async () => {
  const p = phone(A);
  p.type('still typing');
  p.reply = async () => {
    throw new Error('connection lost');
  };
  await p.submit();
  assert.equal(p.c.error, 'connection lost');
  p.open({ kind: 'session', id: 'A' });
  assert.equal(p.c.draft, 'still typing');
  p.open(B);
  assert.equal(p.c.error, undefined);
  assert.equal(p.c.draft, '');
});

test('P11 M1 B-054: a draft typed while the run had no session id yet is found under its session', () => {
  const p = phone({ kind: 'run', runId: 'own' });
  p.events = [ev('own', 'started')];
  p.type('next step for my run');
  p.open(B);
  assert.equal(p.c.draft, '');
  p.events = [...p.events, ev('own', 'log', 'SO')]; // the id arrived while B was open
  p.open({ kind: 'session', id: 'SO' });
  assert.equal(p.c.draft, 'next step for my run');
});

test('P11 M1 B-054: a draft sent from A and left before the reply is not restored (and re-sent) when A is reopened', async () => {
  const p = phone(A);
  p.type('send once', ['tab-1']);
  let reply!: (r: { runId?: string }) => void;
  p.reply = () => new Promise((resolve) => (reply = resolve));
  const sending = p.submit();
  p.open(B); // the user leaves A while its request is in flight
  p.type('for B');
  reply({ runId: 'r1' });
  await sending;
  assert.equal(p.c.draft, 'for B', "B's draft is not cleared by A's send");
  p.open(A);
  assert.equal(p.c.draft, '');
  assert.deepEqual(p.c.refs, []);
});

/** A send from `p` whose bridge reply is held until `ack()`. */
function heldSend(p: ReturnType<typeof phone>) {
  let reply!: (r: { runId?: string }) => void;
  p.reply = () => new Promise((resolve) => (reply = resolve));
  const sending = p.submit();
  return async () => {
    reply({ runId: 'r1' });
    await sending;
  };
}

test('P11 M1 B-054 review a1: a sent draft does not reappear after A → B → A before the send is acknowledged', async () => {
  const p = phone({ kind: 'session', id: 'A' });
  p.type('send once', ['tab-1']);
  const ack = heldSend(p);
  // The Sessions list makes a new selection object on every open (ChatSheet `setSel({ kind: 'session', id })`).
  p.open({ kind: 'session', id: 'B' });
  p.type('for B', ['tab-2']);
  p.open({ kind: 'session', id: 'A' });
  assert.deepEqual([p.c.draft, p.c.refs], ['send once', ['tab-1']], 'still unacknowledged: the draft is shown');
  await ack();
  assert.deepEqual([p.c.draft, p.c.refs], ['', []], 'acknowledged: the sent draft and refs are gone');
  assert.deepEqual(await p.submit(), { status: 'none' }, 'Enter cannot send the same prompt again');
  assert.equal(p.requests.length, 1);
  p.open({ kind: 'session', id: 'B' });
  assert.deepEqual([p.c.draft, p.c.refs], ['for B', ['tab-2']], "B's own draft is untouched");
  p.open({ kind: 'session', id: 'A' });
  assert.deepEqual([p.c.draft, p.c.refs], ['', []]);
});

test('P11 M1 B-054 review a1: reopening the same session during its send still clears the sent draft', async () => {
  const p = phone({ kind: 'session', id: 'A' });
  p.type('send once', ['tab-1']);
  const ack = heldSend(p);
  p.open({ kind: 'session', id: 'A' }); // tapped again in the Sessions list
  await ack();
  assert.deepEqual([p.c.draft, p.c.refs], ['', []]);
  assert.deepEqual(await p.submit(), { status: 'none' });
  assert.equal(p.requests.length, 1);
});

test('P11 M1 B-054 review a1: what was typed in A after coming back survives the acknowledgement', async () => {
  const p = phone({ kind: 'session', id: 'A' });
  p.type('send once', ['tab-1']);
  const ack = heldSend(p);
  p.open({ kind: 'session', id: 'B' });
  p.open({ kind: 'session', id: 'A' });
  p.type('send once, and then this', ['tab-1', 'tab-3']);
  await ack();
  assert.deepEqual([p.c.draft, p.c.refs], ['send once, and then this', ['tab-1', 'tab-3']]);
});

test('P11 M1 B-054 review a1: the same text typed for B is not cleared by the acknowledgement of A', async () => {
  const p = phone({ kind: 'session', id: 'A' });
  p.type('ok');
  const ack = heldSend(p);
  p.open({ kind: 'session', id: 'B' });
  p.type('ok');
  await ack();
  assert.equal(p.c.draft, 'ok', 'B is on screen with its own draft');
  p.open({ kind: 'session', id: 'A' });
  assert.equal(p.c.draft, '');
  p.open({ kind: 'session', id: 'B' });
  assert.equal(p.c.draft, 'ok');
});

test('files: a message waits for its uploads, sends their ids, and may be files only', () => {
  const file = (key: string, status: AttachedFile['status'], uploadId?: string): AttachedFile => ({ key, name: `${key}.pdf`, size: 1, mime: 'application/pdf', status, uploadId });
  const ctx = { online: true, busy: false };
  const base: Composer = { sel: { kind: 'new' }, draft: 'Summarize', refs: [] };
  assert.deepEqual(planSend({ ...base, files: [file('a', 'uploading')] }, [], ctx, 'run'), { kind: 'blocked', reason: 'files' });
  assert.deepEqual(planSend({ ...base, files: [file('a', 'failed')] }, [], ctx, 'run'), { kind: 'blocked', reason: 'files' });
  assert.deepEqual(planSend({ ...base, files: [file('a', 'ready', 'u1')] }, [], ctx, 'run'), { kind: 'new', prompt: 'Summarize', tabRefs: undefined, uploads: ['u1'] });
  assert.deepEqual(planSend({ ...base, draft: ' ', files: [file('a', 'ready', 'u1'), file('b', 'ready', 'u2')] }, [], ctx, 'run'), {
    kind: 'new',
    prompt: filesOnlyPrompt(2),
    tabRefs: undefined,
    uploads: ['u1', 'u2'],
  });
  assert.deepEqual(planSend(base, [], ctx, 'run'), { kind: 'new', prompt: 'Summarize', tabRefs: undefined }, 'no uploads key without files');
});

test('files: progress reaches a file put aside with its chat; a sent message clears its files only', () => {
  const runs: never[] = [];
  const f: AttachedFile = { key: 'k', name: 'a.png', size: 1, mime: 'image/png', status: 'uploading', progress: 0 };
  let c: Composer = { sel: A, draft: 'look', refs: [], files: [f] };
  c = openChat(c, B, runs);
  assert.equal(c.files, undefined, 'B has its own empty composer');
  c = patchFile(c, 'k', { status: 'ready', uploadId: 'u1' });
  c = openChat(c, A, runs);
  assert.deepEqual(c.files, [{ ...f, status: 'ready', uploadId: 'u1' }], 'the upload finished while A was put aside');
  const sent = c;
  const added = compose(c, runs, { files: [...c.files!, { ...f, key: 'k2' }] });
  const after = settleSend(added, sent, { status: 'sent', kind: 'resume', runId: 'r' }, runs);
  assert.deepEqual(after.files?.map((x) => x.key), ['k2'], 'the sent file goes, a file added while sending stays');
  const clean = settleSend(c, sent, { status: 'sent', kind: 'resume', runId: 'r' }, runs);
  assert.equal(clean.files, undefined);
  assert.equal(clean.draft, '');
});

test('files: a send acked after another file was added removes only the sent card, on screen and put aside (B-010)', () => {
  const runs: never[] = [];
  const ctx = { online: true, busy: false };
  const a: AttachedFile = { key: 'ka', name: 'a.pdf', size: 1, mime: 'application/pdf', status: 'ready', uploadId: 'u-a' };
  const b: AttachedFile = { key: 'kb', name: 'b.pdf', size: 1, mime: 'application/pdf', status: 'ready', uploadId: 'u-b' };
  const sent: Composer = { sel: A, draft: 'first', refs: [], files: [a] };
  const typed = compose(sent, runs, { draft: 'second', files: [a, b] });
  const after = settleSend(typed, sent, { status: 'sent', kind: 'resume', runId: 'r' }, runs);
  assert.deepEqual(after.files?.map((x) => x.key), ['kb'], 'only B stays');
  assert.deepEqual(planSend(after, runs, ctx, 'run'), { kind: 'resume', sessionId: 'A', prompt: 'second', tabRefs: undefined, uploads: ['u-b'] });

  // The chat was left before the ack: its stashed draft loses the sent card, B's draft is untouched.
  const left = openChat(typed, B, runs);
  const withB = compose(left, runs, { draft: 'other', files: [{ ...b, key: 'kother', uploadId: 'u-other' }] });
  const settled = settleSend(withB, sent, { status: 'sent', kind: 'resume', runId: 'r' }, runs);
  assert.deepEqual(settled.files?.map((x) => x.key), ['kother'], "the open chat's files are its own");
  const back = openChat(settled, A, runs);
  assert.deepEqual(back.files?.map((x) => x.key), ['kb']);
  assert.equal(back.draft, 'second');
});

test('files: a rejected send keeps its Ready cards and the retry sends the same ids; a gone upload fails only its card (B-009)', () => {
  const runs: never[] = [];
  const ctx = { online: true, busy: false };
  const a: AttachedFile = { key: 'ka', name: 'a.pdf', size: 1, mime: 'application/pdf', status: 'ready', uploadId: 'u-a' };
  const b: AttachedFile = { key: 'kb', name: 'b.pdf', size: 1, mime: 'application/pdf', status: 'ready', uploadId: 'u-b' };
  const sent: Composer = { sel: A, draft: 'look', refs: [], files: [a, b] };
  const plan = planSend(sent, runs, ctx, 'run');
  const rejected = settleSend(sent, sent, { status: 'failed', error: new Error('session is not running') }, runs);
  assert.deepEqual(rejected.files, [a, b], 'cards stay Ready');
  assert.equal(rejected.error, 'session is not running');
  assert.deepEqual(planSend(rejected, runs, ctx, 'run'), plan, 'the retry plans the same ids');

  const gone = Object.assign(new Error('an attached file is gone'), { uploadIds: ['u-b'] });
  const after = settleSend(sent, sent, { status: 'failed', error: gone }, runs);
  assert.deepEqual(after.files?.[0], a, 'A stays Ready');
  assert.equal(after.files?.[1]?.status, 'failed');
  assert.equal(after.files?.[1]?.uploadId, undefined, 'its spent id is not sent again');
  assert.deepEqual(planSend(after, runs, ctx, 'run'), { kind: 'blocked', reason: 'files' });
});

test('a run-scoped warning event is kept on the run without changing its outcome (B-012)', () => {
  const warn: AgentEvent = { ...ev('rw', 'log'), kind: 'warning', text: 'files not attached' };
  const [r] = groupRuns([ev('rw', 'started'), { ...ev('rw', 'answer'), text: 'Done.' }, { ...ev('rw', 'done'), exitCode: 0 }, warn]);
  assert.deepEqual(r!.warnings, ['files not attached']);
  assert.equal(r!.failed, false);
  assert.equal(r!.answer, 'Done.');
});

test('B-034 a send whose reply was lost is retried with the same key, so the bridge cannot start it twice', async () => {
  const p = phone({ kind: 'new' });
  p.type('my task');
  p.reply = async () => {
    throw new Error('connection lost');
  };
  assert.equal((await p.submit()).status, 'failed');
  assert.equal(p.c.draft, 'my task', 'the draft stays for the retry');
  p.reply = async () => ({ runId: 'r1' });
  assert.equal((await p.submit()).status, 'sent');
  assert.equal(p.keys.length, 2);
  assert.ok(p.keys[0], 'agent.run carries a key');
  assert.equal(p.keys[1], p.keys[0], 'the retry carries the same key');

  p.open({ kind: 'new' });
  p.type('another task');
  assert.equal((await p.submit('run')).status, 'sent');
  assert.ok(p.keys[2] && p.keys[2] !== p.keys[0], 'a new message gets a new key');
});

test('B-034 a draft edited after a lost reply is a new message with a new key', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.type('follow up');
  p.reply = async () => {
    throw new Error('connection lost');
  };
  await p.submit('run');
  p.type('follow up, edited');
  p.reply = async () => ({ runId: 'r1' });
  await p.submit('run');
  assert.equal(p.requests[0]?.kind, 'resume');
  assert.ok(p.keys[0] && p.keys[1] && p.keys[1] !== p.keys[0]);
});

test('B-034 a resume whose reply was lost is replayed as the same agent.run even when the session now shows running (no steer, no second prompt)', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S')); // S is idle
  p.type('follow up');
  p.reply = async () => {
    throw new Error('connection lost'); // the bridge took it, the reply was lost with the socket
  };
  assert.equal((await p.submit()).status, 'failed');
  p.events.push(ev('r1', 'started', 'S')); // the reconnect snapshot replays the run it started
  assert.equal(p.view.running, true);
  p.reply = async () => ({ runId: 'r1' });
  assert.equal((await p.submit()).status, 'sent'); // Send passes 'steer' for a running chat
  assert.deepEqual(
    p.requests.map((r) => r.kind),
    ['resume', 'resume'],
    'the retry is the original agent.run, not agent.steer',
  );
  assert.equal(p.requests[1]?.kind === 'resume' && p.requests[1].sessionId, 'S');
  assert.ok(p.keys[0]);
  assert.equal(p.keys[1], p.keys[0], 'with the original key, so the bridge answers with the first run');

  p.type('now steer it');
  await p.submit();
  assert.equal(p.requests[2]?.kind, 'steer', 'a new message to the running session steers as before');
  assert.ok(p.keys[2] && p.keys[2] !== p.keys[0], 'with its own key (B-048), not the run\'s');
});

test('B-034 files changed while the lost send was in flight make the retry a new operation with a new key', async () => {
  const p = phone({ kind: 'new' });
  const file = (key: string): AttachedFile => ({ key, name: `${key}.txt`, size: 1, mime: 'text/plain', status: 'ready', uploadId: `u-${key}` });
  p.c = compose(p.c, p.runs, { draft: 'task', files: [file('a')] });
  p.reply = async () => {
    p.c = compose(p.c, p.runs, { files: [file('a'), file('b')] }); // the user adds a file mid-send
    throw new Error('connection lost');
  };
  assert.equal((await p.submit()).status, 'failed');
  p.reply = async () => ({ runId: 'r1' });
  await p.submit();
  assert.ok(p.keys[0] && p.keys[1] && p.keys[1] !== p.keys[0], 'edited input is not the first send replayed');
});

/** The bridge refused the request (`RequestFailed` carries its code): nothing was started. */
const refused = (message: string) => Object.assign(new Error(message), { code: 'agent_failed' });
const lost = () => new Error('agent.run timed out');

test('B-046 a new-session send whose reply was lost keeps its key after leaving and reopening New session: one run', async () => {
  const p = phone({ kind: 'new' });
  p.type('my task');
  p.reply = async () => {
    throw lost();
  };
  assert.equal((await p.submit()).status, 'failed');
  assert.equal(p.c.error, 'agent.run timed out');
  p.open({ kind: 'session', id: 'OTHER' }); // checks whether the run started
  p.open({ kind: 'new' });
  assert.equal(p.c.draft, 'my task', 'the draft is back');
  p.reply = async () => ({ runId: 'r1' });
  assert.equal((await p.submit()).status, 'sent');
  assert.deepEqual(p.requests.map((r) => r.kind), ['new', 'new']);
  assert.ok(p.keys[0]);
  assert.equal(p.keys[1], p.keys[0], 'the resend carries the first key: the bridge answers with the first run');
});

test('B-046 leaving and reopening the chat while the send is pending: the failure is shown and the key kept', async () => {
  const p = phone({ kind: 'new' });
  p.type('my task');
  p.reply = async () => {
    p.open({ kind: 'session', id: 'OTHER' });
    p.open({ kind: 'new' }); // back before the reply: a new selection object for the same chat
    throw lost();
  };
  assert.equal((await p.submit()).status, 'failed');
  assert.equal(p.c.error, 'agent.run timed out', 'the failure is shown');
  assert.equal(p.c.draft, 'my task');
  p.reply = async () => ({ runId: 'r1' });
  await p.submit();
  assert.equal(p.keys[1], p.keys[0], 'same key');
});

test('B-046 a send that fails while its chat is left keeps the key with the put-aside draft', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  p.type('follow up');
  p.reply = async () => {
    p.open({ kind: 'session', id: 'OTHER' });
    throw lost();
  };
  assert.equal((await p.submit()).status, 'failed');
  assert.equal(p.c.error, undefined, 'the open chat shows no error of another chat');
  p.open({ kind: 'session', id: 'S' });
  assert.equal(p.c.draft, 'follow up');
  p.reply = async () => ({ runId: 'r1' });
  await p.submit();
  assert.deepEqual(p.requests.map((r) => r.kind), ['resume', 'resume']);
  assert.equal(p.keys[1], p.keys[0], 'same key');
});

test('B-046 another chat\'s send succeeding while the lost chat is reopened leaves its key: the resend is one run', async () => {
  const p = phone({ kind: 'new' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S')); // S is idle
  p.type('my task');
  p.reply = async () => {
    throw lost();
  };
  assert.equal((await p.submit()).status, 'failed');
  p.open({ kind: 'session', id: 'S' });
  p.type('to S');
  p.reply = async () => {
    p.open({ kind: 'new' }); // back to New session while S's send is in flight
    return { runId: 'r2' };
  };
  assert.equal((await p.submit()).status, 'sent');
  assert.equal(p.c.sel.kind, 'new');
  assert.equal(p.c.draft, 'my task');
  assert.equal(p.c.retry?.key, p.keys[0], 'the open chat keeps its retry');
  p.reply = async () => ({ runId: 'r1' });
  assert.equal((await p.submit()).status, 'sent');
  assert.deepEqual(p.requests.map((r) => r.kind), ['new', 'resume', 'new']);
  assert.ok(p.keys[0]);
  assert.equal(p.keys[2], p.keys[0], 'the resend carries the first key: the bridge answers with the first run');
});

test('B-046 another chat\'s send succeeding leaves the retry of a chat put aside', async () => {
  const p = phone({ kind: 'new' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  p.type('my task');
  p.reply = async () => {
    throw lost();
  };
  await p.submit();
  p.open({ kind: 'session', id: 'S' });
  p.type('to S');
  p.reply = async () => ({ runId: 'r2' });
  assert.equal((await p.submit()).status, 'sent');
  p.open({ kind: 'new' });
  p.reply = async () => ({ runId: 'r1' });
  await p.submit();
  assert.equal(p.keys[2], p.keys[0], 'same key');
});

for (const mode of ['queue', 'steer'] as const) {
  test(`B-047 after the bridge refused agent.run ("session is already running"), ${mode} on the unchanged draft sends agent.${mode} once`, async () => {
    const p = phone({ kind: 'session', id: 'S' });
    p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S')); // S looks idle here
    p.type('follow up');
    p.reply = async () => {
      throw refused('session is already running'); // another phone started a run first
    };
    assert.equal((await p.submit()).status, 'failed');
    assert.equal(p.c.error, 'session is already running');
    p.events.push(ev('b', 'started', 'S')); // now shown running: Steer / Queue offered
    p.reply = async () => ({});
    assert.equal((await p.submit(mode)).status, 'sent');
    assert.deepEqual(p.requests.map((r) => r.kind), ['resume', mode], `the user's ${mode} is sent, not agent.run again`);
    assert.notEqual(p.keys[1], p.keys[0], 'a new operation, not the refused run');
  });
}

test('B-047 a refused replay disarms the retry: the next tap sends what the button says', async () => {
  const p = phone({ kind: 'session', id: 'S' });
  p.events.push(ev('a', 'started', 'S'), ev('a', 'done', 'S'));
  p.type('follow up');
  p.reply = async () => {
    throw lost();
  };
  await p.submit();
  p.reply = async () => {
    throw refused('session is already running');
  };
  await p.submit(); // the replayed agent.run is refused: the bridge never had the first one
  p.events.push(ev('b', 'started', 'S'));
  p.reply = async () => ({});
  assert.equal((await p.submit('queue')).status, 'sent');
  assert.deepEqual(p.requests.map((r) => r.kind), ['resume', 'resume', 'queue']);
});

for (const mode of ['queue', 'steer'] as const) {
  test(`B-048 an agent.${mode} whose reply was lost is resent with the same key`, async () => {
    const p = phone({ kind: 'session', id: 'S' });
    p.events.push(ev('a', 'started', 'S')); // running
    p.type('also do this');
    p.reply = async () => {
      throw new Error(`agent.${mode} timed out`);
    };
    assert.equal((await p.submit(mode)).status, 'failed');
    assert.equal(p.c.draft, 'also do this');
    p.reply = async () => ({});
    assert.equal((await p.submit(mode)).status, 'sent');
    assert.deepEqual(p.requests.map((r) => r.kind), [mode, mode]);
    assert.ok(p.keys[0], `agent.${mode} carries a key`);
    assert.equal(p.keys[1], p.keys[0], 'the resend carries the same key: the bridge answers with the first result');
  });
}

test('a chat moved to another model sends its next message as a new session from it, also on a replay', async () => {
  const c: Composer = { sel: { kind: 'session', id: 'S' }, draft: 'go on', refs: [] };
  const idle = [{ runId: 'a', sessionId: 'S', done: true }];
  const ctx = { online: true, busy: false, move: true };
  assert.deepEqual(planSend(c, idle, ctx, 'run'), { kind: 'new', prompt: 'go on', tabRefs: undefined, from: 'S' });
  assert.equal(planSend(c, [{ runId: 'a', sessionId: 'S', done: false }], ctx, 'steer').kind, 'steer', 'a running session is steered as it is');
  const sender = createSender();
  const lostReply = await sender.submit(c, idle, true, 'run', async () => { throw new Error('agent.run timed out'); }, undefined, true);
  assert.ok(lostReply.status === 'failed' && lostReply.retry);
  let plan: unknown;
  const again = await sender.submit({ ...c, retry: lostReply.retry }, idle, true, 'run', async (p) => ((plan = p), { runId: 'n' }), undefined, true);
  assert.deepEqual(plan, { kind: 'new', prompt: 'go on', tabRefs: undefined, from: 'S' });
  assert.deepEqual(settleSend(c, c, again, idle).sel, { kind: 'run', runId: 'n' }, 'the chat follows the new session');
});
