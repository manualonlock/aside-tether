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
jsx.deregister();

const capabilities = { driver: 'repl', touch: false, dialogs: true, mobileEmulation: false, maxFps: 15, agent: true };

function mountApp(t: TestContext, hash = '') {
  const { document, HTMLCanvasElement, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  HTMLCanvasElement.prototype.getContext = () => ({ setTransform() {}, fillRect() {} });
  const location = new URL(`https://bridge.test/?tab=example${hash}`);
  const tokens = new Map<string, string>();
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
  assert.deepEqual([app.storedToken(), app.location.hash], ['new', '']);
  assert.equal(app.sockets.length, 2);
  assert.equal(app.sockets[0]!.closed, true);
  app.sockets[1]!.onopen!();
  assert.equal(JSON.parse(app.sockets[1]!.sent[0]!).token, 'new');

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
  const rule = /\.approval-banner ~ \.chat \{[^}]*max-height: calc\(100dvh - (\d+)px - env\(safe-area-inset-top\)\)/.exec(css.slice(0, landscapeAt));
  assert.ok(rule, 'with the banner shown the sheet has a smaller max-height');
  assert.ok(Number(rule[1]) >= 58 + 60, `the sheet must start below a two-line banner (58 + 60 px), got ${rule[1]}`);
  // Landscape: the sheet is a side panel and the banner sits beside it, so its height is not capped.
  assert.match(css.slice(landscapeAt), /\.approval-banner ~ \.chat \{[^}]*max-height: none/);
});
