import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { MAX_UPLOAD_BYTES, UploadStore, safeFileName, takenIn } from './uploads.ts';

const body = (s: string | Buffer) => Readable.from([Buffer.from(s)]);

test('safeFileName keeps a plain name and strips folders, control characters and leading dots', () => {
  assert.equal(safeFileName('Lesson 5 Leadership.pdf'), 'Lesson 5 Leadership.pdf');
  assert.equal(safeFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeFileName('.env'), 'env');
  assert.equal(safeFileName('a\u0000b\nc:d.txt'), 'abcd.txt');
  assert.equal(safeFileName(''), 'file');
  const long = safeFileName('x'.repeat(300) + '.pdf');
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('.pdf'));
});

test('an upload is staged, then copied into the session attachments folder and forgotten', async (t) => {
  const store = new UploadStore();
  const session = mkdtempSync(join(tmpdir(), 'tether-upload-session-'));
  t.after(() => {
    store.clear();
    rmSync(session, { recursive: true, force: true });
  });
  const info = await store.put('notes.txt', 'text/plain; charset=utf-8', body('hello'));
  assert.equal(info.name, 'notes.txt');
  assert.equal(info.size, 5);
  assert.equal(info.mime, 'text/plain');
  const staged = store.resolve([info.id]);
  const out = store.deliver(staged, store.plan(staged, takenIn(session)), session);
  assert.equal(out[0]!.rel, './attachments/notes.txt');
  assert.equal(out[0]!.abs, join(session, 'attachments', 'notes.txt'));
  assert.equal(readFileSync(out[0]!.abs!, 'utf8'), 'hello');
  assert.throws(() => store.resolve([info.id]), { status: 410 }, 'a delivered upload cannot be sent twice');
});

test('names never overwrite a file already in attachments or another file of the same message', async (t) => {
  const store = new UploadStore();
  const session = mkdtempSync(join(tmpdir(), 'tether-upload-session-'));
  t.after(() => {
    store.clear();
    rmSync(session, { recursive: true, force: true });
  });
  mkdirSync(join(session, 'attachments'));
  writeFileSync(join(session, 'attachments', 'image.png'), 'old');
  const a = await store.put('image.png', 'image/png', body('a'));
  const b = await store.put('image.png', 'image/png', body('b'));
  const staged = store.resolve([a.id, b.id]);
  const out = store.deliver(staged, store.plan(staged, takenIn(session)), session);
  assert.deepEqual(out.map((f) => f.name), ['image (2).png', 'image (3).png']);
  assert.equal(readFileSync(join(session, 'attachments', 'image.png'), 'utf8'), 'old');
});

test('oversized, empty and unknown uploads are refused', async (t) => {
  const store = new UploadStore();
  t.after(() => store.clear());
  await assert.rejects(store.put('big.bin', 'application/octet-stream', body('x'), MAX_UPLOAD_BYTES + 1), { status: 413 });
  const huge = Readable.from((function* () {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i <= MAX_UPLOAD_BYTES / chunk.length; i++) yield chunk;
  })());
  await assert.rejects(store.put('big.bin', 'application/octet-stream', huge), { status: 413 }, 'a body without a length is cut off too');
  await assert.rejects(store.put('empty.txt', 'text/plain', body('')), { status: 400 });
  assert.throws(() => store.resolve(['not-an-id']), { status: 400 });
  assert.throws(() => store.resolve(['00000000-0000-0000-0000-000000000000']), { status: 410 });
  assert.throws(() => store.resolve(new Array(11).fill('00000000-0000-0000-0000-000000000000')), { status: 400 });
  assert.deepEqual(store.resolve(undefined), []);
});

test('unused uploads expire after an hour and a dropped one is deleted', async (t) => {
  let now = 1_000_000;
  const store = new UploadStore({ now: () => now });
  t.after(() => store.clear());
  const old = await store.put('a.txt', 'text/plain', body('a'));
  const kept = await store.put('b.txt', 'text/plain', body('b'));
  const path = store.resolve([kept.id])[0]!.path;
  store.drop(kept.id);
  assert.equal(existsSync(path), false);
  now += 61 * 60_000;
  assert.throws(() => store.resolve([old.id]), { status: 410 });
});
