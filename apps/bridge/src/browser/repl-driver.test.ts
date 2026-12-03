import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DialogInfo } from '@aside-tether/protocol';
import { fakeRepl, viewport, waitFor } from './fake-repl-testkit.ts';
import type { CastFrame, CdpFrames } from './cdp-frames.ts';
import { canGoForwardFrom, ReplDriver } from './repl-driver.ts';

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

test('does not advertise page dialog support for the REPL driver', () => {
  const driver = new ReplDriver({ asideBin: 'unused', profile: null, maxFps: 15 });
  assert.equal(driver.capabilities.dialogs, false);
});

test('restores the helper and current stream before retrying a tab call', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('reset');
  assert.deepEqual((await driver.listTabs()).map((tab) => tab.id), ['a', 'b']);
  assert.equal(fake.count('call Aside Tether bridge setup'), 2);
  assert.equal(fake.count('call Attach tab for Aside Tether'), 2);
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
  assert.equal(fake.count('call Aside Tether bridge setup'), 3);
});

test('retries only once if the helper disappears again after setup', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  let losses = 0;
  driver.on('down', () => losses++);
  await driver.connect();
  fake.command('repeat-reset');
  await assert.rejects(driver.listTabs(), /__tether/);
  assert.equal(fake.count('call List tabs'), 2);
  assert.equal(fake.count('call Aside Tether bridge setup'), 2);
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

test('history is read at attach and after navigate, not on every frame of an unchanged page', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  assert.equal(fake.count('history a'), 1, 'attach reads history once');
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') >= 12, 'the stream should capture 12 frames', 2000);
  driver.setFrameDemand(false);
  const reads = fake.count('history a');
  assert.ok(reads <= 3, `12 frames of an unchanged page read history ${reads} times`);
  await driver.navigate('reload');
  assert.equal(fake.count('history a'), reads + 1, 'navigate reads history again');
});

test('a hung page costs one shared 500 ms wait for title and history, not two in a row', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  await driver.connect();
  await driver.startStream(stream);
  fake.command('hang');
  await driver.listTabs();
  const started = performance.now();
  const page = await driver.navigate('reload');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 850, `page state after navigate took ${Math.round(elapsed)} ms`);
  assert.equal(page?.canGoBack, false, 'the last history read of the same URL is kept');
});

test('a page-defined global navigation does not leave Back disabled', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const pages: { url: string; canGoBack: boolean }[] = [];
  driver.on('page', (page) => pages.push(page));
  await driver.connect();
  await driver.startStream(stream);
  assert.equal(pages.at(-1)?.canGoBack, false);
  fake.command('foreign-navigation');
  await driver.listTabs();
  driver.setFrameDemand(true);
  await waitFor(t, () => pages.some((page) => page.url === 'https://a.test/foreign'), 'the frame loop should report the new URL', 2000);
  assert.equal(pages.find((page) => page.url === 'https://a.test/foreign')?.canGoBack, true);
});

test('a failed history read after a URL change reports unknown, not the old page\'s value', { timeout: 3000 }, async (t) => {
  const { fake, driver } = setup(t);
  const pages: { url: string; canGoBack: boolean; canGoForward: boolean }[] = [];
  driver.on('page', (page) => pages.push(page));
  await driver.connect();
  await driver.startStream(stream);
  assert.equal(pages.at(-1)?.canGoBack, false);
  fake.command('navigate-eval-fails');
  await driver.listTabs();
  driver.setFrameDemand(true);
  await waitFor(t, () => pages.some((page) => page.url === 'https://a.test/next'), 'the frame loop should report the new URL', 2000);
  const next = pages.find((page) => page.url === 'https://a.test/next');
  assert.equal(next?.canGoBack, true);
  assert.equal(next?.canGoForward, true);
});

test('B-087 Forward from a history read: exact entries decide; otherwise nothing is ahead of the entry the phone\'s own goto made', () => {
  const tip = { n: 6, key: 'k6', url: 'https://f3.test/' };
  // Matched entries: the Navigation API's answer, whatever the mark says.
  assert.equal(canGoForwardFrom({ back: true, forward: true, exact: true, n: 6, key: 'k6' }, 'https://f3.test/', tip), true);
  assert.equal(canGoForwardFrom({ back: true, forward: false, exact: true, n: 6, key: 'k6' }, 'https://f3.test/', undefined), false);
  // Not matched, no goto of the phone: "more than one entry", as before.
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k6' }, 'https://f3.test/', undefined), true);
  assert.equal(canGoForwardFrom({ back: false, forward: false, n: 1 }, 'https://f3.test/', undefined), false);
  // Not matched, on the entry the phone's goto made: nothing ahead (also before its first read, and after a reload).
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k6' }, 'https://f3.test/', tip), false);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k6' }, 'https://f3.test/', {}), false);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k6' }, 'https://f3.test/?replaced', tip), false, 'the entry, not its address');
  // Back (the mark is dropped, or the page is another entry): Forward is on.
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k5' }, 'https://f2.test/', undefined), true);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 6, key: 'k5' }, 'https://f2.test/', tip), true);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 7, key: 'k6' }, 'https://f3.test/', tip), true, 'another history');
  // An entry without a key (an error page): the same length and address stand in for it.
  const errorTip = { n: 4, url: 'chrome-error://chromewebdata/' };
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 4 }, 'chrome-error://chromewebdata/', errorTip), false);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 4 }, 'https://f2.test/', errorTip), true);
  assert.equal(canGoForwardFrom({ back: true, forward: true, n: 4, key: 'k3' }, 'chrome-error://chromewebdata/', errorTip), true);
  // What the REPL helper runs is this function's own text: it must stand alone.
  const inRepl = new Function(`return (${canGoForwardFrom.toString()})`)() as typeof canGoForwardFrom;
  assert.equal(inRepl({ back: true, forward: true, n: 6, key: 'k6' }, 'https://f3.test/', tip), false);
  assert.equal(inRepl({ back: true, forward: true, n: 6, key: 'k5' }, 'https://f2.test/', tip), true);
});

test('a capture taken before a resize is dropped, not labelled with the new size', { timeout: 5000 }, async (t) => {
  const { fake, driver } = setup(t);
  const frames: { label: string; picture: string }[] = [];
  driver.on('frame', (f) => frames.push({ label: `${f.viewport.width}x${f.viewport.height}`, picture: f.data.toString().split(' ')[1]! }));
  await driver.connect();
  await driver.startStream(stream);
  driver.setFrameDemand(true);
  await waitFor(t, () => frames.length > 0, 'first frame', 2000);
  fake.command('slow-shot');
  await waitFor(t, () => fake.count('slow shot 390x700') === 1, 'a capture at the old size is in flight', 2000);
  const resized = driver.updateViewport({ ...viewport, width: 360, height: 640 });
  await resized;
  await waitFor(t, () => frames.some((f) => f.label === '360x640'), 'frames at the new size', 2000);
  driver.setFrameDemand(false);
  for (const f of frames) assert.equal(f.label, f.picture, 'every frame is labelled with the size it shows');
  assert.equal(frames.filter((f) => f.picture === '390x700').length, frames.findIndex((f) => f.label === '360x640'), 'old-size frames only before the first new one');
});

test('ReplQueue: a waiting frame runs after each scroll, so a continuous drag cannot freeze the picture', async () => {
  const { ReplQueue } = await import('./repl-driver.ts');
  const q = new ReplQueue();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let frames = 0;
  let scrolls = 0;
  let dragging = true;
  // The frame loop always has one capture waiting; each REPL call takes ~5 ms.
  const loop = (async () => {
    while (dragging) await q.frame(async () => (await sleep(5), frames++));
  })();
  // The phone sends a scroll faster than a REPL call takes, for the whole drag.
  const start = Date.now();
  while (Date.now() - start < 120) {
    void q.coalesce('scroll', async () => (await sleep(5), scrolls++), { dx: 0, dy: 1 });
    await sleep(1);
  }
  const framesDuringDrag = frames;
  dragging = false;
  await loop;
  assert.ok(scrolls >= 5, `scrolls ran: ${scrolls}`);
  assert.ok(framesDuringDrag >= 5, `frames kept coming during the drag: ${framesDuringDrag}`);
});

test('ReplQueue: other input still goes before frames', async () => {
  const { ReplQueue } = await import('./repl-driver.ts');
  const q = new ReplQueue();
  const ran: string[] = [];
  const job = (name: string) => async () => void ran.push(name);
  const a = q.frame(job('frame'));
  const b = q.input(job('tap'));
  const c = q.input(job('type'));
  await Promise.all([a, b, c]);
  assert.deepEqual(ran, ['frame', 'tap', 'type']);
});

/** A screencast stand-in: every (re)start sends one frame of the still page, unless `silent`. */
function fakeCast(opts: { silent?: boolean } = {}) {
  let listener: ((f: CastFrame) => void) | null = null;
  let target: string | null = null;
  const sendOne = () => {
    if (opts.silent || !target) return;
    const t = target;
    setTimeout(() => listener?.({ targetId: t, data: Buffer.from('cast'), viewport: { width: viewport.width, height: viewport.height }, ts: Date.now() }), 5);
  };
  const cast = {
    rearms: 0,
    showing: (id: string) => id === target,
    onFrame: (fn: (f: CastFrame) => void) => ((listener = fn), () => (listener = null)),
    follow: async (id: string) => ((target = id), sendOne()),
    rearm: async (id: string) => (id === target ? (cast.rearms++, sendOne()) : undefined),
    stop: async () => {
      target = null;
    },
  };
  return cast;
}

function setupCast(t: TestContext, cast: ReturnType<typeof fakeCast>) {
  const fake = fakeRepl();
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 60, frames: cast as unknown as CdpFrames });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  return { fake, driver };
}

test('a still cast page gets its frames from cast restarts, not from screenshots of another size', { timeout: 8000 }, async (t) => {
  const cast = fakeCast();
  const { fake, driver } = setupCast(t, cast);
  await driver.connect();
  await driver.startStream({ ...stream, maxFps: 60 });
  driver.setFrameDemand(true);
  await waitFor(t, () => cast.rearms >= 2, 'the silent cast should be restarted twice', 6000);
  assert.ok(fake.count('picture a') <= 1, `a still cast page was shot ${fake.count('picture a')} times`);
});

test('a cast that a restart does not bring back falls back to keep-alive screenshots', { timeout: 8000 }, async (t) => {
  const cast = fakeCast({ silent: true });
  const { fake, driver } = setupCast(t, cast);
  await driver.connect();
  await driver.startStream({ ...stream, maxFps: 60 });
  driver.setFrameDemand(true);
  await waitFor(t, () => fake.count('picture a') >= 3, 'screenshots while the cast sends nothing', 6000);
});

test('desktop mode: the tab keeps its laptop size, frames are labelled with it, and phone mode resizes again', { timeout: 5000 }, async (t) => {
  const { fake, driver } = setup(t);
  const frames: string[] = [];
  driver.on('frame', (f) => frames.push(`${f.viewport.width}x${f.viewport.height} ${f.data.toString().split(' ')[1]}`));
  await driver.connect();
  await driver.startStream({ ...stream, viewport: { ...viewport, desktop: true } });
  // The natural (unemulated) size is what the tab gets, not the phone's 390x700.
  assert.equal(fake.count('viewport a 1520x1008'), 1);
  assert.equal(fake.count('viewport a 390x700'), 0);
  driver.setFrameDemand(true);
  await waitFor(t, () => frames.length > 0, 'first desktop frame', 2000);
  assert.equal(frames[0], '1520x1008 1520x1008');

  // A phone rotation in desktop mode does not size the tab to the phone.
  await driver.updateViewport({ ...viewport, width: 700, height: 390, desktop: true });
  assert.equal(fake.count('viewport a 700x390'), 0);

  // Back to phone: the tab is sized to the phone's stage again.
  await driver.updateViewport(viewport);
  assert.equal(fake.count('viewport a 390x700'), 1);
  frames.length = 0;
  await waitFor(t, () => frames.some((f) => f === '390x700 390x700'), 'phone frames', 2000);
  driver.setFrameDemand(false);
});

test('resolvedViewport: desktop runs at the size found, at 1x; phone is unchanged', async () => {
  const { resolvedViewport } = await import('./repl-driver.ts');
  assert.deepEqual(resolvedViewport(viewport, { width: 1, height: 1 }), viewport);
  assert.deepEqual(resolvedViewport({ ...viewport, desktop: true }, { width: 1520, height: 1008 }), { width: 1520, height: 1008, dpr: 1, mobile: false, desktop: true });
});

test('B-005 close removes the site patch before the REPL goes away (no view.stop first)', { timeout: 5000 }, async (t) => {
  const fake = fakeRepl();
  const patches = join(fake.dir, 'patches');
  mkdirSync(patches);
  writeFileSync(join(patches, 'a.test.css'), 'body{zoom:2}');
  const driver = new ReplDriver({ asideBin: fake.asideBin, profile: null, maxFps: 15, sitePatchesDir: patches });
  t.after(async () => {
    await driver.close();
    fake.cleanup();
  });
  await driver.connect();
  await driver.startStream(stream);
  assert.equal(fake.count('patch on a'), 1, 'the phone patch is on the streamed tab');
  await driver.close();
  assert.equal(fake.count('call Remove site patch'), 1);
  assert.equal(fake.count('patch off a'), 1, 'the page got its own look back');
  const lines = fake.lines();
  assert.ok(lines.indexOf('patch off a') > lines.indexOf('patch on a'));
  await driver.close();
  assert.equal(fake.count('call Remove site patch'), 1, 'a second close does nothing');
});

test('B-005 a driver that never streamed closes at once; a tab that hangs cannot hold the close', { timeout: 5000 }, async (t) => {
  const fake = fakeRepl();
  const patches = join(fake.dir, 'patches');
  mkdirSync(patches);
  writeFileSync(join(patches, 'a.test.css'), 'body{zoom:2}');
  const opts = { asideBin: fake.asideBin, profile: null, maxFps: 15, sitePatchesDir: patches, closeCleanupMs: 50 };
  const idle = new ReplDriver(opts);
  const driver = new ReplDriver(opts);
  t.after(async () => {
    await idle.close();
    await driver.close();
    fake.cleanup();
  });
  await idle.connect();
  await idle.close();
  assert.equal(fake.count('call Remove site patch'), 0, 'nothing was streamed: nothing to clean');

  await driver.connect();
  await driver.startStream(stream);
  fake.command('hang');
  await driver.listTabs();
  const t0 = performance.now();
  await driver.close();
  assert.ok(performance.now() - t0 < 500, `close is bounded (${Math.round(performance.now() - t0)} ms)`);
  assert.equal(fake.count('patch off a'), 0, 'the hanging tab keeps its patch: best effort');
});
