import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Depacketizer, H264Encoder, jpegSize, parseRtp, type EncodedUnit, type RtpPacket } from './h264-encoder.ts';
import { alive, nalTypes, needsFfmpeg, probeSize, testJpegs } from './h264-testkit.ts';

function encoder(t: TestContext) {
  const units: EncodedUnit<number>[] = [];
  const enc = new H264Encoder<number>({ onUnit: (u) => units.push(u) });
  t.after(() => enc.stop());
  return { enc, units };
}

async function until(t: TestContext, cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < end, what);
    await sleep(10, undefined, { signal: t.signal });
  }
}

test('reads the pixel size from a JPEG', { skip: needsFfmpeg.skip }, () => {
  assert.deepEqual(jpegSize(testJpegs(78, 140, 1)[0]!), { width: 78, height: 140 });
  assert.equal(jpegSize(Buffer.from('not a jpeg')), null);
});

test('encodes each JPEG into one access unit, keyframe with SPS/PPS first, meta in order', needsFfmpeg, async (t) => {
  const { enc, units } = encoder(t);
  const frames = testJpegs(320, 240, 6);
  for (const [i, f] of frames.entries()) {
    enc.push(f, i);
    await until(t, () => units.length === i + 1, `unit ${i} should come out before the next frame goes in`);
  }
  assert.deepEqual(units.map((u) => u.meta), [0, 1, 2, 3, 4, 5]);
  assert.equal(units[0]!.key, true);
  assert.equal(units[0]!.epochStart, true);
  assert.deepEqual(nalTypes(units[0]!.data).slice(0, 2), [7, 8], 'SPS and PPS in front of the IDR');
  assert.ok(nalTypes(units[0]!.data).includes(5));
  assert.ok(units.slice(1).every((u) => !u.key && !u.epochStart && u.epoch === 1));
  assert.equal(probeSize(units.map((u) => u.data)), '320,240');
});

test('a size change restarts the encoder: a new epoch at the new size, starting with a keyframe', needsFfmpeg, async (t) => {
  const { enc, units } = encoder(t);
  const [a1, a2] = testJpegs(320, 240, 2);
  const [b1, b2] = testJpegs(240, 320, 2);
  enc.push(a1!, 1);
  await until(t, () => units.length === 1, 'first unit');
  const firstPid = enc.pid;
  enc.push(a2!, 2);
  await until(t, () => units.length === 2, 'second unit');
  enc.push(b1!, 3);
  assert.notEqual(enc.pid, firstPid);
  await until(t, () => !alive(firstPid), 'the old ffmpeg exits');
  await until(t, () => units.length === 3, 'first unit after the resize');
  enc.push(b2!, 4);
  await until(t, () => units.length === 4, 'second unit after the resize');
  const after = units.slice(2);
  assert.deepEqual(after.map((u) => [u.meta, u.epoch, u.key, u.epochStart]), [[3, 2, true, true], [4, 2, false, false]]);
  assert.deepEqual(after[0]!.size, { width: 240, height: 320 });
  assert.equal(probeSize(after.map((u) => u.data)), '240,320');
});

test('a keyframe request restarts at the same size; stop leaves no ffmpeg behind', needsFfmpeg, async (t) => {
  const { enc, units } = encoder(t);
  const frames = testJpegs(160, 120, 3);
  enc.push(frames[0]!, 0);
  await until(t, () => units.length === 1, 'first unit');
  enc.requestKeyframe();
  enc.push(frames[1]!, 1);
  await until(t, () => units.length === 2, 'unit after the request');
  assert.deepEqual([units[1]!.key, units[1]!.epochStart, units[1]!.epoch], [true, true, 2]);
  enc.requestKeyframe(true); // throttled: the last restart was just now
  enc.push(frames[2]!, 2);
  await until(t, () => units.length === 3, 'third unit');
  assert.equal(units[2]!.key, false, 'no second restart within minKeyGapMs');
  const pid = enc.pid;
  assert.ok(alive(pid));
  await enc.stop();
  assert.equal(enc.running, false);
  assert.equal(alive(pid), false);
});

test('latest-wins in front of ffmpeg: a burst keeps at most 2 inside plus the newest waiting', needsFfmpeg, async (t) => {
  const { enc, units } = encoder(t);
  const frames = testJpegs(160, 120, 6);
  frames.forEach((f, i) => enc.push(f, i));
  await until(t, () => units.at(-1)?.meta === 5, 'the newest frame comes out');
  assert.deepEqual(units.map((u) => u.meta), [0, 1, 5]);
  assert.equal(enc.dropped, 3);
});

// ---------------------------------------------------------------- depacketizer (no ffmpeg)

function rtp(seq: number, payload: number[], marker = false, ts = 1000): RtpPacket {
  const b = Buffer.alloc(12 + payload.length);
  b[0] = 0x80;
  b[1] = (marker ? 0x80 : 0) | 96;
  b.writeUInt16BE(seq, 2);
  b.writeUInt32BE(ts, 4);
  Buffer.from(payload).copy(b, 12);
  return parseRtp(b)!;
}

test('depacketizes single NAL, STAP-A and FU-A packets into one Annex B access unit', () => {
  const d = new Depacketizer();
  const sps = [0x67, 1, 2];
  const pps = [0x68, 3];
  assert.equal(d.push(rtp(10, [0x18, 0, sps.length, ...sps, 0, pps.length, ...pps])), null); // STAP-A
  assert.equal(d.push(rtp(11, [0x7c, 0x85, 0xaa, 0xbb])), null); // FU-A start, IDR (type 5)
  assert.equal(d.push(rtp(12, [0x7c, 0x05, 0xcc])), null); // FU-A middle
  const au = d.push(rtp(13, [0x7c, 0x45, 0xdd], true)); // FU-A end + marker
  assert.ok(au && au !== 'lost');
  assert.equal(au.key, true);
  assert.deepEqual([...au.data], [0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps, 0, 0, 0, 1, 0x65, 0xaa, 0xbb, 0xcc, 0xdd]);
  const delta = d.push(rtp(14, [0x41, 9, 9], true, 4000)); // single NAL, non-IDR slice
  assert.deepEqual(delta, { data: Buffer.from([0, 0, 0, 1, 0x41, 9, 9]), key: false });
});

test('a missing RTP packet drops the access unit in progress', () => {
  const d = new Depacketizer();
  assert.equal(d.push(rtp(1, [0x7c, 0x85, 1])), null);
  assert.equal(d.push(rtp(3, [0x7c, 0x45, 3], true)), 'lost');
  const next = d.push(rtp(4, [0x41, 7], true, 2000));
  assert.deepEqual(next, { data: Buffer.from([0, 0, 0, 1, 0x41, 7]), key: false });
});

/** A JPEG header with just its size (SOF0); enough for `push`, never decoded. */
function fakeJpeg(width: number, height: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
}

test('an encoder that cannot start is restarted with backoff, not on every frame, and reports failing until a unit comes out', async (t) => {
  const logs: string[] = [];
  const failing: boolean[] = [];
  const enc = new H264Encoder<number>({
    onUnit: () => {},
    ffmpeg: '/nonexistent/aside-tether-test/ffmpeg',
    log: (m) => logs.push(m),
    onFailing: (f) => failing.push(f),
  });
  t.after(() => enc.stop());
  const jpeg = fakeJpeg(64, 96);
  // ~15 frames a second for 1.5 s, as REPL frames come in.
  const end = Date.now() + 1500;
  for (let i = 0; Date.now() < end; i++) {
    enc.push(jpeg, i);
    await sleep(66, undefined, { signal: t.signal });
  }
  const epochs = logs.filter((l) => /encoder epoch/.test(l)).length;
  assert.ok(epochs <= 5, `${epochs} encoder starts in 1.5 s (was one per frame)`);
  assert.ok(epochs >= 2, 'it does try again');
  assert.equal(enc.failing, true, 'repeated start failures mark the encoder as failing');
  assert.deepEqual(failing, [true], 'one notice, not one per restart');
});

/** An "ffmpeg" that takes every frame and never answers, without exiting (a hung encoder). */
function hungFfmpeg(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tether-hung-ffmpeg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'ffmpeg');
  writeFileSync(bin, '#!/bin/sh\nexec cat > /dev/null\n');
  chmodSync(bin, 0o755);
  return bin;
}

test('B-079 an encoder that takes frames but never answers is killed and restarted, and reports failing', async (t) => {
  const logs: string[] = [];
  const failing: boolean[] = [];
  const enc = new H264Encoder<number>({
    onUnit: () => {},
    ffmpeg: hungFfmpeg(t),
    stallMs: 300,
    log: (m) => logs.push(m),
    onFailing: (f) => failing.push(f),
  });
  t.after(() => enc.stop());
  const jpeg = fakeJpeg(64, 96);
  enc.push(jpeg, 0);
  await until(t, () => enc.pid !== undefined, 'the stub starts');
  const first = enc.pid;
  // ~15 frames a second, as REPL frames come in: ffmpeg's two slots fill up and nothing comes out.
  const end = Date.now() + 2500;
  for (let i = 1; Date.now() < end; i++) {
    enc.push(jpeg, i);
    await sleep(66, undefined, { signal: t.signal });
  }
  assert.ok(logs.some((l) => /stopped answering/.test(l)), `the stall is noticed: ${logs.join(' | ')}`);
  assert.equal(alive(first), false, 'the hung process is killed');
  const epochs = logs.filter((l) => /encoder epoch/.test(l)).length;
  assert.ok(epochs >= 2, `a new encoder is started (${epochs} epochs)`);
  assert.equal(enc.failing, true, 'stalls in a row mark the encoder as failing, so viewers get JPEG');
  assert.deepEqual(failing, [true]);
});

test('B-079 a working encoder on a page that stops changing is not restarted', needsFfmpeg, async (t) => {
  const logs: string[] = [];
  const units: EncodedUnit<number>[] = [];
  const enc = new H264Encoder<number>({ onUnit: (u) => units.push(u), stallMs: 1500, log: (m) => logs.push(m) });
  t.after(() => enc.stop());
  for (const [i, f] of testJpegs(160, 120, 4).entries()) {
    enc.push(f, i);
    await until(t, () => units.length > i, `unit ${i}`);
  }
  await sleep(2000, undefined, { signal: t.signal }); // a static page: nothing pushed, nothing in flight
  assert.equal(enc.inside, 0);
  assert.equal(logs.filter((l) => /encoder epoch/.test(l)).length, 1, logs.join(' | '));
  assert.ok(!logs.some((l) => /stopped answering/.test(l)));
  assert.equal(enc.failing, false);
});

/** An "ffmpeg" that sends the first RTP packet of a frame (no marker) and then hangs mid-frame. */
function hungMidFrameFfmpeg(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tether-hung-ffmpeg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'ffmpeg');
  writeFileSync(
    bin,
    `#!${process.execPath}
const sock = require('node:dgram').createSocket('udp4');
const port = Number(/rtp:\\/\\/127\\.0\\.0\\.1:(\\d+)/.exec(process.argv.join(' '))[1]);
let sent = false;
process.stdin.on('data', () => {
  if (sent) return;
  sent = true;
  sock.send(Buffer.from([0x80, 96, 0, 1, 0, 0, 3, 232, 0, 0, 0, 1, 0x65, 0x88]), port, '127.0.0.1');
});
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test('B-079 a stalled encoder holds no frames: a queued frame is dropped with it, so the next push is not held back', async (t) => {
  const logs: string[] = [];
  const enc = new H264Encoder<number>({ onUnit: () => {}, ffmpeg: hungFfmpeg(t), stallMs: 300, log: (m) => logs.push(m) });
  t.after(() => enc.stop());
  const jpeg = fakeJpeg(64, 96);
  for (let i = 0; i < 3; i++) enc.push(jpeg, i); // two in ffmpeg, one waiting
  assert.equal(enc.inside, 3);
  await until(t, () => logs.some((l) => /stopped answering/.test(l)), 'the stall is noticed');
  assert.equal(enc.inside, 0, 'nothing is in flight in a killed encoder');
});

test('B-079 an encoder that hangs halfway through a frame holds no frames once it is killed', async (t) => {
  const logs: string[] = [];
  const enc = new H264Encoder<number>({ onUnit: () => {}, ffmpeg: hungMidFrameFfmpeg(t), stallMs: 300, log: (m) => logs.push(m) });
  t.after(() => enc.stop());
  const jpeg = fakeJpeg(64, 96);
  enc.push(jpeg, 0);
  enc.push(jpeg, 1);
  await until(t, () => logs.some((l) => /stopped answering/.test(l)), 'the stall is noticed');
  assert.equal(enc.inside, 0, 'the frame being reassembled went with the killed encoder');
});

test('B-079 an encoder that stalled into failing goes back to H.264 once ffmpeg answers again', needsFfmpeg, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-flaky-ffmpeg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hang = join(dir, 'hang');
  writeFileSync(hang, '');
  const bin = join(dir, 'ffmpeg');
  writeFileSync(bin, `#!/bin/sh\nif [ -e '${hang}' ]; then exec cat > /dev/null; fi\nexec ffmpeg "$@"\n`);
  chmodSync(bin, 0o755);
  const failing: boolean[] = [];
  const units: EncodedUnit<number>[] = [];
  const enc = new H264Encoder<number>({ onUnit: (u) => units.push(u), ffmpeg: bin, stallMs: 300, onFailing: (f) => failing.push(f) });
  t.after(() => enc.stop());
  const frames = testJpegs(160, 120, 4);
  let i = 0;
  const pushUntil = async (cond: () => boolean, what: string) => {
    const end = Date.now() + 8000;
    while (!cond()) {
      assert.ok(Date.now() < end, what);
      enc.push(frames[i % frames.length]!, i++);
      await sleep(66, undefined, { signal: t.signal });
    }
  };
  await pushUntil(() => enc.failing, 'stalls in a row mark the encoder as failing');
  rmSync(hang);
  await pushUntil(() => units.length > 0 && !enc.failing, 'a working encoder brings H.264 back');
  assert.deepEqual(failing, [true, false]);
});
