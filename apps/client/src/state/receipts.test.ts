import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addReceipt, liveReceipts, liveRunOf, receiptsFor, type Receipt } from './receipts.ts';

const run = (runId: string, sessionId: string | undefined, done = false) => ({ runId, sessionId, done });

test('G-005: a sent steer leaves a receipt; other sends leave none', () => {
  const steer = addReceipt([], { kind: 'steer', sessionId: 's', prompt: 'go left', tabRefs: undefined }, 'r1', 10);
  assert.equal(steer.length, 1);
  assert.deepEqual({ ...steer[0], id: 0 }, { id: 0, sessionId: 's', runId: 'r1', text: 'go left', at: 10 });
  const second = addReceipt(steer, { kind: 'steer', sessionId: 's', prompt: 'then right', tabRefs: ['t1'] }, null, 11);
  assert.equal(second[1]!.runId, null, 'untracked run: shown under the session');
  assert.notEqual(second[0]!.id, second[1]!.id);
  assert.equal(addReceipt(second, { kind: 'queue', sessionId: 's', prompt: 'x', tabRefs: undefined }, null, 12), second, 'the bridge lists queued messages itself');
  assert.equal(addReceipt(second, { kind: 'resume', sessionId: 's', prompt: 'x', tabRefs: undefined }, null, 12), second);
  assert.equal(addReceipt(second, { kind: 'new', prompt: 'x', tabRefs: undefined }, null, 12), second);
});

test("G-005: the receipt goes to the session's live local run", () => {
  const runs = [run('a', 's', true), run('b', 's'), run('c', 'other')];
  assert.equal(liveRunOf(runs, 's'), 'b');
  assert.equal(liveRunOf([run('a', 's', true)], 's'), null, 'running in Aside without a run of ours');
});

test('G-005: receipts stay listed until their run ends', () => {
  const list: Receipt[] = [
    { id: 1, sessionId: 's', runId: 'b', text: '1', at: 1 },
    { id: 2, sessionId: 's', runId: 'b', text: '2', at: 2 },
    { id: 3, sessionId: 'u', runId: null, text: '3', at: 3 },
  ];
  const live = new Set(['s', 'u']);
  assert.deepEqual(liveReceipts(list, [run('b', 's')], live).map((r) => r.id), [1, 2, 3]);
  assert.deepEqual(liveReceipts(list, [run('b', 's', true)], live).map((r) => r.id), [3], 'local run ended');
  assert.deepEqual(liveReceipts(list, [], live).map((r) => r.id), [3], 'run no longer known');
  assert.deepEqual(liveReceipts(list, [run('b', 's')], new Set(['s'])).map((r) => r.id), [1, 2], 'untracked session stopped running');
  assert.equal(liveReceipts(list, [run('b', 's')], live), list, 'unchanged list is returned as is');
});

test('G-005: a run card shows its own receipts', () => {
  const list: Receipt[] = [
    { id: 1, sessionId: 's', runId: 'b', text: '1', at: 1 },
    { id: 2, sessionId: 's', runId: 'b', text: '2', at: 2 },
    { id: 3, sessionId: 's', runId: null, text: '3', at: 3 },
    { id: 4, sessionId: 't', runId: null, text: '4', at: 4 },
  ];
  assert.deepEqual(receiptsFor(list, { runId: 'b' }).map((r) => r.id), [1, 2]);
  assert.deepEqual(receiptsFor(list, { sessionId: 's' }).map((r) => r.id), [3], 'untracked ones of the session on screen');
});
