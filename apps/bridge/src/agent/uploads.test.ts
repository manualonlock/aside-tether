import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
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

test('two names that differ only in Unicode normalization (NFC/NFD) get two files, both kept', async (t) => {
  const store = new UploadStore();
  const session = mkdtempSync(join(tmpdir(), 'tether-upload-session-'));
  t.after(() => {
    store.clear();
    rmSync(session, { recursive: true, force: true });
  });
  const nfc = 'Résumé.pdf'.normalize('NFC');
  const nfd = 'Résumé.pdf'.normalize('NFD');
  assert.equal(safeFileName(nfd), nfc, 'a staged name is NFC');
  const a = await store.put(nfc, 'application/pdf', body('AAAA first'));
  const b = await store.put(nfd, 'application/pdf', body('BBBB second'));
  const staged = store.resolve([a.id, b.id]);
  const out = store.deliver(staged, store.plan(staged, takenIn(session)), session);
  assert.deepEqual(out.map((f) => f.name), [nfc, 'Résumé (2).pdf'.normalize('NFC')]);
  assert.equal(readFileSync(out[0]!.abs!, 'utf8'), 'AAAA first');
  assert.equal(readFileSync(out[1]!.abs!, 'utf8'), 'BBBB second');
  const planned = store.plan(
    [{ ...staged[0]!, name: nfc }, { ...staged[1]!, name: nfd }],
    () => false,
  );
  assert.notEqual(planned[1]!.name.normalize('NFC'), planned[0]!.name.normalize('NFC'), 'plan compares names in one normal form');
});

test('the staging cap counts bytes of uploads still streaming: concurrent uploads past it get 507 and leave nothing behind', async (t) => {
  const cap = 1000;
  const store = new UploadStore({ maxStagedBytes: cap });
  t.after(() => store.clear());
  const gates = [0, 1, 2].map(() => new PassThrough());
  const puts = gates.map((g, i) => store.put(`f${i}.bin`, 'application/octet-stream', g).then(
    (info) => ({ ok: true as const, info }),
    (e: { status?: number }) => ({ ok: false as const, status: e.status }),
  ));
  // A chunk counts against the cap once the store has read it off the stream; wait for exactly that
  // (or for the stream to be torn down by a refusal) instead of a fixed sleep.
  const consumed = async (g: PassThrough) => {
    for (let i = 0; i < 1000 && !g.destroyed && (g.readableLength > 0 || g.writableLength > 0); i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(g.destroyed || (g.readableLength === 0 && g.writableLength === 0), 'the store read the chunk');
    await new Promise((r) => setImmediate(r));
  };
  // Every stream sends 200 bytes, then another 200: 1200 bytes in flight against a 1000-byte cap.
  for (const g of gates) g.write(Buffer.alloc(200, 1));
  for (const g of gates) await consumed(g);
  for (const g of gates) {
    g.write(Buffer.alloc(200, 2));
    await consumed(g);
  }
  for (const g of gates) g.end();
  const results = await Promise.all(puts);
  const ok = results.filter((r) => r.ok);
  const refused = results.filter((r) => !r.ok);
  assert.ok(refused.length >= 1, 'at least one upload is refused');
  for (const r of refused) assert.equal(r.status, 507);
  const total = ok.reduce((n, r) => n + (r.ok ? r.info.size : 0), 0);
  assert.ok(total <= cap, `staged ${total} bytes, cap ${cap}`);
  const dir = (store as unknown as { dir: string }).dir;
  assert.equal(readdirSync(dir).length, ok.length, 'a refused upload leaves no partial file');
  // Once the refused bytes are released, an upload that fits is taken.
  const room = cap - total;
  if (room > 0) await store.put('fits.bin', 'application/octet-stream', body(Buffer.alloc(room, 3)));
  await assert.rejects(store.put('over.bin', 'application/octet-stream', body('x')), { status: 507 });
});

test('the staging cap also stops a single body without a length that would pass it', async (t) => {
  const store = new UploadStore({ maxStagedBytes: 1000 });
  t.after(() => store.clear());
  await store.put('a.bin', 'application/octet-stream', body(Buffer.alloc(800)));
  await assert.rejects(store.put('b.bin', 'application/octet-stream', body(Buffer.alloc(400))), { status: 507 });
  await store.put('c.bin', 'application/octet-stream', body(Buffer.alloc(200)));
});

test('names APFS folds together (ligatures, ß, final sigma, case) get distinct files, every byte kept (B-071)', async (t) => {
  const store = new UploadStore();
  const session = mkdtempSync(join(tmpdir(), 'tether-upload-session-'));
  t.after(() => {
    store.clear();
    rmSync(session, { recursive: true, force: true });
  });
  const names = ['ﬁle.txt', 'file.txt', 'straße.txt', 'STRASSE.txt', 'ẞ.txt', 'ss.txt', 'λόγος.txt', 'ΛΌΓΟΣ.txt', 'Å.txt', 'å.txt'];
  const infos = [];
  for (const [i, n] of names.entries()) infos.push(await store.put(n, 'text/plain', body(`bytes ${i}`)));
  const staged = store.resolve(infos.map((i) => i.id));
  const out = store.deliver(staged, store.plan(staged, takenIn(session)), session);
  assert.equal(out.length, names.length, 'every file attached');
  assert.equal(new Set(out.map((f) => f.name)).size, names.length, 'distinct names');
  assert.deepEqual(out.map((f) => f.name).slice(0, 4), ['ﬁle.txt', 'file (2).txt', 'straße.txt', 'STRASSE (2).txt']);
  assert.equal(readdirSync(join(session, 'attachments')).length, names.length, 'one file on disk per upload');
  out.forEach((f, i) => assert.equal(readFileSync(f.abs!, 'utf8'), `bytes ${i}`));
});

test('a copy error on one file leaves the other files of the message attached (B-071)', async (t) => {
  const store = new UploadStore();
  const session = mkdtempSync(join(tmpdir(), 'tether-upload-session-'));
  t.after(() => {
    store.clear();
    rmSync(session, { recursive: true, force: true });
  });
  const a = await store.put('a.txt', 'text/plain', body('A'));
  const b = await store.put('b.txt', 'text/plain', body('B'));
  const c = await store.put('c.txt', 'text/plain', body('C'));
  const staged = store.resolve([a.id, b.id, c.id]);
  const planned = store.plan(staged, takenIn(session));
  mkdirSync(join(session, 'attachments'));
  writeFileSync(join(session, 'attachments', 'b.txt'), 'someone else');
  const { copied, failed } = store.copyEach(staged, planned, session);
  assert.deepEqual(copied.map((f) => f.name), ['a.txt', 'c.txt']);
  assert.deepEqual(failed.map((f) => f.planned.name), ['b.txt']);
  assert.match(failed[0]!.error.message, /EEXIST/);
  assert.equal(readFileSync(join(session, 'attachments', 'a.txt'), 'utf8'), 'A');
  assert.equal(readFileSync(join(session, 'attachments', 'b.txt'), 'utf8'), 'someone else', 'an existing file is never replaced');
  assert.equal(readFileSync(join(session, 'attachments', 'c.txt'), 'utf8'), 'C');
});
