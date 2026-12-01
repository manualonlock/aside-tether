import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

function mountApp(t: TestContext, hash = '') {
  const { document, HTMLCanvasElement } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  HTMLCanvasElement.prototype.getContext = () => ({ setTransform() {}, fillRect() {} });
  const location = new URL(`https://bridge.test/?tab=example${hash}`);
  const tokens = new Map<string, string>();
  const sockets: FakeSocket[] = [];
  const window = Object.assign(new EventTarget(), { setTimeout, setInterval });
  class FakeSocket {
    onopen?: () => void;
    onclose?: (event: { code: number }) => void;
    closed = false;
    sent: string[] = [];
    constructor() { sockets.push(this); }
    send(data: string) { this.sent.push(data); }
    close() {
      this.closed = true;
      this.onclose?.({ code: 1000 });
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
