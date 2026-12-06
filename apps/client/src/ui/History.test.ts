import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { HistoryImage, HistoryTurn } from '@aside-tether/protocol';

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
const { HistoryTurns, ImageViewer, Markdown } = await import('./History.tsx');
jsx.deregister();

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const IMG = '/Users/x/.aside/u/0/sessions/2026-12-06_sessNote01/artifacts/shot.png';
const NOTE = ['Progress:', '', '```sh', 'echo NOTE_CODE', '```', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', `![shot](${IMG})`].join('\n');

function mount(t: TestContext) {
  const { document, Event: DomEvent, HTMLElement } = parseHTML('<html><body><div id="app"></div></body></html>');
  // linkedom has no table.rows / row.cells (tableText uses them).
  for (const [prop, sel] of [['rows', 'tr'], ['cells', 'th, td']] as const)
    Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get(this: Element) { return this.querySelectorAll(sel); } });
  const root = document.getElementById('app')!;
  const copied: string[] = [];
  const fetched: string[] = [];
  const events = new EventTarget();
  Object.assign(globalThis, {
    document,
    history: { state: null, pushState() {}, back() {} },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s: string) => void copied.push(s) } } });
  const conn = { fetchMedia: (path: string) => (fetched.push(path), Promise.resolve(`blob:${path}`)) } as never;
  t.after(() => act(() => render(null, root)));
  const click = async (el: Element | null | undefined) => {
    assert.ok(el, 'element to click exists');
    await act(async () => {
      el.dispatchEvent(new DomEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  };
  return { document, root, conn, copied, fetched, click };
}

const turn = (over: Partial<HistoryTurn>): HistoryTurn =>
  ({ index: 0, user: 'q', attachments: [], notes: [], steps: 1, images: [], answer: null, startedAt: 1, ...over }) as HistoryTurn;

for (const shape of ['notes', 'trail'] as const) {
  test(`B-001 a folded Steps note (${shape}) wires Copy, Reader and session images like an answer`, async (t) => {
    const { document, root, conn, copied, fetched, click } = mount(t);
    const tr = shape === 'notes' ? turn({ notes: [NOTE] }) : turn({ notes: [NOTE], trail: [{ kind: 'note', text: NOTE }, { kind: 'step', text: 'Clicked' }] });
    await act(async () => render(h(HistoryTurns, { conn, turns: [tr], tabs: [], onImage: () => {} }), root));
    await click(root.querySelector('.steps summary'));
    const note = root.querySelector('.note.md')!;
    assert.ok(note, 'the note renders once unfolded');
    await act(async () => {
      await Promise.resolve();
    });
    assert.deepEqual(fetched, ['sessNote01/artifacts/shot.png'], 'the inline session image is fetched with auth');
    assert.equal(note.querySelector('[data-media] img')?.getAttribute('src'), 'blob:sessNote01/artifacts/shot.png');
    await click(note.querySelector('.code-block [data-act="copy"]'));
    assert.deepEqual(copied, ['echo NOTE_CODE'], 'Copy code writes the note code to the clipboard');
    await click(note.querySelector('.code-block [data-act="open"]'));
    assert.equal(document.querySelectorAll('.reader.reader-code').length, 1, 'the code reader opens');
    await click(document.querySelector('.reader [aria-label="Close reader"]'));
    await click(note.querySelector('.md-table [data-act="open"]'));
    assert.equal(document.querySelectorAll('.reader.reader-table').length, 1, 'the table reader opens');
  });
}

/** A chat-like host: the image viewer belongs to the chat, the reader is opened from the answer. */
function Host({ conn }: { conn: never }) {
  const [viewing, setViewing] = useState<HistoryImage | null>(null);
  return h('div', { class: 'chat' }, [
    h(Markdown, { conn, text: `Answer\n\n![shot](${IMG})`, class: 'bubble agent md', onImage: setViewing, actions: true }),
    viewing && h(ImageViewer, { conn, img: viewing, onClose: () => setViewing(null) }),
  ]);
}

const zIndex = (sel: string) => Number(new RegExp(`\\n\\${sel} \\{[^}]*z-index: (\\d+)`).exec(css)?.[1]);

test('B-002 the image viewer opened inside the Answer reader is the top layer; closing it returns to the reader', async (t) => {
  const { document, root, conn, click } = mount(t);
  await act(async () => render(h(Host, { conn }), root));
  await click(root.querySelector('[aria-label="Open answer in reader"]'));
  const reader = document.querySelector('.reader')!;
  assert.ok(reader, 'the answer reader is open');
  await click(reader.querySelector('[data-media]'));
  const viewer = document.querySelector('.viewer')!;
  assert.ok(viewer, 'the viewer opens');
  assert.equal(viewer.parentElement, document.body, 'the viewer is portalled to <body>, outside the chat');
  assert.ok(reader.parentElement === document.body, 'the reader is portalled to <body>');
  assert.ok(zIndex('.viewer') > zIndex('.reader'), `viewer z-index ${zIndex('.viewer')} is above the reader's ${zIndex('.reader')}`);
  await click(viewer.querySelector('.viewer-bar button'));
  assert.equal(document.querySelectorAll('.viewer').length, 0, 'the viewer closes');
  assert.equal(document.querySelectorAll('.reader').length, 1, 'the reader is still open under it');
});

const TABLE_ANSWER = ['| shot | note |', '|---|---|', `| ![shot](${IMG}) | hello |`].join('\n');

test('B-054 an inline image in a table loads in the Table reader (also when it was opened first) and opens the viewer on tap', async (t) => {
  const { document, root, click } = mount(t);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const fetched: string[] = [];
  const conn = { fetchMedia: (path: string) => (fetched.push(path), held.then(() => `blob:${path}`)) } as never;
  const viewed: string[] = [];
  await act(async () => render(h(Markdown, { conn, text: TABLE_ANSWER, class: 'bubble agent md', onImage: (img: HistoryImage) => viewed.push(img.path), actions: true }), root));
  await click(root.querySelector('.md-table [data-act="open"]'));
  const reader = document.querySelector('.reader.reader-table')!;
  assert.ok(reader, 'the table reader opens before the image has loaded');
  await act(async () => {
    release();
    await held;
    await Promise.resolve();
  });
  assert.equal(root.querySelector('.bubble [data-media] img')?.getAttribute('src'), 'blob:sessNote01/artifacts/shot.png', 'the bubble image loads');
  assert.equal(reader.querySelector('[data-media] img')?.getAttribute('src'), 'blob:sessNote01/artifacts/shot.png', 'the reader image loads too');
  await click(reader.querySelector('[data-media]'));
  assert.deepEqual(viewed, ['sessNote01/artifacts/shot.png'], 'tapping the image in the reader opens the viewer');
});

test('B-055 the Answer reader and a nested Code reader each keep their own font size', async (t) => {
  const { document, root, conn, click } = mount(t);
  const store = new Map<string, string>();
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } });
  await act(async () => render(h(Markdown, { conn, text: 'Answer\n\n```sh\necho hi\n```', class: 'bubble agent md', onImage: () => {}, actions: true }), root));
  await click(root.querySelector('[aria-label="Open answer in reader"]'));
  const answer = document.querySelector('.reader.reader-md')!;
  await click(answer.querySelector('.code-block [data-act="open"]'));
  const code = document.querySelector('.reader.reader-code')!;
  await click(code.querySelector('[aria-label="Bigger text"]'));
  await click(code.querySelector('[aria-label="Bigger text"]'));
  assert.deepEqual(JSON.parse(store.get('tether.readerFont')!), { md: 17, code: 15 });
  await click(code.querySelector('[aria-label="Close reader"]'));
  await click(answer.querySelector('[aria-label="Bigger text"]'));
  assert.deepEqual(JSON.parse(store.get('tether.readerFont')!), { md: 18, code: 15 }, 'the Answer reader keeps the code size');
  await click(answer.querySelector('.code-block [data-act="open"]'));
  assert.equal((document.querySelector('.reader.reader-code .reader-body') as HTMLElement).style.fontSize, '15px');
});
