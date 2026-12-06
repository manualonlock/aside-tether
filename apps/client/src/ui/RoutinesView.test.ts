import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { AgentOptions, AgentSessionSummary, RoutineRun, RoutineSummary } from '@aside-tether/protocol';
import type { RoutineNav } from '../state/routines.ts';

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
const { RoutinesView } = await import('./RoutinesView.tsx');
jsx.deregister();

function mount(t: TestContext) {
  const { document, window, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const events = new EventTarget();
  Object.assign(window, { setInterval, clearInterval, setTimeout, clearTimeout });
  Object.assign(globalThis, {
    document,
    window,
    history: { state: null, pushState() {}, back() {} },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const root = document.getElementById('app')!;
  t.after(() => act(() => render(null, root)));
  const click = async (el: Element | null | undefined) => {
    assert.ok(el, 'element to click exists');
    await act(async () => {
      el.dispatchEvent(new DomEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  };
  return { document, root, click };
}

const opts: AgentOptions = { profiles: [], browserProfileId: null, defaultProfileId: null, skills: [], defaultModel: null, models: [] } as unknown as AgentOptions;
const prefs = { profileId: null, model: null, effort: null, fast: false, skills: [] };
const routine: RoutineSummary = {
  source: 'tether',
  id: 'r1',
  name: 'Inbox',
  prompt: 'check the inbox',
  schedule: { kind: 'daily', time: '09:00' },
  enabled: true,
  scheduleText: 'Daily · 09:00',
  nextRunAt: null,
  lastRun: null,
  runningRunId: null,
  runningSessionId: null,
  updatedAt: '2026-12-06T10:00:00.000Z',
} as unknown as RoutineSummary;

function conn(runs: RoutineRun[] = []) {
  return {
    timeZone: null,
    on: () => () => {},
    onState: () => () => {},
    request: async (t: string) => {
      if (t === 'routines.get') return { routine, runs };
      throw new Error(`unexpected ${t}`);
    },
  };
}

function view(t: TestContext, nav: RoutineNav, runs: RoutineRun[] = []) {
  const m = mount(t);
  const calls = { nav: [] as RoutineNav[], leave: 0, open: [] as AgentSessionSummary[] };
  const props = {
    conn: conn(runs),
    opts,
    prefs,
    nav,
    onNav: (n: RoutineNav) => calls.nav.push(n),
    onLeave: () => calls.leave++,
    stopping: () => false,
    onStop: () => {},
    onOpen: (s: AgentSessionSummary) => calls.open.push(s),
    onError: (e: string) => assert.fail(e),
  };
  return { ...m, calls, show: () => act(async () => render(h(RoutinesView as never, props), m.root)) };
}

const cancel = (root: Element) => [...root.querySelectorAll('.editor-actions button')].find((b) => b.textContent?.trim() === 'Cancel');

test('B-101 Cancel in an editor opened by "Repeat as routine…" goes back to the chat, not to the Routines list', async (t) => {
  const v = view(t, { kind: 'edit', seed: { name: 'Check inbox', prompt: 'check the inbox' }, fromChat: true });
  await v.show();
  await v.click(cancel(v.root));
  assert.equal(v.calls.leave, 1, 'the editor hands the way back to the chat');
  assert.deepEqual(v.calls.nav, [], 'it does not move inside Routines');
});

test('B-101 Cancel elsewhere is unchanged: a new routine goes to the list, an edit to its routine', async (t) => {
  const fresh = view(t, { kind: 'edit' });
  await fresh.show();
  await fresh.click(cancel(fresh.root));
  assert.deepEqual(fresh.calls.nav, [{ kind: 'list' }]);
  assert.equal(fresh.calls.leave, 0);
});

test('B-101 Cancel of an edit goes to its routine', async (t) => {
  const edit = view(t, { kind: 'edit', routine });
  await edit.show();
  await edit.click(cancel(edit.root));
  assert.deepEqual(edit.calls.nav, [{ kind: 'detail', id: 'r1', source: 'tether', name: 'Inbox' }]);
});

test('B-102 a past run opens its session; a run without one says so instead of a dead row', async (t) => {
  const runs: RoutineRun[] = [
    { id: 'a', startedAt: '2026-12-06T09:00:00.000Z', endedAt: '2026-12-06T09:01:00.000Z', status: 'ok', sessionId: 'sessOk000001', summary: 'Inbox is empty' },
    { id: 'b', startedAt: '2026-12-05T09:00:00.000Z', endedAt: '2026-12-05T09:00:01.000Z', status: 'failed', summary: 'could not start the run' },
  ];
  const v = view(t, { kind: 'detail', id: 'r1', source: 'tether', name: 'Inbox' }, runs);
  await v.show();
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const rows = [...v.root.querySelectorAll('button.run-row')];
  assert.equal(rows.length, 2);
  await v.click(rows[0]);
  assert.deepEqual(v.calls.open.map((s) => s.id), ['sessOk000001']);
  assert.ok(rows[1]!.hasAttribute('disabled'), 'a run without a session cannot be opened');
  assert.match(rows[1]!.textContent ?? '', /No session/, 'and says why');
});
