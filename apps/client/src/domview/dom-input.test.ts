import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { DomMirror } from './dom-apply.ts';
import { ECHO_MS, FRAME_BADGE, LOCAL_MS, PIC_CORNER, PIN_HOLD_FRAMES, PIN_MS, ScrollPins, ScrollSync, TapLedger, boxTapAction, isEditable, refusalText, tapTarget } from './dom-input.ts';

function mirror() {
  const { document } = parseHTML('<!doctype html><html><head></head><body></body></html>');
  const m = new DomMirror(document as unknown as Document);
  m.load({
    doc: 3,
    url: 'https://site.test/',
    styles: [],
    scroll: { x: 0, y: 0 },
    root: {
      i: 1,
      n: 'html',
      c: [
        {
          i: 2,
          n: 'body',
          c: [
            { i: 10, n: 'a', c: [{ i: 11, n: 'span', c: [{ i: 12, n: '#t', v: '  Open   report ' }] }] },
            { i: 20, n: 'input', a: { type: 'text' } },
            { i: 21, n: 'input', a: { type: 'checkbox' } },
            { i: 22, n: 'input', a: { type: 'search', readonly: '' } },
            { i: 23, n: 'textarea' },
            { i: 24, n: 'div', a: { contenteditable: 'true' }, c: [{ i: 25, n: 'p', c: [{ i: 26, n: 'b' }] }, { i: 27, n: 'span', a: { contenteditable: 'false' } }] },
          ],
        },
      ],
    },
  });
  return m;
}

test('M16b a tap names the innermost mirrored element, where on it, and its text', () => {
  const m = mirror();
  const span = m.node(11) as Element & { getBoundingClientRect: () => object };
  span.getBoundingClientRect = () => ({ left: 10, top: 100, width: 80, height: 20 });
  const own = m.doc.querySelector('[data-tether]')!;
  const t = tapTarget([own, span, m.node(10)!, m.node(2)!, m.doc], m, 30, 115);
  assert.equal(t?.node, 11);
  assert.equal(t?.fx, 0.25);
  assert.equal(t?.fy, 0.75);
  assert.equal(t?.text, 'Open report');
  const off = tapTarget([span], m, 500, -40);
  assert.deepEqual([off?.fx, off?.fy], [1, 0], 'clamped to the box');
  assert.equal(tapTarget([own, m.doc], m, 0, 0), null, 'nothing the laptop knows');
});

test('M16b the keyboard opens for text fields and editable regions only', () => {
  const m = mirror();
  const el = (i: number) => m.node(i) as Element;
  assert.equal(isEditable(el(20)), true);
  assert.equal(isEditable(el(21)), false, 'a checkbox');
  assert.equal(isEditable(el(22)), false, "the page's own readonly");
  assert.equal(isEditable(el(23)), true);
  assert.equal(isEditable(el(26)), true, 'inside a contenteditable');
  assert.equal(isEditable(el(27)), false, 'contenteditable=false inside one');
  assert.equal(isEditable(el(11)), false);
});

test('M16b scroll sync: only the user\'s scrolls go out, laptop positions wait while the user scrolls (no echo)', () => {
  const s = new ScrollSync();
  // The mirror following the laptop is not sent back.
  assert.equal(s.scrolled(1000), false);
  assert.deepEqual(s.incoming([{ i: 0, x: 0, y: 50 }], 1000), [{ i: 0, x: 0, y: 50 }], 'quiet: applied at once');
  // A finger scrolls: its scrolls go out, also the fling after the finger lifts.
  s.gesture(2000, true);
  assert.equal(s.scrolled(2010), true);
  s.gesture(2100, false);
  assert.equal(s.scrolled(2100 + LOCAL_MS - 1), true, 'fling');
  const last = 2100 + LOCAL_MS - 1;
  assert.equal(s.scrolled(last + LOCAL_MS + 1), false, 'then quiet again');
  // Laptop positions within ECHO_MS of local activity are held, latest per node, then released.
  assert.deepEqual(s.incoming([{ i: 0, x: 0, y: 300 }, { i: 7, x: 0, y: 10 }], last + 100), []);
  assert.deepEqual(s.incoming([{ i: 0, x: 0, y: 320 }], last + 200), []);
  assert.equal(s.dueIn(last + 200), ECHO_MS - 200);
  assert.deepEqual(s.release(last + 300), [], 'not yet');
  assert.deepEqual(s.release(last + ECHO_MS), [{ i: 0, x: 0, y: 320 }, { i: 7, x: 0, y: 10 }]);
  assert.equal(s.dueIn(last + ECHO_MS), null);
  // While a finger is down nothing from the laptop moves the page under it.
  s.gesture(9000, true);
  assert.deepEqual(s.incoming([{ i: 0, x: 0, y: 1 }], 20000), []);
  assert.equal(s.dueIn(20000), ECHO_MS);
  s.gesture(20000, false);
  assert.deepEqual(s.release(20000 + ECHO_MS), [{ i: 0, x: 0, y: 1 }]);
});

test('H2 a laptop scroll position the mirror clamped (no layout yet) is put back every frame until it holds, a newer one wins, the user ends it', () => {
  const pins = new ScrollPins();
  let at = 0; // the list has no overflow yet: every write is clamped to 0
  let room = false;
  const writes: number[] = [];
  const read = () => ({ x: 0, y: at });
  const write = (p: { y: number }) => {
    writes.push(p.y);
    at = room ? p.y : 0;
  };
  pins.set([{ i: 7, x: 0, y: 3506 }], 0);
  assert.equal(pins.tick(16, read, write), true);
  assert.equal(pins.tick(32, read, write), true);
  assert.deepEqual(writes, [3506, 3506], 'written again while it does not hold');
  room = true; // the stylesheets arrived
  pins.tick(48, read, write);
  assert.equal(at, 3506);
  for (let f = 0; f < PIN_HOLD_FRAMES - 1; f++) assert.equal(pins.tick(64 + f * 16, read, write), true);
  assert.equal(pins.tick(2000, read, write), false, 'held long enough: done');
  assert.equal(writes.length, 3);
  // A newer laptop position replaces the pin; the user's touch ends it.
  pins.set([{ i: 7, x: 0, y: 100 }], 3000);
  pins.set([{ i: 7, x: 0, y: 200 }], 3001);
  pins.tick(3016, read, write);
  assert.equal(at, 200);
  pins.set([{ i: 7, x: 0, y: 900 }], 3100);
  pins.clear();
  assert.equal(pins.tick(3116, read, write), false);
  assert.equal(at, 200);
  // Given up after PIN_MS; a node not in the mirror is waited for.
  pins.set([{ i: 8, x: 0, y: 50 }], 4000);
  assert.equal(pins.tick(4016, () => null, write), true);
  assert.equal(pins.tick(4001 + PIN_MS, () => null, write), false);
});

test('M16b refused taps get a short reason', () => {
  assert.match(refusalText('changed'), /changed/);
  assert.match(refusalText('covered'), /covers/);
  assert.match(refusalText(undefined), /Tap again/);
});

test('B-032 a late refusal of an older tap leaves the keyboard a newer tap opened; its own refusal closes it', () => {
  const taps = new TapLedger();
  const a = taps.sent(false); // a button
  const b = taps.sent(true); // a field: the phone keyboard opens
  assert.notEqual(a, b);
  assert.ok(Number.isInteger(a) && a >= 0 && Number.isInteger(b) && b >= 0);
  // The laptop refused the button (its text changed), and says so after the field was tapped.
  assert.deepEqual(taps.refused(a), { keyboard: false, latest: false }, 'the keyboard and the latency of tap B stay');
  assert.deepEqual(taps.refused(b), { keyboard: true, latest: true }, 'the field was not focused: close it');
  assert.deepEqual(taps.refused(b), { keyboard: false, latest: true }, 'closed once');
});

test('B-032 tap ledger: one tap, a bridge that names no tap, and a tap elsewhere after the field', () => {
  const taps = new TapLedger();
  assert.deepEqual(taps.refused(taps.sent(true)), { keyboard: true, latest: true });
  assert.deepEqual(taps.refused(taps.sent(false)), { keyboard: false, latest: true });
  // An older bridge echoes no id: the answer counts for the last tap, as it always did.
  taps.sent(false);
  taps.sent(true);
  assert.deepEqual(taps.refused(undefined), { keyboard: true, latest: true });
  assert.deepEqual(taps.refused(undefined), { keyboard: false, latest: true });
  // A tap on something else after the field: the keyboard is no longer that field's to close.
  const field = taps.sent(true);
  taps.sent(false);
  assert.deepEqual(taps.refused(field), { keyboard: false, latest: false });
  // Two fields: only the refusal of the second, which the keyboard is now for, closes it.
  const one = taps.sent(true);
  const two = taps.sent(true);
  assert.deepEqual(taps.refused(one), { keyboard: false, latest: false });
  assert.deepEqual(taps.refused(two), { keyboard: true, latest: true });
});

test('F2 a tap on a canvas still is a click, but in its corner badge (and on a video or a bare placeholder) it is the picture', () => {
  const { document } = parseHTML('<!doctype html><html><body><div data-tether-box="canvas" data-tether-pic=""></div><div data-tether-box="video" data-tether-pic=""></div><div data-tether-box="canvas"></div></body></html>');
  const [c, v, bare] = [...document.querySelectorAll('div')] as unknown as Element[];
  for (const el of [c, v, bare]) (el as unknown as { getBoundingClientRect: () => object }).getBoundingClientRect = () => ({ left: 0, top: 100, right: 300, bottom: 250, width: 300, height: 150 });
  assert.equal(boxTapAction(c!, 150, 180), 'tap');
  assert.equal(boxTapAction(c!, 300 - PIC_CORNER + 1, 105), 'picture');
  assert.equal(boxTapAction(c!, 300 - PIC_CORNER + 1, 100 + PIC_CORNER + 1), 'tap');
  assert.equal(boxTapAction(v!, 150, 180), 'picture');
  assert.equal(boxTapAction(bare!, 150, 180), 'picture');
});

test('H4 a frame that shows a shot crop is clicked inside on the laptop, but its "Show picture" badge (and a bare frame placeholder) is the picture', () => {
  const { document } = parseHTML('<!doctype html><html><body><div data-tether-box="iframe" data-tether-pic="shot"></div><div data-tether-box="iframe"></div><div data-tether-box="video" data-tether-pic="poster"></div></body></html>');
  const [f, bare, poster] = [...document.querySelectorAll('div')] as unknown as Element[];
  for (const el of [f, bare, poster]) (el as unknown as { getBoundingClientRect: () => object }).getBoundingClientRect = () => ({ left: 0, top: 100, right: 400, bottom: 800, width: 400, height: 700 });
  assert.equal(boxTapAction(f!, 200, 400), 'tap');
  assert.equal(boxTapAction(f!, 400 - FRAME_BADGE.w + 2, 104), 'picture');
  assert.equal(boxTapAction(f!, 400 - FRAME_BADGE.w + 2, 100 + FRAME_BADGE.h + 2), 'tap');
  assert.equal(boxTapAction(bare!, 200, 400), 'picture');
  assert.equal(boxTapAction(poster!, 200, 400), 'picture', 'a poster: the picture, as a video still');
});
