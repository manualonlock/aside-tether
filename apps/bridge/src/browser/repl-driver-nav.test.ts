import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PageState } from '@aside-tether/protocol';
import { toRequestError } from '../server/client-session.ts';
import { navFailure } from './driver.ts';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };
const tap = (driver: ReplDriver, x: number, y: number) =>
  driver.input({ type: 'touch', phase: 'start', points: [{ id: 1, x, y }] }).then(() => driver.input({ type: 'touch', phase: 'end', points: [{ id: 1, x, y }] }));

async function setup(t: TestContext) {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  const pages: PageState[] = [];
  driver.on('page', (page) => pages.push(page));
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream(stream);
  /** The streamed tab's next goto behaves as `mode` says (the fake reads it at its next call). */
  const arm = async (mode: 'nav-hang' | 'nav-unready' | 'nav-fail' | 'nav-uncommitted') => {
    fake.command(mode);
    await driver.listTabs();
  };
  return { fake, driver, pages, arm };
}

/** How long `run` takes, in ms. */
async function timed(run: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await run();
  return Math.round(performance.now() - t0);
}

test('T1 B-041/B-045 a goto that never becomes ready is answered early; tabs and taps are answered meanwhile', { timeout: 8000 }, async (t) => {
  const { fake, driver, arm } = await setup(t);
  await arm('nav-hang');
  const t0 = performance.now();
  const nav = driver.navigate('goto', 'https://slow.test/');
  nav.catch(() => {});
  await sleep(100);
  const listMs = await timed(() => driver.listTabs());
  assert.ok(listMs < 2000, `tabs.list waited ${listMs} ms behind the goto`);
  const page = await nav;
  const navMs = Math.round(performance.now() - t0);
  assert.ok(navMs < 2500, `nav answered after ${navMs} ms`);
  assert.equal(page?.url, 'https://slow.test/');
  const tapMs = await timed(() => tap(driver, 10, 20));
  assert.ok(tapMs < 500, `the tap took ${tapMs} ms`);
  assert.equal(fake.count('click a 10,20'), 1);
  await driver.input({ type: 'text', text: 'x' });
  assert.equal(fake.count('text x'), 1);
  // The goto's own late readiness error (4 s in the fake) is nobody's business any more.
  await sleep(3200);
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
});

test('T3 B-045 a readiness timeout is not an error: the page did load', { timeout: 5000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-unready');
  const page = await driver.navigate('goto', 'https://empty.test/');
  assert.equal(page?.url, 'https://empty.test/');
  assert.equal(page?.loading, false);
  assert.equal(navFailure('NavigationReadinessTimeoutError: Timed out waiting for interactive page after 30000ms', 'https://empty.test/'), null);
  assert.equal(navFailure('CDP command timeout: Page.navigate', 'https://slow.test/'), null);
  // What the REPL says of a wait it let go of when the call returned.
  assert.equal(navFailure('Operation aborted', 'https://slow.test/'), null);
});

test('T4 an early net::ERR_* failure reaches the phone as a plain message', { timeout: 5000 }, async (t) => {
  const { driver, arm } = await setup(t);
  await arm('nav-fail');
  const err = await driver.navigate('goto', 'https://nope.test/x').then(() => null, (e: Error) => e);
  assert.match(err?.message ?? 'no error', /^NAV_FAILED: Couldn't open nope\.test: name not resolved$/);
  const sent = toRequestError(err);
  assert.equal(sent.message, "Couldn't open nope.test: name not resolved");
  assert.equal(sent.code, 'internal');
  assert.equal(navFailure('net::ERR_CONNECTION_REFUSED', 'http://127.0.0.1:47109/'), "Couldn't open 127.0.0.1: connection refused");
  assert.equal(navFailure('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://self.test/', 'https://self.test/'), "Couldn't open self.test: cert authority invalid");
  assert.equal(navFailure('Cannot navigate to invalid URL', 'foo:bar'), "Couldn't open foo:bar");
});
