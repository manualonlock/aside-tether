import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { PageState, UrlSuggestion } from '@aside-tether/protocol';
import { withCaret } from './caret-dom.ts';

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

async function mount(t: TestContext, suggestions: UrlSuggestion[] | (() => Promise<UrlSuggestion[]>), pageUrl = 'https://a.test/') {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  Object.assign(globalThis, { document, requestAnimationFrame: () => 0 });
  const goto: (string | undefined)[] = [];
  const page = { tabId: 'a', url: pageUrl, title: 'A', canGoBack: false, canGoForward: false, loading: false } as unknown as PageState;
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
        onSuggest: typeof suggestions === 'function' ? suggestions : async () => suggestions,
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
  return { input, caret, type, backspace, submit, goto, fire };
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

/** A suggestion reply the test lets through when it wants, as on a slow connection. */
function heldReply(items: UrlSuggestion[]) {
  const waiting: (() => void)[] = [];
  return {
    suggest: () => new Promise<UrlSuggestion[]>((r) => waiting.push(() => r(items))),
    release: () => act(async () => void waiting.splice(0).forEach((go) => go())),
  };
}

test('B-036 a late suggestion does not complete once the caret left the end of the field', async (t) => {
  const reply = heldReply(B);
  const { input, caret, type, submit, goto } = await mount(t, reply.suggest);
  await type('b');
  assert.equal(input.value, 'b', 'the reply is still on its way');
  input.setSelectionRange(0, 0); // the user moves the caret to the start
  await reply.release();
  assert.equal(input.value, 'b', 'the late reply leaves the field alone');
  assert.deepEqual(caret.sel(), [0, 0]);
  await type('x');
  assert.equal(input.value, 'xb');
  await submit();
  assert.deepEqual(goto, ['xb']);
});

test('B-036 a late suggestion does not complete while a keyboard composition is in progress', async (t) => {
  const reply = heldReply(B);
  const { input, type, fire } = await mount(t, reply.suggest);
  await type('b');
  await fire('compositionstart');
  await reply.release();
  assert.equal(input.value, 'b', 'nothing is added in the middle of a composition');
  await fire('compositionend');
});

test('B-065 a completion keeps the suggestion\'s capitals, Enter opens exactly that address', async (t) => {
  const { input, type, submit, goto } = await mount(t, [{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Video', source: 'history' } as UrlSuggestion]);
  await type('youtube.com/w');
  assert.equal(input.value, 'youtube.com/watch?v=dQw4w9WgXcQ');
  await submit();
  assert.deepEqual(goto, ['youtube.com/watch?v=dQw4w9WgXcQ']);
});

test('B-075 Enter on a shown completion opens the suggestion\'s own address, not the field re-cased by what was typed', async (t) => {
  const { input, type, submit, goto } = await mount(t, [{ url: 'https://docs.example.org/Guide/GettingStarted', title: 'Guide', source: 'history' } as UrlSuggestion]);
  await type('docs.example.org/g');
  assert.equal(input.value, 'docs.example.org/guide/GettingStarted', 'the field keeps what was typed');
  await submit();
  assert.deepEqual(goto, ['docs.example.org/Guide/GettingStarted']);
});

test('B-075 a capitalised host typed before the completion opens the address as suggested', async (t) => {
  const { input, caret, type, submit, goto } = await mount(t, [{ url: 'https://github.com/microsoft/TypeScript', title: 'TS', source: 'history' } as UrlSuggestion]);
  await type('GitHub.com/m');
  assert.equal(input.value, 'GitHub.com/microsoft/TypeScript');
  caret.focus(); // ArrowRight: the caret goes to the end, the completion stays
  input.setSelectionRange(input.value.length, input.value.length);
  await submit();
  assert.deepEqual(goto, ['github.com/microsoft/TypeScript']);
});

test('B-075 an edited completion opens what the field holds', async (t) => {
  const { input, type, backspace, submit, goto } = await mount(t, [{ url: 'https://docs.example.org/Guide/GettingStarted', title: 'Guide', source: 'history' } as UrlSuggestion]);
  await type('docs.example.org/g');
  await backspace();
  assert.equal(input.value, 'docs.example.org/g');
  await submit();
  assert.deepEqual(goto, ['docs.example.org/g']);
});

test('B-075 a completion cancelled by leaving the field is forgotten: Enter after refocusing opens the field text', async (t) => {
  const { input, caret, type, submit, goto, fire } = await mount(
    t,
    [{ url: 'https://docs.example.org/Guide/GettingStarted', title: 'Guide', source: 'history' } as UrlSuggestion],
    'https://docs.example.org/guide/GettingStarted',
  );
  await type('https://docs.example.org/g');
  assert.equal(input.value, 'https://docs.example.org/guide/GettingStarted');
  await fire('blur'); // Cancel: the field shows the page's address again, which equals the completion's text
  await act(async () => caret.focus());
  await fire('focus');
  assert.equal(input.value, 'https://docs.example.org/guide/GettingStarted');
  await submit();
  assert.deepEqual(goto, ['https://docs.example.org/guide/GettingStarted']);
});
