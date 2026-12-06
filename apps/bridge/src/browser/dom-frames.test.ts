import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRAME_ID_BASE, type DomNode, type DomOp } from '@aside-tether/protocol';
import { FRAME_BACKOFF_MAX_MS, FrameMerger, type HelperTake } from './dom-frames.ts';

/** F1 review fixes: the merge of frame takes (fake helper takes, no REPL, a fake clock). */

const BASE = FRAME_ID_BASE;
const el = (i: number, n: string, c?: DomNode[], extra: Partial<DomNode> = {}): DomNode => ({ i, n, ...(c ? { c } : {}), ...extra });
/** The page's snapshot: a body with two placeholders (ids 20, 21), at window paths 0 and 1. */
const mainSnap = (): HelperTake => ({
  k: 'snap',
  doc: 1,
  rev: 1,
  root: el(1, 'html', [el(2, 'body', [el(10, 'p', [el(11, '#t', undefined, { v: 'page text' })]), el(20, 'iframe', undefined, { box: [100, 50] }), el(21, 'iframe', undefined, { box: [100, 50] })])]),
  fh: { '0': 20, '1': 21 },
});
const mainNone = (): HelperTake => ({ k: 'none', doc: 1, rev: 1, fh: { '0': 20, '1': 21 } });
const childSnap = (path: string, over: Partial<HelperTake> = {}): HelperTake => ({
  k: 'snap',
  doc: 7,
  rev: 1,
  di: 100,
  path,
  url: 'https://sub.site.test/',
  root: el(101, 'html', [el(102, 'body', [el(103, 'button', [el(104, '#t', undefined, { v: 'Accept' })])])]),
  ...over,
});
const childPatch = (path: string, ops: DomOp[], over: Partial<HelperTake> = {}): HelperTake => ({ k: 'patch', doc: 7, rev: 2, path, di: 100, ops, ...over });
const line = (f: string, t: HelperTake | object) => ({ f, r: JSON.stringify(t) });
/** Every node id in a snapshot's tree. */
const ids = (n: DomNode, out: number[] = []): number[] => {
  out.push(n.i);
  for (const c of n.c ?? []) ids(c, out);
  return out;
};
const touched = (ops: DomOp[]): number[] =>
  ops.flatMap((op) => ('i' in op ? [op.i] : []).concat(op.o === 'kids' ? op.ids : []));

test('F1 #1 a take whose ids, placeholders or ops reach outside its own frame is rejected and changes nothing of the page or of another frame', () => {
  const m = new FrameMerger();
  // Two frames placed in a page snapshot.
  const main = mainSnap();
  const r = m.merge(main, [line('A', childSnap('0')), line('B', childSnap('1'))]);
  assert.equal(r?.kind, 'snap');
  assert.deepEqual(m.acks(), { A: 1, B: 1 });
  const aNode = (id: number) => id + BASE; // frame A got key 1
  const none = mainNone();
  const keepB = line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 });
  const evil: [string, HelperTake][] = [
    ['an id of the page (negative wrap)', childPatch('0', [{ o: 'text', i: -BASE + 11, v: 'spoofed' }])],
    ['an id of another frame (>= 2^32)', childPatch('0', [{ o: 'text', i: BASE + 104, v: 'spoofed' }])],
    ['a float id', childPatch('0', [{ o: 'text', i: 104.5, v: 'x' }])],
    ['id 0', childPatch('0', [{ o: 'attr', i: 0, k: 'class', v: 'x' }])],
    ['an id it never sent', childPatch('0', [{ o: 'text', i: 555, v: 'x' }])],
    ['kids naming a node it does not own', childPatch('0', [{ o: 'kids', i: 102, ids: [103, 11] }])],
    ['an unknown op', childPatch('0', [{ o: 'eval', i: 103 } as unknown as DomOp])],
    ['a placeholder outside its own path', childPatch('0', [], { fh: { '1': 103 } })],
    ['a placeholder that is not its node', childPatch('0', [], { fh: { '0.0': 9999 } })],
    ['the path of the other frame', childPatch('1', [{ o: 'text', i: 104, v: 'x' }])],
  ];
  for (const [what, take] of evil) {
    const out = m.merge(mainNone(), [line('A', take), keepB]);
    assert.equal(out, null, `${what}: no op at all`);
    assert.equal(m.acks().A, -1, `${what}: a snapshot of that frame is asked for`);
    // The honest snapshot places it again (and frame B was never touched).
    const back = m.merge(mainNone(), [line('A', childSnap('0', { rev: 5 })), keepB]);
    assert.deepEqual(touched((back as { ops: DomOp[] }).ops), [20, aNode(100)], `${what}: only its own host and document`);
    assert.equal(m.acks().A, 5);
    assert.equal(m.acks().B, 1);
  }
  // Snapshot tree: ids outside the range, and a document id that is one of its elements.
  for (const bad of [
    childSnap('0', { root: el(BASE + 1, 'html') }),
    childSnap('0', { root: el(-5, 'html') }),
    childSnap('0', { root: el(101, 'html', [el(101, 'body')]), di: 101 }),
    childSnap('0', { di: BASE }),
  ]) {
    assert.equal(m.merge(none, [line('A', bad), keepB]), null);
    assert.equal(m.acks().A, -1);
    m.merge(none, [line('A', childSnap('0')), keepB]);
  }
  // Two frames claiming one path: the one that owns it keeps it, the other one is rejected.
  m.merge(mainNone(), [line('A', childSnap('0', { rev: 6 })), keepB]);
  const dup = m.merge(mainNone(), [line('A', { k: 'none', doc: 7, rev: 6, path: '0', di: 100 }), line('B', childSnap('0', { rev: 9 }))]);
  assert.equal(dup, null);
  assert.equal(m.acks().B, -1, 'B is rejected');
  assert.equal(m.acks().A, 6, 'A keeps its path and its place');
  // A page snapshot is never altered by a rejected child (its own text stays).
  const again = mainSnap();
  m.merge(again, [line('A', childSnap('0', { root: el(BASE + 5, 'html') }))]);
  assert.deepEqual(ids(again.root!).sort((a, b) => a - b), [1, 2, 10, 11, 20, 21]);
  assert.equal(findText(again.root!, 11), 'page text');
});

const findText = (n: DomNode, id: number): string | undefined => (n.i === id ? n.v : n.c?.map((c) => findText(c, id)).find((v) => v !== undefined));

test('F1 #1 a valid patch still goes through, mapped into the frame\'s own id range', () => {
  const m = new FrameMerger();
  m.merge(mainSnap(), [line('A', childSnap('0'))]);
  const out = m.merge(mainNone(), [
    line('A', childPatch('0', [{ o: 'text', i: 104, v: 'Agree' }, { o: 'kids', i: 102, ids: [103, 105], add: [el(105, 'span')] }, { o: 'text', i: 105, v: 'new' }, { o: 'scroll', i: 0, x: 0, y: 40 }])),
  ]);
  assert.deepEqual(out, {
    kind: 'patch',
    ops: [
      { o: 'text', i: BASE + 104, v: 'Agree' },
      { o: 'kids', i: BASE + 102, ids: [BASE + 103, BASE + 105], add: [el(BASE + 105, 'span')] },
      { o: 'text', i: BASE + 105, v: 'new' },
      { o: 'scroll', i: BASE + 100, x: 0, y: 40 },
    ],
  });
});

test('F1 #2 a frame that errs three times in a row is left alone (exponential, max 10 s), its document goes back to a placeholder, and it comes back with a snapshot', () => {
  let now = 1000;
  const m = new FrameMerger({ now: () => now });
  m.merge(mainSnap(), [line('A', childSnap('0')), line('B', childSnap('1'))]);
  const err = { k: 'err', why: 'timeout' };
  assert.deepEqual(m.backedOff(), []);
  // Two timeouts: stale content stays, still asked.
  for (let i = 0; i < 2; i++) assert.equal(m.merge(mainNone(), [line('A', err), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]), null);
  assert.deepEqual(m.backedOff(), []);
  // The third: the host of A is a placeholder again (its #doc removed), B is untouched, A is left alone for 1 s.
  const third = m.merge(mainNone(), [line('A', err), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]);
  assert.deepEqual(third, { kind: 'patch', ops: [{ o: 'kids', i: 20, ids: [] }] });
  assert.deepEqual(m.backedOff(), ['A']);
  now += 999;
  assert.deepEqual(m.backedOff(), ['A']);
  now += 2;
  assert.deepEqual(m.backedOff(), [], 'asked again after 1 s');
  // Fails again: 2 s, 4 s, 8 s, then 10 s at most. (No second clear op: the host is already a placeholder.)
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const out = m.merge(mainNone(), [line('A', err), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]);
    assert.equal(out, null);
    let w = 0;
    while (m.backedOff().includes('A')) {
      now += 1;
      w++;
    }
    waits.push(w);
  }
  assert.deepEqual(waits, [2000, 4000, 8000, FRAME_BACKOFF_MAX_MS, FRAME_BACKOFF_MAX_MS, FRAME_BACKOFF_MAX_MS]);
  // While skipped (the driver reports 'skipped') nothing counts; once back, one good snapshot resets it all.
  m.merge(mainNone(), [line('A', { k: 'err', why: 'skipped' })]);
  assert.equal(m.acks().A, -1);
  const back = m.merge(mainNone(), [line('A', childSnap('0', { rev: 3 })), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]);
  assert.deepEqual((back as { ops: DomOp[] }).ops.map((o) => o.o), ['kids']);
  assert.equal(m.acks().A, 3);
  m.merge(mainNone(), [line('A', err)]);
  m.merge(mainNone(), [line('A', err)]);
  assert.deepEqual(m.backedOff(), [], 'the count started over');
});

test('F1 #3 a frame below a frame that was not placed is not placed either (no kids op for a node the phone never got)', () => {
  const m = new FrameMerger();
  // The page names no placeholder for path 0: frame A is not placed, its child C (path 0.0, host inside A) neither.
  const main: HelperTake = { k: 'none', doc: 1, rev: 1 };
  const a = childSnap('0', { fh: { '0.0': 103 } });
  const c = childSnap('0.0', { doc: 8, di: 200, root: el(201, 'html') });
  assert.equal(m.merge(main, [line('A', a), line('C', c)]), null);
  assert.deepEqual(m.acks(), { A: -1, C: -1 });
  // The page now names it: A goes under it, and C under A's placeholder in the same take.
  const out = m.merge(mainNone(), [line('A', a), line('C', c)]);
  const ops = (out as { ops: DomOp[] }).ops;
  assert.deepEqual(ops.map((o) => [o.o, 'i' in o ? o.i : 0]), [['kids', 20], ['kids', BASE + 103]]);
  assert.deepEqual(m.acks(), { A: 1, C: 1 });
  // A fails for good: its document goes, and C is asked for a snapshot again (it is not on the phone any more).
  const err = { k: 'err', why: 'timeout' };
  m.merge(mainNone(), [line('A', err), line('C', { k: 'none', doc: 8, rev: 1, path: '0.0', di: 200 })]);
  m.merge(mainNone(), [line('A', err), line('C', { k: 'none', doc: 8, rev: 1, path: '0.0', di: 200 })]);
  const third = m.merge(mainNone(), [line('A', err), line('C', { k: 'none', doc: 8, rev: 1, path: '0.0', di: 200 })]);
  assert.deepEqual(third, { kind: 'patch', ops: [{ o: 'kids', i: 20, ids: [] }] });
  assert.equal(m.acks().C, -1);
});

test('Teams churn: a frame whose host the laptop does not display rests (not taken, nothing sent) and goes on with a patch once displayed; a page snapshot meanwhile asks it again', () => {
  const m = new FrameMerger();
  m.merge(mainSnap(), [line('A', childSnap('0')), line('B', childSnap('1'))]);
  assert.deepEqual(m.resting(), []);
  // The page says the host at path 0 has no box (a display:none ancestor): A rests, B does not.
  const hidden = (): HelperTake => ({ ...mainNone(), fz: ['0'] });
  assert.equal(m.merge(hidden(), [line('A', { k: 'none', doc: 7, rev: 1, path: '0', di: 100 }), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]), null);
  assert.deepEqual(m.resting(), ['A']);
  // Resting takes (the driver does not ask the frame) change nothing: same ack, still placed, no op.
  for (let k = 0; k < 3; k++) assert.equal(m.merge(hidden(), [line('A', { k: 'rest' }), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]), null);
  assert.equal(m.acks().A, 1, 'its chain is intact');
  // Displayed again: asked with its old ack; what changed meanwhile is one patch on the same #doc.
  const shown = m.merge(mainNone(), [line('A', childPatch('0', [{ o: 'attr', i: 103, k: 'class', v: 'now' }])), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]);
  assert.deepEqual(m.resting(), []);
  assert.deepEqual((shown as { ops: DomOp[] }).ops, [{ o: 'attr', i: FRAME_ID_BASE + 103, k: 'class', v: 'now' }]);
  // Hidden again, then a page snapshot (its host is a placeholder in it): a snapshot of A is due.
  m.merge(hidden(), [line('A', { k: 'none', doc: 7, rev: 2, path: '0', di: 100 }), line('B', { k: 'none', doc: 7, rev: 1, path: '1', di: 100 })]);
  m.merge({ ...mainSnap(), fz: ['0'] }, [line('A', { k: 'rest' }), line('B', childSnap('1', { rev: 2 }))]);
  assert.equal(m.acks().A, -1);
  assert.deepEqual(m.resting(), ['A'], 'still hidden: still resting');
});
