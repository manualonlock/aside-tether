import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RawDom } from './driver.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

// P-html-repl (B-103 B-104 B-106): /res through the page's own fetch runs in the page, beside DOM takes
// and taps, instead of holding the one REPL channel for the whole download.

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };
const tap = (driver: ReplDriver, x: number, y: number) =>
  driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x, y }] }).then(() => driver.input({ type: 'touch', phase: 'end', points: [{ id: 1, x, y }] }));

async function setup(t: TestContext) {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, dom: true, closeCleanupMs: 200 });
  const doms: RawDom[] = [];
  driver.on('dom', (d) => doms.push(d));
  t.after(async () => {
    driver.setDomDemand(false);
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream(stream);
  return { fake, driver, doms };
}

async function timed(run: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await run();
  return Math.round(performance.now() - t0);
}

test('P-html-repl a 2 s page fetch in flight does not hold up a DOM take', { timeout: 8000 }, async (t) => {
  const { fake, driver, doms } = await setup(t);
  driver.setDomDemand(true);
  await waitFor(t, () => doms.length === 1, 'first snapshot', 2000);
  const got = driver.fetchInPage('https://a.test/img.png?ms=2000');
  await waitFor(t, () => fake.count('page fetch https://a.test/img.png?ms=2000') === 1, 'the fetch started', 1000);
  fake.command('dom-mutate');
  const takeMs = await timed(() => waitFor(t, () => doms.length === 2, 'a patch while the fetch runs', 3000));
  assert.ok(takeMs < 300, `the take behind the fetch took ${takeMs} ms`);
  const res = await got;
  assert.equal(res?.status, 200);
  assert.equal(res?.body.toString(), 'img');
});

test('P-html-repl four 500 ms page fetches run side by side', { timeout: 8000 }, async (t) => {
  const { driver } = await setup(t);
  const ms = await timed(() => Promise.all([1, 2, 3, 4].map((i) => driver.fetchInPage(`https://a.test/${i}.png?ms=500`).then((r) => assert.equal(r?.status, 200)))));
  assert.ok(ms < 1200, `four fetches took ${ms} ms`);
});

test('P-html-repl a 5 s page fetch is served; a 9 s one times out and nothing is left behind', { timeout: 20000 }, async (t) => {
  const { fake, driver } = await setup(t);
  const slow = await driver.fetchInPage('https://a.test/slow.png?ms=5000');
  assert.equal(slow?.status, 200);
  const err = await driver.fetchInPage('https://a.test/never.png?ms=9000').then(() => null, (e: Error) => e);
  assert.match(err?.message ?? 'no error', /timed out/);
  await assert.rejects(driver.fetchInPage('https://a.test/never.png?ms=9000'), /did not answer/);
  // The page's job and the bridge's wait are both gone.
  await waitFor(t, () => fake.lines().filter((l) => l.startsWith('page jobs a ')).at(-1) === 'page jobs a 0', 'the page forgot the job', 2000);
  assert.equal((driver as unknown as { pageJobs: Map<number, unknown> }).pageJobs.size, 0);
});

test('P-html-repl a tap is answered at once while page fetches are in flight', { timeout: 8000 }, async (t) => {
  const { driver } = await setup(t);
  const got = Promise.all([1, 2].map((i) => driver.fetchInPage(`https://a.test/t${i}.png?ms=2000`)));
  await sleep(100);
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 300, `a tap while fetching took ${tapMs} ms`);
  for (const r of await got) assert.equal(r?.status, 200);
});

test('P-html-repl four 500 ms browser fetches asked together are answered together, in one REPL call', { timeout: 8000 }, async (t) => {
  const { fake, driver } = await setup(t);
  const before = fake.count('call Fetch page resource');
  const ms = await timed(() => Promise.all([1, 2, 3, 4].map((i) => driver.fetchResource(`https://cdn.test/${i}.css?ms=500`).then((r) => assert.equal(r?.body.toString(), 'body{}')))));
  assert.ok(ms < 1200, `four browser fetches took ${ms} ms`);
  assert.equal(fake.count('call Fetch page resource') - before, 1);
});
