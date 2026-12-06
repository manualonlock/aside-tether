import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RawDom } from './driver.ts';
import { tetherPageFetchJob, type PageFetched } from './dom-helper.ts';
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
  // The queue is idle (startStream's tab refresh done): the first request must not leave alone.
  await waitFor(t, () => !(driver as unknown as { queue: { busy: boolean } }).queue.busy, 'an idle queue', 2000);
  const before = fake.count('call Fetch page resource');
  const ms = await timed(() => Promise.all([1, 2, 3, 4].map((i) => driver.fetchResource(`https://cdn.test/${i}.css?ms=500`).then((r) => assert.equal(r?.body.toString(), 'body{}')))));
  assert.ok(ms < 1200, `four browser fetches took ${ms} ms`);
  assert.equal(fake.count('call Fetch page resource') - before, 1);
});

const key = (driver: ReplDriver) => driver.input({ type: 'key', key: 'Enter', modifiers: 0 });

test('P-html-repl a navigation after a page fetch started keeps collects short; once it commits the job ends as "page navigated"', { timeout: 12000 }, async (t) => {
  const { fake, driver } = await setup(t);
  const url = 'https://a.test/nav.png?ms=3000';
  const got = driver.fetchInPage(url).then(() => null, (e: Error) => e);
  await waitFor(t, () => fake.count('page fetch ' + url) === 1, 'the fetch started', 1000);
  fake.command('nav-uncommitted');
  await driver.listTabs();
  await Promise.race([driver.navigate('goto', 'https://silent.test/'), sleep(2500)]);
  // Collects keep running while the navigation is pending: an input queued meanwhile is not held up.
  for (let i = 0; i < 6; i++) {
    await sleep(120);
    const keyMs = await timed(() => key(driver));
    assert.ok(keyMs < 300, `key #${i + 1} during the pending navigation took ${keyMs} ms`);
  }
  const t0 = performance.now();
  fake.command('nav-commit');
  const err = await got;
  assert.match(err?.message ?? 'no error', /page navigated/);
  assert.ok(performance.now() - t0 < 1500, 'the lost job ends at the next collect, not at its deadline');
  // Not remembered as a URL that does not answer.
  const again = await driver.fetchInPage(url.replace('3000', '10'));
  assert.equal(again?.status, 200);
  assert.equal((driver as unknown as { pageJobs: Map<number, unknown> }).pageJobs.size, 0);
});

test('P-html-repl a page that stops answering during a page fetch costs inputs a short wait at most', { timeout: 12000 }, async (t) => {
  const { fake, driver } = await setup(t);
  const url = 'https://a.test/hang.png?ms=3000';
  const got = driver.fetchInPage(url).catch(() => {});
  await waitFor(t, () => fake.count('page fetch ' + url) === 1, 'the fetch started', 1000);
  fake.command('dom-hang');
  await sleep(100);
  let worst = 0;
  for (let i = 0; i < 10; i++) {
    await sleep(150);
    worst = Math.max(worst, await timed(() => key(driver)));
  }
  assert.ok(worst < 700, `an input behind a collect of a page that does not answer took ${worst} ms`);
  void got;
});

// The in-page helper itself (as injected with toString()): a fake window, fetch and FileReader.
function pageWindow(t: TestContext) {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, fetch: g.fetch, FileReader: g.FileReader };
  const win: { __tetherFetchJobs?: Map<unknown, unknown> } = {};
  class FakeReader {
    result: string | null = null;
    error = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(b: Blob) {
      void b.arrayBuffer().then((ab) => {
        this.result = 'data:text/plain;base64,' + Buffer.from(ab).toString('base64');
        this.onload?.();
      });
    }
  }
  Object.assign(g, { window: win, FileReader: FakeReader, fetch: async (url: string) => new Response('body of ' + url) });
  t.after(() => Object.assign(g, saved));
  return win;
}
const collect = (owner: string, ids: number[], drop: number[] = []) => tetherPageFetchJob({ op: 'collect', ids, drop, owner }) as { id: number; res: PageFetched }[];
const bodyOf = (res: PageFetched | undefined) => (res && 'b64' in res ? Buffer.from(res.b64, 'base64').toString() : JSON.stringify(res));

test('P-html-repl page helper: two bridges on one tab with the same job id each get their own body; a drop frees only its own', async (t) => {
  pageWindow(t);
  assert.equal(tetherPageFetchJob({ op: 'start', id: 1, url: 'https://a.test/a', max: 1e6, ms: 2000, owner: 'A' }), 'ok');
  assert.equal(tetherPageFetchJob({ op: 'start', id: 1, url: 'https://a.test/b', max: 1e6, ms: 2000, owner: 'B' }), 'ok');
  assert.equal(tetherPageFetchJob({ op: 'start', id: 2, url: 'https://a.test/a2', max: 1e6, ms: 2000, owner: 'A' }), 'ok');
  await sleep(30);
  // B drops its job 2 (it has none): A's job 2 stays.
  const b = collect('B', [1], [2]);
  assert.deepEqual(b.map((it) => [it.id, bodyOf(it.res)]), [[1, 'body of https://a.test/b']]);
  const a = collect('A', [1, 2]);
  assert.deepEqual(a.map((it) => [it.id, bodyOf(it.res)]), [[1, 'body of https://a.test/a'], [2, 'body of https://a.test/a2']]);
});

test('P-html-repl page helper: a job nobody collects is released on its own, without another helper call', async (t) => {
  const win = pageWindow(t);
  assert.equal(tetherPageFetchJob({ op: 'start', id: 1, url: 'https://a.test/x', max: 1e6, ms: 2000, owner: 'A', keep: 60 }), 'ok');
  await sleep(20);
  assert.equal(win.__tetherFetchJobs?.size, 1, 'kept until collected');
  await sleep(120);
  assert.equal(win.__tetherFetchJobs?.size, 0, 'released by the page itself');
});

test('P-html-repl page helper: a job the page does not know (it navigated or reloaded) is answered as an error', (t) => {
  pageWindow(t);
  assert.deepEqual(collect('A', [7]), [{ id: 7, res: { err: 'page navigated' } }]);
});
