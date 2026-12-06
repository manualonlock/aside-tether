import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { UrlSuggestion } from '@aside-tether/protocol';
import { BookmarkMemory } from '../state/bookmarks.ts';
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
const { TabSheet } = await import('./TabSheet.tsx');
jsx.deregister();

async function mount(t: TestContext, suggestions: UrlSuggestion[]) {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  Object.assign(globalThis, { document, requestAnimationFrame: () => 0 });
  const opened: string[] = [];
  t.after(() => act(() => render(null, root)));
  await act(async () =>
    render(
      h(TabSheet, {
        tabs: [],
        currentTabId: null,
        opts: null,
        profileId: null,
        pendingProfileId: null,
        agentTabId: null,
        busy: null,
        mode: 'tabs',
        onMode() {},
        loadBookmarks: async () => [],
        bookmarkMemory: new BookmarkMemory(),
        onSuggest: async () => suggestions,
        onOpenUrl: (url: string) => void opened.push(url),
        onProfile() {},
        onActivate() {},
        onClose() {},
        onHint() {},
        onDismiss() {},
        showShortcuts: false,
      }),
      root,
    ),
  );
  const input = root.querySelector('input[name="new-tab-url"]') as unknown as HTMLInputElement;
  const caret = withCaret(document as unknown as Document, input);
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
  const settle = () => act(() => new Promise((r) => setTimeout(r, 120)));
  /** Type keys one by one; `pause` waits for the suggestion reply after each, like a slow typist. */
  const type = async (text: string, pause = true) => {
    for (const ch of text) {
      caret.type(ch);
      await fire('input', { inputType: 'insertText', isComposing: false });
      if (pause) await settle();
    }
  };
  const submit = () => act(async () => void root.querySelector('form.side-search')!.dispatchEvent(new DomEvent('submit', { bubbles: true, cancelable: true })));
  return { input, caret, type, submit, opened };
}

const BRAVO: UrlSuggestion[] = [{ url: 'https://bravo.example', title: 'Bravo', source: 'history' } as UrlSuggestion];

test('B-043 typing on over a completion that arrived between keys keeps it selected, Enter opens it', async (t) => {
  const { input, caret, type, submit, opened } = await mount(t, BRAVO);
  await type('br');
  assert.equal(input.value, 'bravo.example', 'the reply completes the address');
  assert.deepEqual(caret.sel(), [2, 13], 'with the rest selected');
  await type('a');
  assert.deepEqual(caret.sel(), [3, 13], 'a key matching the completion keeps the rest selected');
  await type('vo');
  assert.equal(input.value, 'bravo.example', 'not bravo.examplevo');
  await submit();
  assert.deepEqual(opened, ['bravo.example']);
});

test('B-065 the tab panel\'s completion keeps the suggestion\'s capitals and what was typed', async (t) => {
  const { input, type, submit, opened } = await mount(t, [{ url: 'https://github.com/Microsoft/TypeScript', title: 'TypeScript', source: 'history' } as UrlSuggestion]);
  await type('GITHUB.com/Micro');
  assert.equal(input.value, 'GITHUB.com/Microsoft/TypeScript');
  await submit();
  assert.deepEqual(opened, ['github.com/Microsoft/TypeScript'], 'Enter opens the suggestion as suggested (B-075)');
});

test('B-075 the tab panel opens the suggestion\'s own address when its completion is accepted', async (t) => {
  const { input, type, submit, opened } = await mount(t, [{ url: 'https://docs.example.org/Guide/GettingStarted', title: 'Guide', source: 'history' } as UrlSuggestion]);
  await type('docs.example.org/g');
  assert.equal(input.value, 'docs.example.org/guide/GettingStarted');
  await submit();
  assert.deepEqual(opened, ['docs.example.org/Guide/GettingStarted']);
});
