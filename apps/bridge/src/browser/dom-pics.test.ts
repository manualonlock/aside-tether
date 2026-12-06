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
      // `__encodeFail`: readable for the hash probe, but its encode throws (a canvas that fails late).
      if (c.tainted || c.src?.__encodeFail) throw new Error('SecurityError');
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

test('H4 helper: a frame of another origin the bridge does not mirror (`xf`) is a box for the viewport shot while it is in view', () => {
  const p = page('<iframe id=cal src="https://outlook.test/cal"></iframe><iframe id=other src="https://x.test/"></iframe><canvas id=c2d></canvas>');
  try {
    p.el('cal', [0, 60, 400, 700], {});
    p.el('other', [0, 900, 400, 300], {});
    const s = p.take();
    const find = (x: any, n: string): any => (x.a?.id === n ? x : (x.c ?? []).map((c: any) => find(c, n)).find(Boolean));
    const cal = find(s.root, 'cal').i;
    const other = find(s.root, 'other').i;
    assert.equal(s.ws, undefined, 'not asked for: the bridge may mirror it');
    let r = p.take({ xf: [cal, other] });
    assert.deepEqual(r.px, [{ i: cal, r: [0, 60, 400, 700] }], 'only the one in view');
    assert.equal(r.ws, 1);
    assert.deepEqual(r.sv, [400, 800]);
    // Mirrored after all (not in xf any more), or scrolled away: no shot.
    assert.equal(p.take({ xf: [] }).ws, undefined);
    p.el('cal', [0, 1000, 400, 700], {});
    assert.equal(p.take({ xf: [cal] }).ws, undefined);
    // A child helper never names boxes (its viewport is not the page's).
    p.el('cal', [0, 60, 400, 700], {});
    r = JSON.parse(tetherDomTake({ ack: -1, child: true, xf: [cal] }));
    assert.equal(r.ws, undefined);
  } finally {
    p.restore();
  }
});

test('C2 helper: a still is scaled for the phone dpr (not a fixed 2x), within the LONG cap', () => {
  const p = page('<canvas id=c2d></canvas>');
  try {
    const made: any[] = [];
    const doc = (globalThis as any).document;
    const make = doc.createElement;
    doc.createElement = (n: string) => {
      const e = make(n);
      if (n === 'canvas') made.push(e);
      return e;
    };
    const c = p.el('c2d', [0, 0, 200, 100], { width: 1000, height: 500, __px: 7 });
    const encWidth = () => made.find((e) => e.width !== 16)?.width;
    p.take({ dpr: 3 });
    assert.equal(encWidth(), 600, '3x the 200 px box');
    p.tick(500);
    c.__px = 8;
    p.take({ dpr: 1 });
    assert.equal(encWidth(), 200);
    p.tick(500);
    c.__px = 9;
    p.el('c2d', [0, 0, 380, 190], {});
    p.take({ dpr: 3 });
    assert.equal(encWidth(), 1000, 'never above the canvas itself (and LONG)');
  } finally {
    p.restore();
  }
});

test('H4 merger: the page placeholders of frames whose document is not placed are the ones offered for the shot', () => {
  const m = new FrameMerger({ now: () => 0 });
  const snap = { k: 'snap', doc: 1, rev: 1, root: { i: 1, n: 'html', c: [{ i: 2, n: 'body', c: [{ i: 20, n: 'iframe', box: [100, 50] }, { i: 21, n: 'iframe', box: [100, 50] }] }] }, fh: { '0': 20, '1': 21 } } as const;
  const child = { k: 'snap', doc: 7, rev: 1, di: 100, path: '0', url: 'https://sub.site.test/', root: { i: 101, n: 'html', c: [{ i: 102, n: 'body' }] } };
  m.merge(structuredClone(snap) as never, [{ f: 'F0', r: JSON.stringify(child) }]);
  assert.deepEqual(m.unplacedHosts(), [21], 'path 0 is mirrored through its helper; path 1 (another site) is not');
  // The mirrored frame fails for good: its host is offered too.
  for (let k = 0; k < 3; k++) m.merge({ k: 'none', doc: 1, rev: 1, fh: { '0': 20, '1': 21 } } as never, [{ f: 'F0', r: '{"k":"err","why":"refused"}' }]);
  assert.deepEqual(m.unplacedHosts().sort(), [20, 21]);
});

test('P-html-framecanvas helper: an unreadable canvas in a mirrored frame (child helper) names its box in the frame viewport and asks for the shot; a readable one is still read back', () => {
  const p = page('<canvas id=gl></canvas><canvas id=ok></canvas>');
  try {
    p.el('gl', [10, 20, 200, 100], { width: 200, height: 100, __px: 9, __taint: true });
    p.el('ok', [10, 200, 200, 100], { width: 200, height: 100, __px: 7 });
    const r = JSON.parse(tetherDomTake({ ack: -1, child: true }));
    const find = (x: any, n: string): any => (x.a?.id === n ? x : (x.c ?? []).map((c: any) => find(c, n)).find(Boolean));
    const px = Object.fromEntries((r.px ?? []).map((x: any) => [x.i, x]));
    assert.deepEqual(px[find(r.root, 'gl').i], { i: find(r.root, 'gl').i, r: [10, 20, 200, 100] }, 'in the frame viewport: the bridge moves it by the frame offset');
    assert.match(px[find(r.root, 'ok').i].d, /^data:image\/jpeg/);
    assert.equal(r.ws, 1);
    assert.deepEqual(r.sv, [400, 800]);
  } finally {
    p.restore();
  }
});

test('P-html-framecanvas helper: a frame canvas whose hash probe reads but whose toDataURL throws asks for the shot with its frame-viewport box', () => {
  const p = page('<canvas id=late></canvas>');
  try {
    p.el('late', [5, 30, 200, 100], { width: 200, height: 100, __px: 9, __encodeFail: true });
    const r = JSON.parse(tetherDomTake({ ack: -1, child: true }));
    const find = (x: any, n: string): any => (x.a?.id === n ? x : (x.c ?? []).map((c: any) => find(c, n)).find(Boolean));
    const id = find(r.root, 'late').i;
    assert.deepEqual(r.px, [{ i: id, r: [5, 30, 200, 100] }], 'no still (the encode threw), a crop request instead');
    assert.equal(r.ws, 1);
  } finally {
    p.restore();
  }
});

test('P-html-framecanvas helper: every take names the content box of the frame placeholders it sent (fr), in its viewport; none with pictures off', () => {
  const p = page('<iframe id=map src="https://maps.test/embed"></iframe><iframe id=gone src="https://x.test/"></iframe>');
  try {
    // Their windows, as the page sees them: frames 0 and 1 of the top window.
    const win = (globalThis as any).window;
    win.top = win;
    const fw = [{ top: win, parent: win }, { top: win, parent: win }];
    Object.assign(win, { 0: fw[0], 1: fw[1], length: 2 });
    p.el('map', [8, 300, 374, 240], { contentWindow: fw[0] });
    p.el('gone', [0, 0, 0, 0], { contentWindow: fw[1], getClientRects: () => [] });
    const s = p.take();
    const find = (x: any, n: string): any => (x.a?.id === n ? x : (x.c ?? []).map((c: any) => find(c, n)).find(Boolean));
    const map = find(s.root, 'map').i;
    assert.deepEqual(s.fr, { [map]: [8, 300, 374, 240] }, 'a frame with no box is left out');
    p.el('map', [8, 100, 374, 240], {});
    assert.deepEqual(p.take().fr, { [map]: [8, 100, 374, 240] }, 'a take with no change still says where the frame is now');
    assert.equal(p.take({ pics: false }).fr, undefined);
  } finally {
    p.restore();
  }
});

test('P-html-framecanvas merger: an unreadable canvas of a mirrored frame is a crop of the viewport shot at the frame offset, only while it shows through the frame and the viewport', () => {
  const m = new FrameMerger({ now: () => 0 });
  const VP = { vw: 400, vh: 800 };
  const snap = { k: 'snap', doc: 1, rev: 1, root: { i: 1, n: 'html', c: [{ i: 2, n: 'body', c: [{ i: 20, n: 'iframe', box: [374, 240] }] }] }, fh: { '0': 20 }, fr: { '20': [8, 300, 374, 240] } };
  const kid = (k: string, extra: Record<string, unknown>) =>
    JSON.stringify({ k, doc: 7, rev: 1, di: 100, path: '0', ...(k === 'snap' ? { url: 'https://maps.site.test/', root: { i: 101, n: 'html', c: [{ i: 102, n: 'body', c: [{ i: 103, n: 'canvas', box: [374, 240] }] }] } } : {}), ...extra });
  m.merge(structuredClone(snap) as never, [{ f: 'F0', r: kid('snap', { px: [{ i: 103, r: [0, 0, 374, 240] }, { i: 999, r: [0, 0, 10, 10] }], sv: [374, 240], ws: 1 }) }]);
  const shots = m.frameShots(VP);
  assert.equal(shots.length, 1, 'a node the frame never sent is not cropped');
  assert.ok(shots[0]!.i > FRAME_ID_BASE && shots[0]!.i % FRAME_ID_BASE === 103, 'the canvas global id');
  assert.deepEqual(shots[0], { i: shots[0]!.i, shot: true, w: 374, h: 240, crop: [8, 300, 400, 800] });
  assert.deepEqual(m.pics, [], 'no read-back still: the crop waits for the shot');
  const none = (fr: [number, number, number, number] | undefined, r: [number, number, number, number]) =>
    m.merge({ k: 'none', doc: 1, rev: 1, fh: { '0': 20 }, ...(fr ? { fr: { '20': fr } } : {}) } as never, [{ f: 'F0', r: kid('none', { px: [{ i: 103, r }], sv: [374, 240], ws: 1 }) }]);
  none([8, 100, 374, 240], [0, 0, 374, 240]);
  assert.deepEqual(m.frameShots(VP)[0]?.crop, [8, 100, 400, 800], 'the frame moved: the crop follows');
  none([8, 900, 374, 240], [0, 0, 374, 240]);
  assert.deepEqual(m.frameShots(VP), [], 'the frame is below the viewport');
  none([8, 300, 374, 240], [0, -200, 374, 240]);
  assert.deepEqual(m.frameShots(VP), [], 'only 40 px of the canvas show through the frame');
  none(undefined, [0, 0, 374, 240]);
  assert.deepEqual(m.frameShots(VP), [], 'where the frame is is not known');
  none([8, 300, 374, 240], [0, 0, 374, 240]);
  assert.equal(m.frameShots(VP).length, 1);
  assert.equal(m.frameShots(VP)[0]!.clip, undefined, 'all of it shows: nothing to clip');
  assert.deepEqual(m.frameShots(null as never), [], 'no shot: nothing to crop');
  // Partly scrolled out of the frame: kept (75% shows), the shot painted only where the frame shows it.
  none([8, 300, 374, 240], [0, -60, 374, 240]);
  assert.deepEqual(m.frameShots(VP)[0], { i: shots[0]!.i, shot: true, w: 374, h: 240, crop: [8, 240, 400, 800], clip: [0, 60, 374, 180] }, 'no pixel of the page above the frame (y 240..300) in the canvas');
  // The frame half below the viewport: clipped by the page's viewport too.
  none([8, 680, 374, 240], [0, 0, 374, 240]);
  assert.deepEqual(m.frameShots(VP)[0]?.clip, [0, 0, 374, 120]);
});

test('P-html-framecanvas merger: the visibility rule is measured against the frame viewport (a canvas far bigger than its frame)', () => {
  const m = new FrameMerger({ now: () => 0 });
  const snap = { k: 'snap', doc: 1, rev: 1, root: { i: 1, n: 'html', c: [{ i: 2, n: 'body', c: [{ i: 20, n: 'iframe', box: [300, 150] }] }] }, fh: { '0': 20 }, fr: { '20': [50, 100, 300, 150] } };
  const child = { k: 'snap', doc: 7, rev: 1, di: 100, path: '0', url: 'https://maps.site.test/', root: { i: 101, n: 'html', c: [{ i: 102, n: 'body', c: [{ i: 103, n: 'canvas', box: [2000, 2000] }] }] }, px: [{ i: 103, r: [0, 0, 2000, 2000] }], sv: [300, 150], ws: 1 };
  m.merge(structuredClone(snap) as never, [{ f: 'F0', r: JSON.stringify(child) }]);
  const s = m.frameShots({ vw: 400, vh: 800 });
  assert.equal(s.length, 1, 'it fills the whole (fully visible) frame: it shows');
  assert.deepEqual(s[0]!.crop, [50, 100, 400, 800]);
  assert.deepEqual(s[0]!.clip, [0, 0, 300, 150], 'only the frame viewport shows the shot');
});
