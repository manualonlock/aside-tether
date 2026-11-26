import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { DialogInfo } from '@beside/protocol';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import { ReplDriver } from './repl-driver.ts';

const stream = { tabId: 'a', viewport, quality: 60, maxFps: 15 };

function setup(t: TestContext) {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15 });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  return { fake, driver };
}

test('restores the helper and current stream before retrying a tab call', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('reset');
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
  assert.equal(fake.count('call Beside bridge setup'), 2);
  assert.equal(fake.count('call Attach tab for Beside'), 2);
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'the recovered stream should capture the original tab');
});

test('emits down once after failed REPL recovery and bootstraps on reconnect', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const losses: Error[] = [];
  driver.on('down', (error) => losses.push(error));
  await driver.connect();
  fake.command('brick');
  await assert.rejects(driver.listTabs());
  await waitFor(t, () => losses.length > 0, 'failed recovery should emit down');
  await driver.connect();
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
  assert.equal(losses.length, 1);
  assert.equal(fake.count('call Beside bridge setup'), 3);
});

test('retries only once if the helper disappears again after setup', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  let losses = 0;
  driver.on('down', () => losses++);
  await driver.connect();
  fake.command('repeat-reset');
  await assert.rejects(driver.listTabs(), /__beside/);
  assert.equal(fake.count('call List tabs'), 2);
  assert.equal(fake.count('call Beside bridge setup'), 2);
  assert.equal(losses, 1);
});

test('registers only one dialog listener after switching away and reattaching', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  await driver.startStream({ ...stream, tabId: 'b' });
  await driver.startStream(stream);
  fake.command('dialog');
  await driver.listTabs();
  assert.equal(fake.count('listeners 1'), 1);
  assert.equal(fake.count('listeners 2'), 0);
});

test('restoring the helper does not duplicate listeners on a surviving page', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('delete-helper');
  await driver.listTabs();
  fake.command('dialog');
  await driver.listTabs();
  assert.equal(fake.count('listeners 1'), 1);
  assert.equal(fake.count('listeners 2'), 0);
});

test('polls through a pending dialog on reattach and resumes pictures after the answer', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const dialogs: DialogInfo[] = [];
  driver.on('dialog', (dialog) => dialogs.push(dialog));
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dialog');
  await driver.listTabs();
  await driver.startStream({ ...stream, tabId: 'b' });
  await driver.startStream(stream);
  driver.setFrameDemand(true);
  await waitFor(t, () => dialogs.length > 0 && fake.count('call Frame') >= 2, 'frame polling should continue and report the dialog');
  assert.equal(dialogs.length, 1);
  assert.equal(fake.count('reload a'), 0);
  assert.equal(fake.count('picture a'), 0);
  await driver.respondDialog(dialogs[0]!.id, false);
  await waitFor(t, () => fake.count('picture a') > 0, 'capture should resume after dismissing the dialog');
});

test('a dialog raised during capture is reported without reloading the page', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const dialogs: DialogInfo[] = [];
  driver.on('dialog', (dialog) => dialogs.push(dialog));
  await driver.connect();
  await driver.startStream(stream);
  fake.command('dialog-on-shot');
  driver.setFrameDemand(true);
  await waitFor(t, () => dialogs.length > 0, 'a screenshot timeout caused by a dialog should report it');
  assert.equal(fake.count('reload a'), 0);
  await driver.respondDialog(dialogs[0]!.id, true);
  await waitFor(t, () => fake.count('picture a') > 0, 'capture should resume after accepting the dialog');
});

test('page state reports real back/forward history instead of always claiming it', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const pages: { tabId: string; canGoBack: boolean; canGoForward: boolean }[] = [];
  driver.on('page', (page) => pages.push(page));
  await driver.connect();
  await driver.startStream(stream);
  assert.deepEqual(pages.at(-1), { tabId: 'a', url: 'https://a.test', title: 'a', loading: false, canGoBack: false, canGoForward: false });
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') > 0, 'the stream should capture a frame');
  assert.ok(pages.every((page) => !page.canGoBack), 'a fresh tab never reports Back history');
  await driver.startStream({ ...stream, tabId: 'b' });
  assert.deepEqual(pages.at(-1), { tabId: 'b', url: 'https://b.test', title: 'b', loading: false, canGoBack: true, canGoForward: true });
});
