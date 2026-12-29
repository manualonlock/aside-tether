import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';

// Node's test runner strips types from .ts, but needs a JSX transform for the app's .tsx.
const jsx = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { source } = next(url, { ...context, format: 'module' });
    const { outputText } = ts.transpileModule(source.toString(), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, jsxImportSource: 'preact', module: ts.ModuleKind.ESNext },
      fileName: url,
    });
    return { format: 'module', source: outputText };
  },
});
const { App } = await import('./app.tsx');
const { RunControls } = await import('./ui/RunOptions.tsx');
jsx.deregister();

const capabilities = { driver: 'repl', touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true };

function mountApp(t: TestContext, hash = '', stored?: string, items: Record<string, string> = {}) {
  const { document, HTMLCanvasElement, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  HTMLCanvasElement.prototype.getContext = () => ({ setTransform() {}, fillRect() {} });
  const location = new URL(`https://bridge.test/?tab=example${hash}`);
  const tokens = new Map<string, string>([...Object.entries(items), ...(stored === undefined ? [] : ([['tether.token', stored]] as const))]);
  const sockets: FakeSocket[] = [];
  const window = Object.assign(new EventTarget(), { setTimeout, setInterval });
  class FakeSocket {
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    closed = false;
    sent: string[] = [];
    constructor() { sockets.push(this); }
    send(data: string) { this.sent.push(data); }
    close() {
      this.closed = true;
      this.drop(1000);
    }
    /** The bridge takes the connection: `welcome`, then the driver's state. */
    accept(status: 'ready' | 'down' = 'ready') {
      this.readyState = FakeSocket.OPEN;
      act(() => this.onopen?.());
      this.receive({ t: 'welcome', capabilities });
      this.receive({ t: 'driver.state', driver: 'repl', status, profileId: null, capabilities });
    }
    receive(msg: object) { act(() => this.onmessage?.({ data: JSON.stringify(msg) })); }
    drop(code: number) {
      this.readyState = FakeSocket.CLOSED;
      act(() => this.onclose?.({ code }));
    }
  }
  Object.assign(globalThis, {
    document,
    window,
    location,
    history: { replaceState: (_state: unknown, _title: string, url: string) => { location.href = new URL(url, location).href; } },
    localStorage: {
      getItem: (key: string) => tokens.get(key) ?? null,
      setItem: (key: string, value: string) => tokens.set(key, value),
      removeItem: (key: string) => tokens.delete(key),
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    WebSocket: FakeSocket,
  });
  t.after(() => act(() => render(null, root)));
  act(() => render(h(App, {}), root));
  return {
    root,
    location,
    sockets,
    storedToken: () => tokens.get('tether.token') ?? null,
    /** Any stored setting of this page. */
    item: (key: string) => tokens.get(key) ?? null,
    /** Everything this page has stored: what a reload of it starts with. */
    items: () => Object.fromEntries(tokens),
    /** Another tab of the origin stored a token: the storage is shared, this page is not told. */
    storeToken: (value: string) => void tokens.set('tether.token', value),
    /** Every `view.start` this page sent, over all its sockets. */
    starts: () => sockets.flatMap((ws) => ws.sent.map((data) => JSON.parse(data))).filter((m) => m.t === 'view.start'),
    /** The phone is locked or the PWA goes to the background (`hidden`), and comes back. */
    setVisibility: (state: 'hidden' | 'visible') => act(() => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new DomEvent('visibilitychange'));
    }),
    navigateHash: (next: string) => act(() => {
      location.hash = next;
      window.dispatchEvent(new Event('hashchange'));
    }),
  };
}

test('the pair screen icon exists in the public assets', (t) => {
  const { root } = mountApp(t);
  const src = root.querySelector('.pair img')?.getAttribute('src');
  assert.ok(src?.startsWith('/'), 'the pair screen should reference a public asset');
  assert.ok(existsSync(new URL(`../public${src}`, import.meta.url)), `missing pair screen icon ${src}`);
});

test('the pair screen recommends the installed CLI command', (t) => {
  const { root } = mountApp(t);
  const hint = root.querySelector('.pair p')?.textContent ?? '';
  assert.match(hint, /aside-tether pair/);
  assert.doesNotMatch(hint, /npm run pair|\.env/);
});

test('a same-document pairing link stores the token, removes the hash, and sends hello', (t) => {
  const app = mountApp(t);
  assert.ok(app.root.querySelector('.pair'));
  app.navigateHash('#token=phone%20token');
  assert.deepEqual([app.storedToken(), app.location.hash], ['phone token', '']);
  assert.equal(app.location.search, '?tab=example');
  assert.equal(app.root.querySelector('.pair'), null);
  assert.equal(app.sockets.length, 1);
  app.sockets[0]!.onopen!();
  const hello = JSON.parse(app.sockets[0]!.sent[0]!);
  assert.equal(hello.t, 'hello');
  assert.equal(hello.token, 'phone token');
});

test('a new pairing link replaces the current socket and unrelated hashes leave it alone', (t) => {
  const app = mountApp(t, '#token=old');
  assert.deepEqual([app.storedToken(), app.location.hash], ['old', '']);
  app.navigateHash('#token=new');
  assert.deepEqual([app.storedToken(), app.location.hash], ['old', ''], 'G-014: the working token stays stored until the bridge takes the new one');
  assert.equal(app.sockets.length, 2);
  assert.equal(app.sockets[0]!.closed, true);
  app.sockets[1]!.accept();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'new');
  assert.equal(app.storedToken(), 'new');

  app.navigateHash('#token=%');
  assert.deepEqual([app.storedToken(), app.location.hash], ['new', '']);
  app.navigateHash('#other');
  assert.equal(app.location.hash, '#other');
  assert.equal(app.sockets.length, 2);
});

test('B-020 a rejected token does not remove a newer one another tab stored, and this tab connects with it', (t) => {
  const app = mountApp(t, '#token=tok-1');
  app.sockets[0]!.onopen!();
  app.storeToken('tok-2'); // tab B opened a new pairing link
  act(() => app.sockets[0]!.onclose!({ code: 4001 })); // the bridge rejects tab A's old token
  assert.equal(app.storedToken(), 'tok-2');
  assert.equal(app.root.querySelector('.pair'), null, 'no pair screen: a good token is stored');
  assert.equal(app.sockets.length, 2);
  app.sockets[1]!.onopen!();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'tok-2');

  // The adopted token is rejected too: it is the stored one, so it goes and the pair screen shows.
  act(() => app.sockets[1]!.onclose!({ code: 4001 }));
  assert.equal(app.storedToken(), null);
  assert.match(app.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
  assert.equal(app.sockets.length, 2);
});

test('B-020 a rejected token that is the stored one is removed and the pair screen shows', (t) => {
  const app = mountApp(t, '#token=tok-1');
  app.sockets[0]!.onopen!();
  act(() => app.sockets[0]!.onclose!({ code: 4001 }));
  assert.equal(app.storedToken(), null);
  assert.match(app.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
  assert.equal(app.sockets.length, 1);
});

const OLD_LINK = 'This pairing link is old — still paired.';
const toastText = (app: ReturnType<typeof mountApp>) => app.root.querySelector('.toast')?.textContent ?? null;

test('G-014 a pairing link opened in a paired app is stored only when the bridge welcomes it', (t) => {
  const app = mountApp(t, '#token=B', 'A');
  assert.deepEqual([app.storedToken(), app.location.hash], ['A', ''], 'page load with the link: A stays stored');
  assert.equal(app.sockets.length, 1);
  app.sockets[0]!.onopen!();
  assert.equal(JSON.parse(app.sockets[0]!.sent[0]!).token, 'B', 'the link token is the one used');
  assert.equal(app.storedToken(), 'A', 'hello sent, no welcome yet: still A');
  app.sockets[0]!.accept();
  assert.equal(app.storedToken(), 'B', 'welcomed: the link token is stored');
  assert.equal(app.sockets.length, 1, 'storing it does not reconnect');
  assert.equal(toastText(app), null);

  // From here B is the stored token: refused later, it is removed like any stored token (A is not brought back).
  app.sockets[0]!.drop(4001);
  assert.equal(app.storedToken(), null);
  assert.match(app.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
});

test('G-014 an old pairing link opened in a paired app is refused: the stored token is used again, with a notice', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  app.navigateHash('#token=B'); // an old link, opened in the running app
  assert.deepEqual([app.storedToken(), app.location.hash], ['A', '']);
  assert.equal(app.sockets.length, 2);
  app.sockets[1]!.onopen!();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'B');
  act(() => app.sockets[1]!.onclose!({ code: 4001 })); // the bridge refuses it

  assert.equal(app.storedToken(), 'A', 'still paired');
  assert.equal(app.root.querySelector('.pair'), null, 'no pair screen');
  assert.equal(toastText(app), OLD_LINK);
  assert.equal(app.sockets.length, 3, 'reconnects with the stored token');
  app.sockets[2]!.accept();
  assert.equal(JSON.parse(app.sockets[2]!.sent[0]!).token, 'A');
  assert.equal(app.storedToken(), 'A');
  act(() => t.mock.timers.tick(5_100));
  assert.equal(toastText(app), null, 'the notice goes away like any other');
});

test('G-014 an old pairing link refused on page load goes back to the stored token too; that one refused ends on the pair screen', (t) => {
  const app = mountApp(t, '#token=B', 'A');
  app.sockets[0]!.onopen!();
  act(() => app.sockets[0]!.onclose!({ code: 4001 }));
  assert.equal(app.storedToken(), 'A');
  assert.equal(toastText(app), OLD_LINK);
  assert.equal(app.sockets.length, 2);
  app.sockets[1]!.onopen!();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'A');

  act(() => app.sockets[1]!.onclose!({ code: 4001 })); // the bridge's token really changed: A is refused as well
  assert.equal(app.storedToken(), null);
  assert.match(app.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
  assert.equal(toastText(app), null);
  assert.equal(app.sockets.length, 2);
});

test('G-014 a refused pairing link with no previous token ends on the pair screen with the error, as before', (t) => {
  const app = mountApp(t);
  app.navigateHash('#token=B');
  assert.equal(app.storedToken(), 'B', 'nothing to keep: stored at once');
  app.sockets[0]!.onopen!();
  act(() => app.sockets[0]!.onclose!({ code: 4001 }));
  assert.equal(app.storedToken(), null);
  assert.match(app.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
  assert.equal(toastText(app), null);
  assert.equal(app.sockets.length, 1);
});

test('G-014 a link on trial is refused after another tab paired again: the newer stored token wins (B-020)', (t) => {
  const app = mountApp(t, '#token=B', 'A');
  app.sockets[0]!.onopen!();
  app.storeToken('C'); // another tab opened a newer pairing link and was welcomed
  act(() => app.sockets[0]!.onclose!({ code: 4001 }));
  assert.equal(app.storedToken(), 'C');
  assert.equal(app.root.querySelector('.pair'), null);
  app.sockets[1]!.onopen!();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'C');
});

/** Opens the Menu and returns its "Unpair this phone" row. */
function unpairRow(app: ReturnType<typeof mountApp>) {
  if (!app.root.querySelector('.sheet.settings')) act(() => (app.root.querySelector('button[aria-label="Menu"]') as unknown as { click(): void }).click());
  const rows = [...app.root.querySelectorAll('.sheet.settings > .setting')];
  const row = app.root.querySelector('.sheet.settings .unpair')!;
  assert.ok(row, 'the Menu has an unpair row');
  assert.equal(rows.at(-1), row, 'it is the last row of the Menu');
  return { tap: () => act(() => (row as unknown as { click(): void }).click()), label: () => row.querySelector('.setting-text span')?.textContent, note: () => row.querySelector('small')?.textContent };
}

const PENDING = 'tether.token.pending';

/** The page is loaded again (reload, a discarded tab, the PWA reopened): a new page with the same storage, no hash. */
function reload(t: TestContext, app: ReturnType<typeof mountApp>) {
  const items = app.items();
  act(() => render(null, app.root));
  return mountApp(t, '', undefined, items);
}

test('B-096 a pairing link opened while the bridge is down survives a reload: the new token is tried, stored when welcomed', (t) => {
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  app.sockets[0]!.drop(1006); // the bridge goes down; it will come back with token B
  app.navigateHash('#token=B'); // the new link, opened while it is down
  assert.deepEqual([app.storedToken(), app.location.hash], ['A', '']);

  const again = reload(t, app); // before any welcome
  assert.equal(again.root.querySelector('.pair'), null);
  assert.equal(again.sockets.length, 1);
  again.sockets[0]!.onopen!(); // the bridge is back
  assert.equal(JSON.parse(again.sockets[0]!.sent[0]!).token, 'B', 'the reloaded page says hello with the link token');
  assert.deepEqual([again.storedToken(), again.item(PENDING)], ['A', 'B'], 'no welcome yet: A is kept, B is still on trial');
  again.sockets[0]!.accept();
  assert.deepEqual([again.storedToken(), again.item(PENDING)], ['B', null], 'welcomed: B is the stored token');
  assert.equal(again.root.querySelector('.pair'), null);
  assert.equal(toastText(again), null);
  assert.equal(again.sockets.length, 1);

  const later = reload(t, again);
  later.sockets[0]!.onopen!();
  assert.equal(JSON.parse(later.sockets[0]!.sent[0]!).token, 'B');
});

test('B-096 a pairing link refused after a reload goes back to the stored token, with the notice, and is not tried again', (t) => {
  const again = reload(t, mountApp(t, '#token=B', 'A')); // an old link; the page is loaded again before the bridge answers
  again.sockets[0]!.onopen!();
  assert.equal(JSON.parse(again.sockets[0]!.sent[0]!).token, 'B');
  act(() => again.sockets[0]!.onclose!({ code: 4001 })); // the bridge refuses it

  assert.deepEqual([again.storedToken(), again.item(PENDING)], ['A', null], 'still paired, the old link is dropped');
  assert.equal(again.root.querySelector('.pair'), null);
  assert.equal(toastText(again), OLD_LINK);
  assert.equal(again.sockets.length, 2);
  again.sockets[1]!.accept();
  assert.equal(JSON.parse(again.sockets[1]!.sent[0]!).token, 'A');

  const later = reload(t, again);
  later.sockets[0]!.onopen!();
  assert.equal(JSON.parse(later.sockets[0]!.sent[0]!).token, 'A');
  assert.equal(toastText(later), null);
});

test('B-096 with no stored token a pairing link is stored at once and survives a reload, nothing is kept on trial', (t) => {
  const app = mountApp(t, '#token=B');
  assert.deepEqual([app.storedToken(), app.item(PENDING)], ['B', null]);
  const again = reload(t, app);
  again.sockets[0]!.onopen!();
  assert.equal(JSON.parse(again.sockets[0]!.sent[0]!).token, 'B');
  act(() => again.sockets[0]!.onclose!({ code: 4001 }));
  assert.deepEqual([again.storedToken(), again.item(PENDING)], [null, null]);
  assert.match(again.root.querySelector('.pair .err')?.textContent ?? '', /rejected/);
});

test('B-096 a link on trial after a reload is refused while another tab paired again: the newer stored token wins (B-020)', (t) => {
  const again = reload(t, mountApp(t, '#token=B', 'A'));
  again.sockets[0]!.onopen!();
  again.storeToken('C'); // another tab opened a newer pairing link and was welcomed
  act(() => again.sockets[0]!.onclose!({ code: 4001 }));
  assert.deepEqual([again.storedToken(), again.item(PENDING)], ['C', null]);
  assert.equal(again.root.querySelector('.pair'), null);
  again.sockets[1]!.onopen!();
  assert.equal(JSON.parse(again.sockets[1]!.sent[0]!).token, 'C');
});

test('B-096 unpairing while a link is on trial leaves nothing for a reload', (t) => {
  const app = mountApp(t, '#token=B', 'A');
  const row = unpairRow(app);
  row.tap();
  row.tap();
  assert.deepEqual([app.storedToken(), app.item(PENDING)], [null, null]);
  const again = reload(t, app);
  assert.ok(again.root.querySelector('.pair'));
  assert.equal(again.sockets.length, 0);
});

test('G-027 while a pairing link is on trial and the bridge does not answer, the overlay says so, also after a reload', (t) => {
  const overlay = (app: ReturnType<typeof mountApp>) => app.root.querySelector('.overlay')?.outerHTML ?? null;
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  app.sockets[0]!.drop(1006); // the bridge goes down
  assert.equal(overlay(app), '<div class="overlay">Reconnecting…</div>');
  app.navigateHash('#token=B');
  assert.equal(overlay(app), '<div class="overlay">Trying the new pairing link…</div>');

  const again = reload(t, app);
  assert.equal(overlay(again), '<div class="overlay">Trying the new pairing link…</div>');
  again.sockets[0]!.onopen!();
  act(() => again.sockets[0]!.onclose!({ code: 4001 })); // refused: back on the stored token
  assert.equal(overlay(again), '<div class="overlay">Connecting…</div>');
  again.sockets[1]!.accept();
  assert.equal(overlay(again), null);

  const fresh = mountApp(t, '#token=B'); // nothing stored: the link is not on trial
  assert.equal(overlay(fresh), '<div class="overlay">Connecting…</div>');
});

test('G-008 the Menu unpairs this phone on a second tap: the token is removed, the connection closed, the pair screen shown', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  const row = unpairRow(app);
  assert.equal(row.label(), 'Unpair this phone');
  assert.equal(row.note(), 'Only this phone. Your pairing link still works.');

  row.tap();
  assert.equal(row.label(), 'Tap again to unpair');
  assert.equal(app.storedToken(), 'A', 'a single tap does nothing');
  assert.equal(app.root.querySelector('.pair'), null);
  assert.equal(app.sockets[0]!.closed, false);

  row.tap();
  assert.equal(app.storedToken(), null);
  assert.ok(app.root.querySelector('.pair'), 'the pair screen');
  assert.equal(app.root.querySelector('.pair .err'), null, 'without an error text');
  assert.equal(app.root.querySelector('.sheet.settings'), null);
  assert.equal(app.sockets[0]!.closed, true, 'the connection is closed');
  act(() => t.mock.timers.tick(10_000));
  assert.equal(app.sockets.length, 1, 'and not opened again');
});

test('G-008 a single tap on the unpair row does nothing, and the confirmation lapses after three seconds', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  const row = unpairRow(app);
  row.tap();
  assert.equal(row.label(), 'Tap again to unpair');
  act(() => t.mock.timers.tick(3_100));
  assert.equal(row.label(), 'Unpair this phone', 'three seconds without a second tap: back to the start');
  assert.deepEqual([app.storedToken(), app.root.querySelector('.pair')], ['A', null]);

  row.tap(); // a tap after the three seconds is a first tap again
  assert.equal(row.label(), 'Tap again to unpair');
  assert.deepEqual([app.storedToken(), app.root.querySelector('.pair'), app.sockets[0]!.closed], ['A', null, false]);
});

test('G-008 unpairing while a pairing link is on trial removes the stored token as well', (t) => {
  const app = mountApp(t, '#token=B', 'A');
  const row = unpairRow(app);
  row.tap();
  row.tap();
  assert.equal(app.storedToken(), null);
  assert.ok(app.root.querySelector('.pair'));
  assert.equal(app.root.querySelector('.pair .err'), null);
});

/** Opens the Menu and returns its View row. */
function viewRow(app: ReturnType<typeof mountApp>) {
  if (!app.root.querySelector('.sheet.settings')) act(() => (app.root.querySelector('button[aria-label="Menu"]') as unknown as { click(): void }).click());
  const row = () => app.root.querySelector('.sheet.settings #set-view')!.parentElement!;
  return {
    active: () => [...row().querySelectorAll('[role="radio"]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.textContent?.trim()),
    note: () => row().querySelector('.setting-note')?.textContent?.trim(),
    retry: () => [...row().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try HTML again') as unknown as { click(): void } | undefined,
  };
}

/** A phone with View: HTML on a `--dom` bridge, streaming `tabId` in HTML mode. */
async function mountHtml(t: TestContext, tabId = 'example') {
  const app = mountApp(t, '', 'A', { 'tether.view.v1': 'html' });
  const ws = app.sockets[0]!;
  const dom = { ...capabilities, dom: true };
  ws.readyState = 1;
  act(() => ws.onopen?.());
  ws.receive({ t: 'welcome', capabilities: dom });
  ws.receive({ t: 'driver.state', driver: 'repl', status: 'ready', profileId: null, capabilities: dom });
  const start = app.starts().at(-1);
  assert.equal(start?.mode, 'dom', 'the stream is asked for in HTML mode');
  ws.receive({ t: 'result', id: start.id, ok: true, data: { streamId: 1, tabId, mode: 'dom' } });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  const modes = () => ws.sent.map((data) => JSON.parse(data)).filter((m) => m.t === 'view.mode');
  return { app, ws, modes };
}

test('G-012 the Menu shows Picture, with a note, while HTML is blocked for the streamed tab', async (t) => {
  const { app, ws, modes } = await mountHtml(t);
  const row = viewRow(app);
  assert.deepEqual(row.active(), ['HTML']);
  assert.equal(row.retry(), undefined, 'no retry button while HTML works');
  const before = modes().length;

  ws.receive({ t: 'dom.state', status: 'unavailable', reason: 'too_large' });
  assert.deepEqual(row.active(), ['Picture'], 'what is on screen');
  assert.equal(row.note(), "HTML mode can't show this tab — showing pictures.");
  assert.ok(row.retry(), 'with a "Try HTML again" button');
  assert.equal(app.item('tether.view.v1'), 'html', 'the choice stays');
  assert.deepEqual(modes().slice(before).map((m) => m.mode), ['frames'], 'pictures were asked for, HTML is not retried by itself');
});

test('G-012 "Try HTML again" clears the block and asks the bridge for HTML once', async (t) => {
  const { app, ws, modes } = await mountHtml(t);
  ws.receive({ t: 'dom.state', status: 'unavailable', reason: 'churn' });
  const row = viewRow(app);
  const before = modes().length;

  act(() => row.retry()!.click());
  assert.deepEqual(modes().slice(before).map((m) => m.mode), ['dom'], 'one HTML request');
  assert.deepEqual(row.active(), ['HTML'], 'the block is gone');
  assert.equal(row.retry(), undefined);
  assert.doesNotMatch(row.note() ?? '', /can't show this tab/);
  assert.ok(app.root.querySelector('.sheet.settings'), 'the Menu stays open');
  assert.equal(app.item('tether.view.v1'), 'html');

  // The page still cannot be mirrored: blocked again, the button is back.
  ws.receive({ t: 'result', id: modes().at(-1).id, ok: true, data: { streamId: 1, mode: 'dom' } });
  ws.receive({ t: 'dom.state', status: 'unavailable', reason: 'churn' });
  assert.deepEqual(row.active(), ['Picture']);
  assert.ok(row.retry());
});

test('Gap 2 the "protected frame" notice offers "Try HTML again", which asks the bridge for HTML once', async (t) => {
  const { app, ws, modes } = await mountHtml(t);
  ws.receive({ t: 'dom.state', status: 'unavailable', reason: 'blocked', url: 'https://site.test/a' });
  assert.equal(app.root.querySelector('.toast .toast-msg')?.textContent, 'This page embeds a protected frame — showing the picture.');
  const button = app.root.querySelector<HTMLButtonElement>('.toast .toast-action');
  assert.equal(button?.textContent, 'Try HTML again');
  const before = modes().length;
  act(() => button!.click());
  assert.deepEqual(modes().slice(before).map((m) => m.mode), ['dom'], 'one HTML request');
  assert.equal(app.root.querySelector('.toast'), null, 'the notice is gone');
  assert.deepEqual(viewRow(app).active(), ['HTML']);
});

test('G-012 a block for another tab leaves the Menu on HTML, without the note', async (t) => {
  const { app, ws } = await mountHtml(t, 'tab-a');
  ws.receive({ t: 'dom.state', status: 'unavailable', reason: 'timeout' });
  const row = viewRow(app);
  assert.deepEqual(row.active(), ['Picture']);

  // Another tab is streamed now: the block was for the first one.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'tab-b', viewport: { width: 390, height: 700, dpr: 2 }, byOther: true });
  assert.deepEqual(row.active(), ['HTML']);
  assert.equal(row.retry(), undefined);
  assert.doesNotMatch(row.note() ?? '', /can't show this tab/);
});

test('B-021 a hidden page does not start the stream after a reconnect or a driver recovery', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  app.setVisibility('hidden');
  app.sockets[0]!.accept();
  assert.deepEqual(app.starts(), [], 'connected and ready while hidden');

  app.sockets[0]!.drop(1006); // the bridge restarts
  t.mock.timers.tick(1_000);
  assert.equal(app.sockets.length, 2);
  app.sockets[1]!.accept();
  assert.deepEqual(app.starts(), [], 'reconnected while hidden');

  app.sockets[1]!.receive({ t: 'driver.state', driver: 'repl', status: 'down', profileId: null, capabilities });
  app.sockets[1]!.receive({ t: 'driver.state', driver: 'repl', status: 'ready', profileId: null, capabilities });
  assert.deepEqual(app.starts(), [], 'the driver recovered while hidden');

  app.setVisibility('visible');
  const starts = app.starts();
  assert.equal(starts.length, 1, 'shown again: the stream starts once');
  assert.deepEqual([starts[0].tabId, starts[0].join], ['example', true]);
  assert.equal(JSON.parse(app.sockets[1]!.sent.at(-1)!).t, 'view.start', 'on the live socket');
});

test('B-021 the retry after a closed tab waits while the page is hidden', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  app.setVisibility('visible'); // linkedom's document has no visibilityState
  ws.accept();
  assert.equal(app.starts().length, 1, 'a visible page starts the stream when connected and ready');
  assert.deepEqual([app.starts()[0].tabId, app.starts()[0].join], ['example', true]);
  ws.receive({ t: 'result', id: app.starts()[0].id, ok: true, data: { streamId: 1, tabId: 'example' } });

  ws.receive({ t: 'view.stopped', streamId: 1, reason: 'tab_closed' }); // retried one second later
  app.setVisibility('hidden');
  act(() => t.mock.timers.tick(1_000));
  assert.equal(app.starts().length, 1, 'hidden when the retry is due: nothing is started');

  app.setVisibility('visible');
  assert.equal(app.starts().length, 2);
  assert.deepEqual([app.starts()[1].tabId, app.starts()[1].join], ['example', true]);
});

const stageRetry = (root: { querySelectorAll(s: string): Iterable<unknown> }) =>
  [...root.querySelectorAll('.overlay .overlay-action button')].find((b) => (b as { textContent: string | null }).textContent?.trim() === 'Retry') as { click(): void } | undefined;

test('B-031 a first start that fails is not shown as streaming, and the stage offers Retry, which starts again', async (t) => {
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  app.setVisibility('visible');
  ws.accept();
  const flush = () => act(async () => { await new Promise((r) => setImmediate(r)); });
  const screenshots = () => {
    if (!app.root.querySelector('.sheet.settings')) act(() => (app.root.querySelector('button[aria-label="Menu"]') as unknown as { click(): void }).click());
    return [...app.root.querySelectorAll('.sheet.settings .shot-pick-btn')].map((b) => (b as unknown as { disabled: boolean }).disabled);
  };
  assert.equal(app.starts().length, 1);
  assert.equal(app.starts()[0].tabId, 'example');
  ws.receive({ t: 'result', id: app.starts()[0].id, ok: false, error: { code: 'timeout', message: 'The browser did not answer.' } });
  await flush();
  assert.equal(app.root.querySelector('.toast .toast-msg')?.textContent, 'The browser did not answer.');
  const retry = stageRetry(app.root);
  assert.ok(retry, 'the failed start can be tried again from the stage');
  assert.deepEqual(screenshots(), [true, true], 'nothing streams yet: no screenshot of a tab that is not shown');

  act(() => retry!.click());
  assert.equal(app.starts().length, 2, 'Retry asks for the stream once more');
  assert.equal(app.starts()[1].tabId, 'example');
  assert.equal(stageRetry(app.root), undefined, 'no second Retry while the retry is on its way');
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: { width: 390, height: 700, dpr: 2 } });
  ws.receive({ t: 'result', id: app.starts()[1].id, ok: true, data: { streamId: 1, tabId: 'example' } });
  await flush();
  assert.deepEqual(screenshots(), [false, false], 'streaming now');
  assert.equal(stageRetry(app.root), undefined, 'no Retry once streaming');
});

test('B-031 the stage Retry outlasts the notice, and is offered again when the retry fails too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  app.setVisibility('visible');
  ws.accept();
  const flush = () => act(async () => { await new Promise((r) => setImmediate(r)); });
  const fail = async (i: number) => {
    ws.receive({ t: 'result', id: app.starts()[i].id, ok: false, error: { code: 'timeout', message: 'The browser did not answer.' } });
    await flush();
  };
  await fail(0);
  act(() => t.mock.timers.tick(30_000));
  assert.equal(app.root.querySelector('.toast'), null, 'the notice is gone');
  const retry = stageRetry(app.root);
  assert.ok(retry, 'Retry stays on the stage after the notice expired');
  act(() => retry!.click());
  assert.equal(app.starts().length, 2, 'the late Retry still starts again');
  await fail(1);
  act(() => t.mock.timers.tick(30_000));
  act(() => stageRetry(app.root)!.click());
  assert.equal(app.starts().length, 3, 'a failed retry offers Retry again');
});

test('B-031 the stage Retry goes away when another tab starts streaming', async (t) => {
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  app.setVisibility('visible');
  ws.accept();
  ws.receive({ t: 'result', id: app.starts()[0].id, ok: false, error: { code: 'timeout', message: 'The browser did not answer.' } });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  assert.ok(stageRetry(app.root));
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'other', viewport: { width: 390, height: 700, dpr: 2 } });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  assert.equal(stageRetry(app.root), undefined, 'a stream started elsewhere ends the offer');
});

test('B-031 a stale Retry does nothing once a stream runs', async (t) => {
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  app.setVisibility('visible');
  ws.accept();
  ws.receive({ t: 'result', id: app.starts()[0].id, ok: false, error: { code: 'timeout', message: 'The browser did not answer.' } });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  const retry = stageRetry(app.root);
  assert.ok(retry);
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: { width: 390, height: 700, dpr: 2 } });
  act(() => retry!.click());
  assert.equal(app.starts().length, 1, 'already streaming: nothing is started');
});

test('B-032 the bookmarks bar strip offers Retry after its read fails, and fills when the retry succeeds', async (t) => {
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  ws.accept();
  const flush = () => act(async () => { await new Promise((r) => setImmediate(r)); });
  const lists = () => ws.sent.map((data) => JSON.parse(data)).filter((m) => m.t === 'bookmarks.list');
  act(() => (app.root.querySelector('button.icon.tabs') as unknown as { click(): void }).click());
  assert.equal(lists().length, 1, 'the sheet reads the bookmarks bar');
  ws.receive({ t: 'result', id: lists()[0].id, ok: false, error: { code: 'internal', message: 'boom' } });
  await flush();
  const retry = [...app.root.querySelectorAll('.fav-strip-wrap button')].find((b) => b.textContent?.trim() === 'Retry') as unknown as { click(): void } | undefined;
  assert.ok(retry, 'a failed read offers Retry in the strip');
  act(() => retry!.click());
  assert.equal(lists().length, 2, 'Retry reads again');
  const roots = [{ id: '1', title: 'Bookmarks bar', children: [{ id: '2', title: 'Docs', url: 'https://docs.example/' }] }];
  ws.receive({ t: 'result', id: lists()[1].id, ok: true, data: { roots } });
  await flush();
  assert.deepEqual([...app.root.querySelectorAll('.fav-strip .fav-label')].map((l) => l.textContent), ['Docs'], 'the strip is filled');
  assert.equal([...app.root.querySelectorAll('.fav-strip-wrap button')].some((b) => b.textContent?.trim() === 'Retry'), false, 'no Retry once loaded');
});

test('B-033 a notice shown again restarts its five seconds, and a different notice gets its own', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  ws.accept();
  const notice = (message: string) => ws.receive({ t: 'error', error: { code: 'internal', message } });
  const shown = () => app.root.querySelector('.toast')?.textContent ?? null;
  const wait = (ms: number) => act(() => t.mock.timers.tick(ms));

  notice('X'); // t = 0
  assert.equal(shown(), 'X');
  wait(3_000);
  notice('X'); // t = 3 s: the same notice again
  wait(3_000);
  assert.equal(shown(), 'X', 't = 6 s: the first timer does not remove the repeated notice');
  wait(1_900);
  assert.equal(shown(), 'X', 't = 7.9 s: still inside the second five seconds');
  wait(200);
  assert.equal(shown(), null, 't = 8.1 s: gone five seconds after it was last shown');

  notice('X'); // t = 0
  wait(3_000);
  notice('Y'); // t = 3 s: a different notice replaces it
  assert.equal(shown(), 'Y');
  wait(4_900);
  assert.equal(shown(), 'Y', 't = 7.9 s: the replacement has its own five seconds');
  wait(200);
  assert.equal(shown(), null);

  notice('X'); // t = 0
  wait(3_000);
  notice('Y'); // t = 3 s
  wait(1_000);
  notice('X'); // t = 4 s: back to the first text while its first timer (due at 5 s) is pending
  wait(4_900);
  assert.equal(shown(), 'X', 't = 8.9 s: five seconds from the last time it was shown');
  wait(200);
  assert.equal(shown(), null);
});

test("G-020 another phone's Display/Sharp is announced once and never stored; this phone's own start gives no notice", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  const ws = app.sockets[0]!;
  ws.accept();
  const shown = () => app.root.querySelector('.toast')?.textContent ?? null;
  const stored = () => [localStorage.getItem('tether.display.v1'), localStorage.getItem('tether.sharpness.v1')];
  const phone = { width: 390, height: 700, dpr: 2, mobile: true };
  const desktopFast = { width: 390, height: 700, dpr: 1.3, mobile: false, desktop: true };

  // Its own stream (Phone/Sharp, the defaults): nothing to announce.
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: phone });
  assert.equal(shown(), null);

  // Another phone joined with Desktop/Fast.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: desktopFast });
  assert.equal(shown(), 'Another phone changed the view to Desktop/Fast.');
  assert.deepEqual(stored(), [null, null], 'the choice of the other phone is not saved here');
  act(() => t.mock.timers.tick(5_100));
  assert.equal(shown(), null);

  // The same view again (the other phone rotated): no second notice.
  ws.receive({ t: 'view.started', streamId: 3, tabId: 'example', viewport: { ...desktopFast, width: 700, height: 390 } });
  assert.equal(shown(), null);

  // The stream ended for this phone; its next start reports its own saved choice again.
  ws.receive({ t: 'view.stopped', streamId: 3, reason: 'tab_closed' });
  act(() => t.mock.timers.tick(1_000));
  const retry = app.starts().at(-1);
  assert.deepEqual([retry.join, retry.viewport.desktop, retry.viewport.mobile], [true, undefined, true]);
});

/** Opens the Menu and returns one of its rows of choices (`set-display`, `set-sharpness`). */
function menuRow(app: ReturnType<typeof mountApp>, id: string) {
  if (!app.root.querySelector('.sheet.settings')) act(() => (app.root.querySelector('button[aria-label="Menu"]') as unknown as { click(): void }).click());
  const options = () => [...app.root.querySelector(`.sheet.settings #${id}`)!.parentElement!.querySelectorAll('[role="radio"]')];
  return {
    active: () => options().filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.textContent?.trim().split(' ')[0]),
    tap: (label: string) => act(() => (options().find((b) => b.textContent?.trim().startsWith(label)) as unknown as { click(): void }).click()),
  };
}

test('B-095 the first start of a page joins as the latest phone; once it viewed, its automatic starts (wake, reconnect) are marked rejoin and announce nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '', 'A', { 'tether.display.v1': 'desktop' });
  const ws = app.sockets[0]!;
  ws.accept();
  const shown = () => app.root.querySelector('.toast')?.textContent ?? null;
  const size = { width: 390, height: 700 };
  const desktop = { ...size, dpr: 2, mobile: false, desktop: true };
  const phoneFast = { ...size, dpr: 1.3, mobile: true };

  // A page that just loaded: an automatic start without `rejoin` (the latest phone takes over).
  const first = app.starts().at(-1);
  assert.deepEqual([first.join, first.rejoin, first.viewport.desktop], [true, undefined, true]);
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: desktop });
  assert.equal(shown(), null);
  // Another phone taps Phone and Fast.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: phoneFast });
  assert.equal(shown(), 'Another phone changed the view to Phone/Fast.');
  act(() => t.mock.timers.tick(5_100));
  assert.equal(shown(), null);

  // This phone goes to the background and comes back: its start is a rejoin (it still reports its saved choice).
  app.setVisibility('hidden');
  ws.receive({ t: 'view.stopped', streamId: 2, reason: 'client' });
  app.setVisibility('visible');
  const wake = app.starts().at(-1);
  assert.notEqual(wake.id, first.id);
  assert.deepEqual([wake.join, wake.rejoin, wake.viewport.desktop], [true, true, true]);
  // The bridge joins it to the stream as it is: shown again, and not announced a second time.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: phoneFast });
  assert.equal(shown(), null);
  assert.deepEqual(menuRow(app, 'set-display').active(), ['Phone']);
  assert.deepEqual(menuRow(app, 'set-sharpness').active(), ['Fast']);

  // Its socket drops and reconnects: a rejoin again.
  ws.drop(1006);
  t.mock.timers.tick(1_000);
  assert.equal(app.sockets.length, 2);
  app.sockets[1]!.accept();
  const back = app.starts().at(-1);
  assert.notEqual(back.id, wake.id);
  assert.deepEqual([back.join, back.rejoin, back.viewport.desktop], [true, true, true]);
  app.sockets[1]!.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: phoneFast });
  assert.equal(shown(), null);
  assert.deepEqual([app.item('tether.display.v1'), app.item('tether.sharpness.v1')], ['desktop', null], 'its saved choice is untouched');
});

test('B-098 a 1x screen asks for Sharp at 1.5x: above Fast, so every phone reads it as Sharp', (t) => {
  // The test window has no devicePixelRatio: a 1x screen.
  const app = mountApp(t, '', 'A');
  app.sockets[0]!.accept();
  assert.equal(app.starts().at(-1).viewport.dpr, 1.5);
});

test('B-098 a 1x screen still asks for Fast at its own 1x', (t) => {
  const app = mountApp(t, '', 'A', { 'tether.sharpness.v1': 'fast' });
  app.sockets[0]!.accept();
  assert.equal(app.starts().at(-1).viewport.dpr, 1);
});

test("G-026 a tap on the Display or Sharp shown because another phone chose it makes it this phone's own: saved, and sent once with take", (t) => {
  const app = mountApp(t, '', 'A');
  const ws = app.sockets[0]!;
  ws.accept();
  const size = { width: 390, height: 700 };
  const resizes = () => ws.sent.map((data) => JSON.parse(data)).filter((m) => m.t === 'view.resize' && m.take !== false);
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: { ...size, dpr: 2, mobile: true } });
  // Another phone chose Desktop/Fast: this phone shows it, its saved choice is still Phone/Sharp.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: { ...size, dpr: 1.3, mobile: false, desktop: true } });
  const display = menuRow(app, 'set-display');
  const sharpness = menuRow(app, 'set-sharpness');
  assert.deepEqual([display.active(), sharpness.active()], [['Desktop'], ['Fast']]);
  assert.deepEqual([app.item('tether.display.v1'), app.item('tether.sharpness.v1')], [null, null]);

  display.tap('Desktop');
  assert.equal(app.item('tether.display.v1'), 'desktop', 'the value shown is now its own choice');
  assert.equal(app.item('tether.sharpness.v1'), null, 'Sharp was not tapped');
  assert.equal(resizes().length, 1);
  assert.deepEqual([resizes()[0].take, resizes()[0].viewport.desktop, resizes()[0].viewport.dpr], [true, true, 1], 'Desktop/Fast as shown (Fast is 1x on the 1x test screen), taken over');
  display.tap('Desktop');
  assert.equal(resizes().length, 1, 'a second tap on its own choice does nothing');

  sharpness.tap('Fast');
  assert.equal(app.item('tether.sharpness.v1'), 'fast');
  assert.equal(resizes().length, 2);
  assert.deepEqual([resizes()[1].take, resizes()[1].viewport.desktop, resizes()[1].viewport.dpr], [true, true, 1]);
  sharpness.tap('Fast');
  assert.equal(resizes().length, 2);
  assert.deepEqual([display.active(), sharpness.active()], [['Desktop'], ['Fast']]);
});

/** A page that viewed its own Phone/Sharp stream, which another phone then changed to Desktop/Sharp (announced, notice gone). */
function viewedThenChanged(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '', 'A');
  const ws = app.sockets[0]!;
  ws.accept();
  const size = { width: 390, height: 700 };
  const desktopSharp = { ...size, dpr: 2, mobile: false, desktop: true };
  const phoneFast = { ...size, dpr: 1, mobile: true };
  ws.receive({ t: 'view.started', streamId: 1, tabId: 'example', viewport: { ...size, dpr: 1.5, mobile: true } });
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: desktopSharp });
  act(() => t.mock.timers.tick(5_100));
  const shown = () => app.root.querySelector('.toast')?.textContent ?? null;
  assert.equal(shown(), null);
  /** Display and Sharp as the Menu shows them. */
  const menu = () => [menuRow(app, 'set-display').active(), menuRow(app, 'set-sharpness').active()].flat();
  /** Every Display/Sharp choice (`view.resize` with `take`) sent on a socket: `[desktop, mobile, dpr]`. */
  const takes = (socket = ws) => socket.sent.map((data) => JSON.parse(data)).filter((m) => m.t === 'view.resize' && m.take === true).map((m) => [m.viewport.desktop, m.viewport.mobile, m.viewport.dpr]);
  return { app, ws, shown, menu, takes, desktopSharp, phoneFast };
}

test('B-095 a Sharp tap while the phone reconnects is not lost: its next start takes the stream over with it (no rejoin), and nothing is announced', (t) => {
  const { app, ws, shown, menu, takes, phoneFast } = viewedThenChanged(t);
  ws.drop(1006);
  assert.deepEqual(menu(), ['Phone', 'Sharp'], 'not viewing: its saved choice');
  menuRow(app, 'set-sharpness').tap('Fast');
  assert.equal(app.item('tether.sharpness.v1'), 'fast');
  assert.deepEqual(takes(), [], 'nothing can be sent now');

  t.mock.timers.tick(1_000);
  const next = app.sockets[1]!;
  next.accept();
  const start = app.starts().at(-1);
  assert.deepEqual([start.join, start.rejoin, start.viewport.desktop, start.viewport.mobile, start.viewport.dpr], [true, undefined, undefined, true, 1], 'the latest phone, with the tapped Fast (1x on the 1x test screen)');
  // The bridge resized the stream for every viewer.
  next.receive({ t: 'view.started', streamId: 3, tabId: 'example', viewport: phoneFast });
  assert.equal(shown(), null, 'its own choice is not announced as another phone\'s');
  assert.deepEqual(menu(), ['Phone', 'Fast']);

  // One tap, one takeover: the next wake is a rejoin again.
  app.setVisibility('hidden');
  next.receive({ t: 'view.stopped', streamId: 3, reason: 'client' });
  app.setVisibility('visible');
  const wake = app.starts().at(-1);
  assert.notEqual(wake.id, start.id);
  assert.deepEqual([wake.join, wake.rejoin], [true, true]);
});

test('B-095 a Display tap in the second before the retry of a closed tab is not lost: the retry takes the stream over with it (no rejoin)', (t) => {
  const { app, ws, shown, menu, desktopSharp } = viewedThenChanged(t);
  const before = app.starts().length;
  // The retry runs only on a page that is shown (the test document has no visibility by itself).
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  ws.receive({ t: 'view.stopped', streamId: 2, reason: 'tab_closed' });
  menuRow(app, 'set-display').tap('Desktop');
  assert.equal(app.item('tether.display.v1'), 'desktop');
  act(() => t.mock.timers.tick(1_000));
  assert.equal(app.starts().length, before + 1);
  const retry = app.starts().at(-1);
  assert.deepEqual([retry.join, retry.rejoin, retry.viewport.desktop, retry.viewport.dpr], [true, undefined, true, 1.5]);
  // Another phone started the stream first, at Desktop/Sharp 2x: the same Display and Sharp as tapped.
  ws.receive({ t: 'view.started', streamId: 3, tabId: 'example', viewport: desktopSharp });
  assert.equal(shown(), null);
  assert.deepEqual(menu(), ['Desktop', 'Sharp']);
});

test('B-095 a Sharp tap while a start is not answered yet is not lost: the stream that start joined as it is is asked to show the tap, and nothing is announced', (t) => {
  const { app, ws, shown, menu, takes, desktopSharp, phoneFast } = viewedThenChanged(t);
  // The phone wakes: a rejoin is on its way (the bridge has not answered).
  app.setVisibility('hidden');
  ws.receive({ t: 'view.stopped', streamId: 2, reason: 'client' });
  app.setVisibility('visible');
  const wake = app.starts().at(-1);
  assert.deepEqual([wake.join, wake.rejoin, wake.viewport.dpr], [true, true, 1.5]);
  menuRow(app, 'set-sharpness').tap('Fast');
  // Sent at once as before; the bridge drops it, this phone is not viewing yet (hub.ts `!s.viewing`).
  assert.deepEqual(takes(), [[undefined, true, 1]]);

  // The rejoin is answered: the stream as it is, Desktop/Sharp.
  ws.receive({ t: 'view.started', streamId: 2, tabId: 'example', viewport: desktopSharp });
  assert.equal(shown(), null, 'no "Another phone changed the view" for a stream nobody changed');
  assert.deepEqual(menu(), ['Phone', 'Fast'], 'the tap stays on screen');
  assert.deepEqual(takes(), [[undefined, true, 1], [undefined, true, 1]], 'sent again, now that the phone views the stream');
  // The echo of the takeover.
  ws.receive({ t: 'view.started', streamId: 3, tabId: 'example', viewport: phoneFast });
  assert.equal(shown(), null);
  assert.deepEqual(menu(), ['Phone', 'Fast']);
  assert.equal(takes().length, 2);
  // What another phone chooses after that is announced as usual.
  ws.receive({ t: 'view.started', streamId: 4, tabId: 'example', viewport: desktopSharp });
  assert.equal(shown(), 'Another phone changed the view to Desktop/Sharp.');
  assert.equal(takes().length, 2);
});

test('G-007 the outdated overlay has a Reload button that reloads the page', (t) => {
  const app = mountApp(t, '#token=t');
  let reloads = 0;
  Object.assign(app.location, { reload: () => void reloads++ });
  app.sockets[0]!.onopen!();
  app.sockets[0]!.drop(4002); // the bridge refuses this page's protocol version

  const overlay = app.root.querySelector('.overlay')!;
  assert.match(overlay.textContent ?? '', /different versions/);
  const buttons = [...overlay.querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => b.textContent?.trim()), ['Reload']);
  assert.equal(reloads, 0, 'nothing reloads by itself');
  act(() => buttons[0]!.click());
  assert.equal(reloads, 1);
  assert.equal(app.sockets.length, 1, 'the old page does not retry the handshake');
});

test('G-007 the Reload button takes taps although the overlay lets them through', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  assert.ok(/\.overlay \{[^}]*pointer-events: none/.test(css), 'the overlay lets touches through to the stream');
  assert.ok(/\.overlay-action \.pill \{[^}]*pointer-events: auto/.test(css), 'the button in it must take them');
});

test('G-007 the connecting and reconnecting overlays stay text only', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = mountApp(t, '#token=t');
  assert.equal(app.root.querySelector('.overlay')?.outerHTML, '<div class="overlay">Connecting…</div>');
  app.sockets[0]!.accept();
  app.sockets[0]!.drop(1006);
  assert.equal(app.root.querySelector('.overlay')?.outerHTML, '<div class="overlay">Reconnecting…</div>');
});

test('B-068 the approval banner is rendered before the chat sheet, which leaves it room at full height', (t) => {
  const app = mountApp(t, '#token=t');
  app.sockets[0]!.accept();
  app.sockets[0]!.receive({ t: 'agent.state', runningSessionIds: ['s1'], activeRunIds: [], pendingApprovals: [{ id: 'a', sessionId: 's1', kind: 'approval', app: 'Finder' }] });
  const banner = app.root.querySelector('.approval-banner');
  const chat = app.root.querySelector('.chat');
  assert.ok(banner && chat, 'the banner and the chat sheet are both shown');
  assert.equal(banner.parentElement, chat.parentElement, 'the CSS rule needs them to be siblings');
  assert.ok(banner.compareDocumentPosition(chat) & 4, 'the banner comes first (`.approval-banner ~ .chat`)');

  // The banner sits at top 58px, above the sheet (z-index 15 > 10): a full-height sheet must end below it.
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const landscapeAt = css.indexOf('@media (orientation: landscape)');
  const rule = /\.approval-banner ~ \.chat \{[^}]*max-height: calc\(100dvh - (\d+)px - env\(safe-area-inset-top\)( - env\(safe-area-inset-bottom\))?\)/.exec(css.slice(0, landscapeAt));
  assert.ok(rule, 'with the banner shown the sheet has a smaller max-height');
  assert.ok(Number(rule[1]) >= 58 + 60, `the sheet must start below a two-line banner (58 + 60 px), got ${rule[1]}`);
  // Landscape: the sheet is a side panel and the banner sits beside it, so its height is not capped.
  assert.match(css.slice(landscapeAt), /\.approval-banner ~ \.chat \{[^}]*max-height: none/);
});

test('B-061 a page dialog raised while a run-option picker is open is outside the inert app and above the picker', async (t) => {
  const app = mountApp(t, '', 'tok');
  app.sockets[0]!.accept();
  // A Model picker open, as from the chat's chip: it portals to <body> and makes #app inert.
  const doc = app.root.ownerDocument;
  const holder = doc.createElement('div');
  doc.body.appendChild(holder);
  t.after(() => act(() => render(null, holder)));
  const opts = {
    profiles: [],
    browserProfileId: null,
    defaultProfileId: null,
    skills: [],
    defaultModel: { provider: 'claude-code', modelId: 'claude-opus-5-5' },
    models: [{ ref: 'claude-code/claude-opus-5-5', provider: 'claude-code', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevels: ['low'], fastMode: false }],
  };
  act(() => render(h(RunControls, { opts, prefs: { profileId: null, model: null, effort: null, fast: false, skills: [] }, onChange: () => {} }), holder));
  await act(async () => {
    (holder.querySelector('.run-chip.model') as unknown as { click(): void }).click();
    await Promise.resolve();
  });
  const picker = doc.querySelector('.picker-scrim');
  assert.ok(picker, 'the picker is open');
  assert.equal(app.root.hasAttribute('inert'), true, 'the picker made the app inert');
  app.sockets[0]!.receive({ t: 'dialog.open', dialog: { id: 'd1', type: 'confirm', message: 'Continue?', url: 'https://a.test/' } });
  const dialog = doc.querySelector('.page-dialog');
  assert.ok(dialog, 'the dialog is shown');
  const ok = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'OK')!;
  for (let el: Element | null = ok; el; el = el.parentElement) assert.ok(!el.hasAttribute('inert'), `OK must not be inside an inert subtree (<${el.localName} id="${el.id}">)`);
  // Stacking: the dialog's scrim z-index is above the picker's.
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const zOf = (classes: Set<string>) => {
    let best = { n: 0, z: -1 };
    for (const m of css.matchAll(/^\s*((?:\.[a-z-]+)+) \{[^}]*z-index: (\d+)/gm)) {
      const sel = m[1]!.split('.').filter(Boolean);
      if (sel.every((c) => classes.has(c)) && sel.length >= best.n) best = { n: sel.length, z: Number(m[2]) };
    }
    return best.z;
  };
  const dz = zOf(new Set(dialog.className.split(/\s+/)));
  const pz = zOf(new Set(picker.className.split(/\s+/)));
  assert.ok(dz > pz, `dialog z-index ${dz} above the picker's ${pz}`);
  // Answering it works and removes it.
  act(() => (ok as unknown as { click(): void }).click());
  assert.ok(app.sockets[0]!.sent.map((d) => JSON.parse(d)).some((m) => m.t === 'dialog.respond' && m.dialogId === 'd1' && m.accept === true));
  assert.equal(doc.querySelector('.page-dialog'), null);
});

/** The app on a finished session of one model, with the requests of a type it sent. */
async function openChatApp(t: TestContext) {
  const app = mountApp(t, '#token=t');
  Object.assign(globalThis, { getComputedStyle: () => ({ getPropertyValue: () => '64px', paddingBottom: '0px', maxHeight: '700px' }) });
  const ws = app.sockets[0]!;
  ws.accept();
  const sent = (type: string) => ws.sent.map((d) => JSON.parse(d)).filter((m) => m.t === type);
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const reply = async (type: string, data: unknown) => {
    ws.receive({ t: 'result', id: sent(type).at(-1).id, ok: true, data });
    await flush();
  };
  const models = [
    { ref: 'claude-code/claude-opus-5-5', provider: 'claude-code', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevels: ['medium', 'high'], fastMode: false },
    { ref: 'openai-codex/gpt-6.2-sol', provider: 'openai-codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', thinkingLevels: ['medium', 'high'], fastMode: false },
  ];
  await reply('agent.options', { profiles: [{ id: 'p1', label: 'Home', connected: true }], browserProfileId: 'p1', defaultProfileId: 'p1', skills: [], defaultModel: { provider: 'claude-code', modelId: 'claude-opus-5-5' }, models });
  const event = (seq: number, kind: string, extra: object = {}) => ws.receive({ t: 'agent.event', event: { runId: 'r1', sessionId: 'sess00000001', seq, ts: seq, kind, ...extra } });
  event(1, 'started', { text: 'Find tea' });
  await act(async () => { await new Promise((r) => setTimeout(r, 350)); }); // follow-latest settles
  await reply('agent.history', { turns: [{ index: 0, startedAt: 1, user: 'Find tea', attachments: [], notes: [], steps: 0, answer: null, images: [] }], hasMore: false, session: { profileId: 'p1', model: { provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'medium' } } });
  const el = (sel: string) => app.root.querySelector(sel) as unknown as { click(): void; textContent: string; value: string; dispatchEvent(e: unknown): void } | null;
  const type = (text: string) => act(() => {
    const box = el('.composer textarea')!;
    box.value = text;
    box.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('input', { bubbles: true }));
  });
  return { app, ws, sent, flush, reply, event, el, type, end: () => event(2, 'done', { exitCode: 0 }), click: async (sel: string) => { act(() => el(sel)!.click()); await flush(); } };
}

test('queued messages of the open chat are listed above the composer, with Send now and remove', async (t) => {
  const c = await openChatApp(t);
  c.ws.receive({ t: 'agent.queued', items: [
    { id: 'q1', sessionId: 'sess00000001', text: 'Then buy it', at: 1 },
    { id: 'q2', sessionId: 'sess00000001', text: 'And milk', at: 2, held: 'stopped' },
    { id: 'q3', sessionId: 'another00001', text: 'Elsewhere', at: 3 },
  ] });
  const rows = () => [...c.app.root.querySelectorAll('.queued li')].map((li) => li.querySelector('.queued-text')!.textContent);
  assert.deepEqual(rows(), ['Then buy itQueued', 'And milkPaused: the run was stopped']);
  await c.click('.queued li .pill');
  assert.equal(c.sent('agent.queueSend')[0].queuedId, 'q1');
  c.ws.receive({ t: 'agent.queued', items: [{ id: 'q2', sessionId: 'sess00000001', text: 'And milk', at: 2 }] });
  await c.reply('agent.queueSend', { runId: null });
  assert.equal(c.el('.receipt')?.textContent, 'steeredThen buy it', 'a steered message shows in the run');
  await c.click('.queued li .queued-x');
  assert.equal(c.sent('agent.queueRemove')[0].queuedId, 'q2');
  c.ws.receive({ t: 'agent.queued', items: [] });
  assert.equal(c.el('.queued'), null);
});

test('another model in an existing chat: the next message starts a new session that carries this one on', async (t) => {
  const c = await openChatApp(t);
  assert.equal(c.el('.composer .run-chip.model'), null, 'not while the run goes on');
  c.end();
  await c.flush();
  assert.equal(c.el('.composer .run-chip.model')?.textContent, 'Opus 5.5', "the session's own model");
  const pick = async (name: string) => {
    await c.click('.composer .run-chip.model');
    const row = [...document.querySelectorAll('.picker .pick-row')].find((b) => b.textContent?.includes(name)) as HTMLElement;
    act(() => row.click());
    await c.flush();
  };
  await pick('GPT-6.2 Sol');
  assert.match(c.el('.move-note')?.textContent ?? '', /new session on GPT-6\.2 Sol/);
  await c.click('.move-note button');
  assert.equal(c.el('.move-note'), null, 'the choice can be taken back');
  await pick('GPT-6.2 Sol');
  c.type('Buy it');
  await act(async () => c.el('.composer')!.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('submit', { bubbles: true, cancelable: true })));
  const run = c.sent('agent.run').at(-1);
  assert.deepEqual(
    { prompt: run.prompt, sessionId: run.sessionId, continueFrom: run.continueFrom, model: run.model, profileId: run.profileId },
    { prompt: 'Buy it', sessionId: undefined, continueFrom: 'sess00000001', model: 'openai-codex/gpt-6.2-sol', profileId: 'p1' },
  );
  await c.reply('agent.run', { runId: 'r2' });
  assert.equal(c.el('.move-note'), null);
  assert.equal(c.el('.composer textarea')?.value, '');
});
