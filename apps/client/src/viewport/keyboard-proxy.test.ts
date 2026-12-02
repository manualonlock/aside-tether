import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { BridgeConnection } from '../net/connection.ts';
import { KEYBOARD_TEXT_CHUNK } from './keyboard-text.ts';

// Node's test runner strips types from .ts, but needs a JSX transform for the .tsx.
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
const { KeyboardProxy } = await import('./KeyboardProxy.tsx');
jsx.deregister();

type Sent = { t: string; streamId: number; text?: string; key?: string };

/** The proxy mounted with an open keyboard stream; `fire` dispatches an event the way a browser does. */
function mountProxy(t: TestContext, streamId: number | null = 7) {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  Object.assign(globalThis, { document });
  const sent: Sent[] = [];
  const errors: string[] = [];
  const conn = { keyboard: { id: streamId }, send: (msg: Sent) => (sent.push(msg), null) } as unknown as BridgeConnection;
  act(() => render(h(KeyboardProxy, { conn, open: false, onClose: () => {}, onError: (m: string) => errors.push(m) }), root));
  t.after(() => act(() => render(null, root)));
  const ta = root.querySelector('textarea')!;
  // linkedom has no selection API; the proxy only parks the caret after the sentinel.
  Object.assign(ta, { setSelectionRange() {} });
  const fire = (type: string, init: Record<string, unknown> = {}) => {
    const event = Object.assign(new DomEvent(type, { bubbles: true, cancelable: true }), init);
    ta.dispatchEvent(event);
    return event as Event;
  };
  return { ta, sent, errors, fire, texts: () => sent.filter((m) => m.t === 'input.text').map((m) => m.text) };
}

const transfer = (text: string) => ({ getData: (type: string) => (type === 'text/plain' ? text : '') });

test('G-016 a paste into the keyboard proxy is sent as one input.text', (t) => {
  const { sent, fire } = mountProxy(t);
  const event = fire('beforeinput', { inputType: 'insertFromPaste', data: 'hello', dataTransfer: null });
  assert.deepEqual(sent, [{ t: 'input.text', streamId: 7, text: 'hello' }]);
  assert.equal(event.defaultPrevented, true, 'the pasted text must not pile up in the proxy');
});

test('G-016 a paste that carries its text only in dataTransfer is sent', (t) => {
  const { texts, fire } = mountProxy(t);
  fire('beforeinput', { inputType: 'insertFromPaste', data: null, dataTransfer: transfer('from the clipboard') });
  assert.deepEqual(texts(), ['from the clipboard']);
});

test('G-016 a paste longer than the chunk limit goes out in ordered chunks that add up to the text', (t) => {
  const { sent, texts, fire } = mountProxy(t);
  const pasted = `${'a'.repeat(KEYBOARD_TEXT_CHUNK - 1)}😀${'b'.repeat(KEYBOARD_TEXT_CHUNK)}Ж`;
  fire('beforeinput', { inputType: 'insertFromPaste', data: pasted, dataTransfer: null });
  const parts = texts();
  assert.ok(parts.length > 1, `expected several chunks, got ${parts.length}`);
  assert.ok(parts.every((part) => part!.length <= KEYBOARD_TEXT_CHUNK), 'no chunk is over the limit');
  assert.equal(parts.join(''), pasted);
  assert.ok(sent.every((m) => m.t === 'input.text' && m.streamId === 7));
});

test('G-016 a drop with dataTransfer text is sent', (t) => {
  const { sent, fire } = mountProxy(t);
  const event = fire('beforeinput', { inputType: 'insertFromDrop', data: null, dataTransfer: transfer('dropped text') });
  assert.deepEqual(sent, [{ t: 'input.text', streamId: 7, text: 'dropped text' }]);
  assert.equal(event.defaultPrevented, true);
});

test('G-016 an empty paste or drop sends nothing', (t) => {
  const { sent, fire } = mountProxy(t);
  fire('beforeinput', { inputType: 'insertFromPaste', data: '', dataTransfer: null });
  fire('beforeinput', { inputType: 'insertFromPaste', data: null, dataTransfer: null });
  fire('beforeinput', { inputType: 'insertFromPaste', data: null, dataTransfer: transfer('') });
  fire('beforeinput', { inputType: 'insertFromDrop', data: null, dataTransfer: transfer('') });
  fire('paste', { clipboardData: transfer('') });
  fire('paste', { clipboardData: null });
  assert.deepEqual(sent, []);
});

test('G-016 a paste event with no beforeinput after it is sent once and kept out of the proxy', (t) => {
  const { sent, fire } = mountProxy(t);
  const event = fire('paste', { clipboardData: transfer('hello') });
  assert.deepEqual(sent, [{ t: 'input.text', streamId: 7, text: 'hello' }]);
  assert.equal(event.defaultPrevented, true, 'else the browser inserts the text into the proxy and it is never sent');
});

test('G-016 a paste event followed by its beforeinput is not sent twice', async (t) => {
  const { texts, fire } = mountProxy(t);
  fire('paste', { clipboardData: transfer('hello') });
  fire('beforeinput', { inputType: 'insertFromPaste', data: 'hello', dataTransfer: null });
  assert.deepEqual(texts(), ['hello']);
  // The next paste is a new one: both of its events again make one message.
  await new Promise((resolve) => setTimeout(resolve, 5));
  fire('paste', { clipboardData: transfer('hello') });
  fire('beforeinput', { inputType: 'insertFromPaste', data: 'hello', dataTransfer: null });
  assert.deepEqual(texts(), ['hello', 'hello']);
});

test('G-016 a beforeinput paste with no paste event before it is still sent after an earlier paste event', async (t) => {
  const { texts, fire } = mountProxy(t);
  fire('paste', { clipboardData: transfer('one') });
  await new Promise((resolve) => setTimeout(resolve, 5));
  fire('beforeinput', { inputType: 'insertFromPaste', data: 'two', dataTransfer: null });
  assert.deepEqual(texts(), ['one', 'two']);
});

test('G-016 a paste with no keyboard stream sends nothing and does not throw', (t) => {
  const { sent, fire } = mountProxy(t, null);
  fire('beforeinput', { inputType: 'insertFromPaste', data: 'hello', dataTransfer: null });
  fire('paste', { clipboardData: transfer('hello') });
  assert.deepEqual(sent, []);
});

test('G-016 typed text, composition and keys are handled as before', (t) => {
  const { sent, fire } = mountProxy(t);
  fire('beforeinput', { inputType: 'insertText', data: 'a' });
  fire('beforeinput', { inputType: 'insertReplacementText', data: 'word' });
  fire('beforeinput', { inputType: 'insertLineBreak', data: null });
  fire('beforeinput', { inputType: 'deleteContentBackward', data: null });
  fire('beforeinput', { inputType: 'deleteContentForward', data: null });
  fire('compositionstart');
  fire('beforeinput', { inputType: 'insertCompositionText', data: 'при' });
  // A paste in the middle of a composition is left to the browser, like every other input then.
  const paste = fire('paste', { clipboardData: transfer('mid') });
  const before = fire('beforeinput', { inputType: 'insertFromPaste', data: 'mid', dataTransfer: null });
  fire('compositionend', { data: 'привет' });
  fire('keydown', { key: 'Enter' });
  fire('keydown', { key: 'a' });
  assert.equal(paste.defaultPrevented, false);
  assert.equal(before.defaultPrevented, false);
  assert.deepEqual(sent, [
    { t: 'input.text', streamId: 7, text: 'a' },
    { t: 'input.text', streamId: 7, text: 'word' },
    { t: 'input.key', streamId: 7, key: 'Enter' },
    { t: 'input.key', streamId: 7, key: 'Backspace' },
    { t: 'input.key', streamId: 7, key: 'Delete' },
    { t: 'input.text', streamId: 7, text: 'привет' },
    { t: 'input.key', streamId: 7, key: 'Enter' },
  ]);
});
