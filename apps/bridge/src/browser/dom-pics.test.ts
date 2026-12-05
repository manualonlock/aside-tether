import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { tetherDomTake } from './dom-helper.ts';
import { FRAME_ID_BASE } from '@aside-tether/protocol';
import { SHOT_BACKOFF_MS, SHOT_GAP_MS, SHOT_IDLE_GAP_MS, ShotPacer, rawPics } from './dom-pics.ts';
import { FrameMerger } from './dom-frames.ts';

/**
 * F2: the helper's picture decisions against linkedom with fake canvases (linkedom draws nothing).
 * A page canvas's `__px` is what a read-back sees: 0 = all transparent (WebGL without
 * preserveDrawingBuffer), else that byte everywhere; `__taint` makes read-back throw.
 */
function page(body: string) {
  const w = parseHTML(`<!doctype html><html><head></head><body>${body}</body></html>`);
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, location: g.location, MutationObserver: g.MutationObserver, now: Date.now };
  let clock = 1_000_000;
  Date.now = () => clock;
  const doc = w.document as any;
  const fakeCanvas = () => {
    const c: any = { width: 0, height: 0, src: null };
    const ctx = {
      fillStyle: '',
      clearRect() {},
      fillRect() {},
      drawImage(s: any) {
        c.src = s;
        if (s.__taint) c.tainted = true; // as in a browser: for good
      },
      getImageData() {
        if (c.tainted) throw new Error('SecurityError');
        return { data: new Uint8ClampedArray(1024).fill(c.src.__px ?? 0) };
      },
    };
    c.getContext = () => ctx;
    c.toDataURL = (type: string) => {
      if (c.tainted) throw new Error('SecurityError');
      return `data:${type};base64,` + Buffer.from([0xff, 0xd8, 0xff, c.src.__px ?? 0]).toString('base64');
    };
    return c;
  };
  const make = doc.createElement.bind(doc);
  doc.createElement = (n: string) => (n === 'canvas' ? fakeCanvas() : make(n));
  const win = { scrollX: 0, scrollY: 0, innerWidth: 400, innerHeight: 800 };
  Object.assign(g, { window: win, document: doc, location: { href: 'https://site.test/a' }, MutationObserver: w.MutationObserver });
  const el = (id: string, box: [number, number, number, number], props: Record<string, unknown>) => {
    const e = doc.getElementById(id);
    e.getBoundingClientRect = () => ({ left: box[0], top: box[1], width: box[2], height: box[3], right: box[0] + box[2], bottom: box[1] + box[3] });
    for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v, writable: true, configurable: true });
    return e;
  };
  let rev = -1;
  const take = (extra: Record<string, unknown> = {}) => {
    const r = JSON.parse(tetherDomTake({ ack: rev, ...extra }));
    rev = r.rev;
    return r;
  };
  return { el, take, tick: (ms: number) => void (clock += ms), restore: () => Object.assign(g, { window: saved.window, document: saved.document, location: saved.location, MutationObserver: saved.MutationObserver }, (Date.now = saved.now)) };
}

const FIXTURE = '<canvas id=c2d></canvas><canvas id=gl1></canvas><canvas id=taint></canvas><video id=vid></video><canvas id=low></canvas>';

test('F2 helper: 2D canvas and video are read back, WebGL-without-preserve and tainted canvases ask for the viewport shot', () => {
  const p = page(FIXTURE);
  try {
    const c2d = p.el('c2d', [10, 10, 360, 180], { width: 360, height: 180, __px: 200 });
    p.el('gl1', [10, 200, 360, 180], { width: 360, height: 180, __px: 0 });
    p.el('taint', [10, 400, 200, 100], { width: 200, height: 100, __px: 9, __taint: true });
    const vid = p.el('vid', [10, 520, 360, 200], { readyState: 4, videoWidth: 640, videoHeight: 360, currentTime: 1.0 });
    p.el('low', [10, 1000, 300, 100], { width: 300, height: 100, __px: 0 }); // below the viewport: never shot
    const s = p.take();
    assert.equal(s.k, 'snap');
    const byId = (r: any) => Object.fromEntries((r.px ?? []).map((x: any) => [x.i, x]));
    const ids = (n: string) => {
      const find = (x: any): any => (x.a?.id === n ? x : (x.c ?? []).map(find).find(Boolean));
      return find(s.root).i;
    };
    let px = byId(s);
    assert.match(px[ids('c2d')].d, /^data:image\/jpeg;base64,/);
    assert.deepEqual([px[ids('c2d')].w, px[ids('c2d')].h], [360, 180]);
    // Two new hashes per take at most (the first one costs ~40 ms in a real page): gl1 now, taint next take.
    assert.deepEqual(px[ids('gl1')].r, [10, 200, 360, 180]);
    assert.match(px[ids('vid')].d, /^data:image\/jpeg/);
    assert.equal(px[ids('low')], undefined);
    assert.equal(s.ws, 1);
    assert.deepEqual(s.sv, [400, 800]);

    // At once again: nothing read back (≤ 2 fps), the shot boxes are named again while visible.
    let r = p.take();
    px = byId(r);
    assert.equal(px[ids('c2d')], undefined);
    assert.equal(px[ids('vid')], undefined);
    assert.ok(px[ids('gl1')].r);
    assert.deepEqual(px[ids('taint')].r, [10, 400, 200, 100]);
    assert.equal(r.ws, 1);

    // 500 ms later: the canvas did not change and the video did not play on: no stills.
    p.tick(500);
    r = p.take();
    px = byId(r);
    assert.equal(px[ids('c2d')], undefined);
    assert.equal(px[ids('vid')], undefined);
    // It draws, the video plays: new stills (the tainted canvas probed meanwhile spoils no other read-back).
    p.tick(500);
    c2d.__px = 201;
    vid.currentTime = 1.5;
    r = p.take();
    px = byId(r);
    assert.ok(px[ids('c2d')].d.endsWith(Buffer.from([0xff, 0xd8, 0xff, 201]).toString('base64')));
    assert.ok(px[ids('vid')].d);

    // Scrolled away: the shot boxes are not named (nothing to crop), so no shot is asked for.
    for (const id of ['gl1', 'taint']) p.el(id, [10, 900, 200, 100], {});
    p.tick(500);
    r = p.take();
    assert.equal(r.ws, undefined);
    assert.ok(!(r.px ?? []).some((x: any) => x.r));

    // Off: no pictures at all.
    p.tick(500);
    c2d.__px = 202;
    assert.equal(p.take({ pics: false }).px, undefined);
  } finally {
    p.restore();
  }
});

test('F2 helper: a snapshot sends every still again', () => {
  const p = page('<canvas id=a></canvas>');
  try {
    p.el('a', [0, 0, 100, 100], { width: 100, height: 100, __px: 50 });
    assert.equal(p.take().px.length, 1);
    p.tick(1000);
    assert.equal(p.take().px, undefined, 'unchanged');
    p.tick(1000);
    assert.equal(p.take({ snap: true }).px.length, 1, 'the phone built its placeholder again');
  } finally {
    p.restore();
  }
});

test('F2 shot pacing: one per 3 s, none within 1 s of input or while scrolling is pending, rare once nothing changes', () => {
  const s = new ShotPacer();
  let t = 0;
  assert.ok(s.due(t, false));
  assert.ok(!s.due(t, true), 'a scroll is on its way');
  assert.ok(s.taken(t, 'AAAA', 'boxes'));
  assert.ok(!s.due(t + SHOT_GAP_MS - 1, false));
  assert.ok(s.due(t + SHOT_GAP_MS, false));
  s.input(t + SHOT_GAP_MS);
  assert.ok(!s.due(t + SHOT_GAP_MS + 999, false), 'right after input');
  assert.ok(s.due(t + SHOT_GAP_MS + 1000, false));
  // The same picture again and again: after 10 s still, one per 10 s.
  t = 10_000;
  assert.ok(s.taken(t, 'BBBB', 'boxes'));
  for (let k = 1; k <= 4; k++) assert.equal(s.taken(t + k * SHOT_GAP_MS, 'BBBB', 'boxes'), false, 'unchanged: no new pictures');
  const last = t + 4 * SHOT_GAP_MS;
  assert.ok(!s.due(last + SHOT_GAP_MS, false));
  assert.ok(s.due(last + SHOT_IDLE_GAP_MS, false));
  assert.ok(s.taken(last + SHOT_IDLE_GAP_MS, 'BBBB', 'moved'), 'the boxes moved: new crops');
  s.reset();
  assert.ok(s.taken(last + 2 * SHOT_IDLE_GAP_MS, 'BBBB', 'moved'), 'a new stream sends its pictures whatever they show');
  s.attempted(last + 3 * SHOT_IDLE_GAP_MS);
  assert.ok(!s.due(last + 3 * SHOT_IDLE_GAP_MS + 1, false), 'a shot that failed is not asked again at once');
});

test('F2 rawPics: data stills as they are, shot boxes only with a shot, ids remapped, junk dropped', () => {
  const px = [
    { i: 3, d: 'data:image/jpeg;base64,/9j/', w: 10, h: 20 },
    { i: 4, r: [5, -6, 30, 40] },
    { i: 5, r: [1, 2, 'x', 4] },
    { i: -1, d: 'data:', w: 1, h: 1 },
    { i: 6, d: 'data:', w: Infinity, h: 1 },
    null,
  ];
  assert.deepEqual(rawPics(px, null), [{ i: 3, data: 'data:image/jpeg;base64,/9j/', w: 10, h: 20 }]);
  assert.deepEqual(rawPics(px, { vw: 400, vh: 800 }, (i) => 2 ** 32 + i)[1], { i: 2 ** 32 + 4, shot: true, w: 30, h: 40, crop: [5, -6, 400, 800] });
  assert.deepEqual(rawPics('nope', null), []);
});

test('F2 helper: ids the bridge refused (`pr`) are sent again at once, whatever the hash and the gap say', () => {
  const p = page('<canvas id=a></canvas><canvas id=b></canvas>');
  try {
    p.el('a', [0, 0, 100, 100], { width: 100, height: 100, __px: 50 });
    p.el('b', [0, 200, 100, 100], { width: 100, height: 100, __px: 60 });
    const s = p.take();
    assert.equal(s.px.length, 2);
    const idOf = (n: string) => {
      const find = (x: any): any => (x.a?.id === n ? x : (x.c ?? []).map(find).find(Boolean));
      return find(s.root).i;
    };
    assert.equal(p.take().px, undefined, 'unchanged: nothing');
    const r = p.take({ pr: [idOf('b'), 99999] });
    assert.deepEqual(r.px.map((x: any) => x.i), [idOf('b')], 'only the refused one, the unknown id is ignored');
    assert.equal(p.take().px, undefined);
  } finally {
    p.restore();
  }
});

test('F2 a shot over the size cap backs the pacer off for SHOT_BACKOFF_MS; the hub refusing a shot makes its pictures go out again', () => {
  const s = new ShotPacer();
  assert.ok(s.taken(0, 'AAAA', 'b'));
  s.backoff(10_000);
  assert.ok(!s.due(10_000 + SHOT_BACKOFF_MS - 1, false));
  assert.ok(s.due(10_000 + SHOT_BACKOFF_MS, false));
  s.forget();
  assert.ok(s.taken(60_000, 'AAAA', 'b'), 'the same shot again: sent, the hub refused the last');
  s.backoff(70_000);
  s.reset();
  assert.ok(s.due(70_001, false), 'a new stream clears the back-off');
});

test('F2 rawPics: ids at or above FRAME_ID_BASE are dropped (a frame cannot name another one\'s node), frame splitRefused maps global ids back', () => {
  const px = [{ i: 3, d: 'data:', w: 1, h: 1 }, { i: FRAME_ID_BASE + 3, d: 'data:', w: 1, h: 1 }, { i: 2 * FRAME_ID_BASE, d: 'data:', w: 1, h: 1 }];
  assert.deepEqual(rawPics(px, null, (i) => 5 * FRAME_ID_BASE + i).map((p) => p.i), [5 * FRAME_ID_BASE + 3]);
  const m = new FrameMerger();
  assert.deepEqual(m.splitRefused([4, -1, 2.5, 7 * FRAME_ID_BASE + 2]), { page: [4], frames: {} }, 'an unknown frame key is dropped');
});
