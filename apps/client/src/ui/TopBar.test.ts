import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { PageState, UrlSuggestion } from '@aside-tether/protocol';

// Node's test runner strips types from .ts, but needs a JSX transform for the .tsx components.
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
const { TopBar } = await import('./TopBar.tsx');
jsx.deregister();

/** linkedom has no focus, caret or selection: give the field the browser's behaviour for those. */
function withCaret(document: Document, el: HTMLInputElement) {
  let value = '';
  let sel: [number, number] = [0, 0];
  let focused = false;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: () => value,
    // Setting the value from script puts the caret at the end, as in a browser.
    set: (v: string) => {
      if (v === value) return;
      value = String(v);
      sel = [value.length, value.length];
    },
  });
  Object.defineProperty(el, 'selectionStart', { configurable: true, get: () => sel[0] });
  Object.defineProperty(el, 'selectionEnd', { configurable: true, get: () => sel[1] });
  el.setSelectionRange = (a: number | null, b: number | null) => void (sel = [a ?? 0, b ?? 0]);
  el.select = () => void (sel = [0, value.length]);
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => (focused ? el : document.body) });
  return {
    focus: () => (focused = true),
    sel: () => sel,
    /** Type one character the way a keyboard does: it replaces the selection. */
    type: (ch: string) => {
      const v = value.slice(0, sel[0]) + ch + value.slice(sel[1]);
      const caret = sel[0] + ch.length;
      value = v;
      sel = [caret, caret];
    },
    backspace: () => {
      const from = sel[0] === sel[1] ? Math.max(0, sel[0] - 1) : sel[0];
      value = value.slice(0, from) + value.slice(sel[1]);
      sel = [from, from];
    },
  };
}

async function mount(t: TestContext, suggestions: UrlSuggestion[]) {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  Object.assign(globalThis, { document, requestAnimationFrame: () => 0 });
  const goto: (string | undefined)[] = [];
  const page = { tabId: 'a', url: 'https://a.test/', title: 'A', canGoBack: false, canGoForward: false, loading: false } as unknown as PageState;
  t.after(() => act(() => render(null, root)));
  await act(async () =>
    render(
      h(TopBar, {
        page,
        tabCount: 2,
        status: { tone: 'ok', label: 'ok' },
        keyboardOpen: false,
        onNav: (action: string, url?: string) => void (action === 'goto' && goto.push(url)),
        onTabs() {},
        onSettings() {},
        onKeyboard() {},
        tabs: [],
        onSuggest: async () => suggestions,
        onSwitchTab() {},
      }),
      root,
    ),
  );
  const input = root.querySelector('input[name="u"]') as unknown as HTMLInputElement;
  const caret = withCaret(document as unknown as Document, input);
  // linkedom forms have no `elements`; submit blurs the field through it.
  Object.defineProperty(root.querySelector('form.url')!, 'elements', { value: { namedItem: () => input } });
  const fire = async (type: string, init: Record<string, unknown> = {}) => {
    await act(async () => {
      const e = new DomEvent(type, { bubbles: true, cancelable: true });
      Object.assign(e, init);
      input.dispatchEvent(e);
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  await act(async () => caret.focus());
  await fire('focus');
  input.select(); // what onFocus does on the next frame: typing replaces the whole address
  // The suggestion debounce: wait for the reply before the next key, like a person typing.
  const settle = () => act(() => new Promise((r) => setTimeout(r, 120)));
  const type = async (text: string) => {
    for (const ch of text) {
      caret.type(ch);
      await fire('input', { inputType: 'insertText', isComposing: false });
      await settle();
    }
  };
  const backspace = async () => {
    caret.backspace();
    await fire('input', { inputType: 'deleteContentBackward', isComposing: false });
    await settle();
  };
  const submit = () => act(async () => void root.querySelector('form.url')!.dispatchEvent(new DomEvent('submit', { bubbles: true, cancelable: true })));
  return { input, caret, type, backspace, submit, goto };
}

const B: UrlSuggestion[] = [{ url: 'https://b.test', title: 'B', source: 'history' } as UrlSuggestion];

test('B-036 typing exactly the suggested address navigates to what was typed, not the address twice', async (t) => {
  const { input, caret, type, submit, goto } = await mount(t, B);
  await type('b');
  assert.equal(input.value, 'b.test', 'the completion is offered after b');
  assert.deepEqual(caret.sel(), [1, 6], 'and selected');
  await type('.');
  assert.equal(input.value, 'b.test');
  assert.deepEqual(caret.sel(), [2, 6], 'a key that matches the completion keeps the rest selected');
  await type('test');
  assert.equal(input.value, 'b.test');
  await submit();
  assert.deepEqual(goto, ['b.test']);
});

test('B-036 typing past the completion drops it, Backspace removes it without re-completing', async (t) => {
  const { input, caret, type, backspace, submit, goto } = await mount(t, B);
  await type('b.t');
  assert.equal(input.value, 'b.test');
  assert.deepEqual(caret.sel(), [3, 6]);
  await backspace();
  assert.equal(input.value, 'b.t', 'Backspace removes the selected completion');
  await type('estx');
  assert.equal(input.value, 'b.testx', 'a key past the completion is kept as typed');
  await submit();
  assert.deepEqual(goto, ['b.testx']);
});
