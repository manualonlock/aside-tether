import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import ts from 'typescript';
import type { AgentOptions } from '@aside-tether/protocol';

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
const { RunControls } = await import('./RunOptions.tsx');
jsx.deregister();

const CLAUDE_ORANGE = '#D97757';

function mount(t: TestContext) {
  const { document, Event: DomEvent } = parseHTML('<html><body><div id="app"></div></body></html>');
  const events = new EventTarget();
  Object.assign(globalThis, {
    document,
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

const opts: AgentOptions = {
  profiles: [],
  browserProfileId: null,
  defaultProfileId: null,
  skills: [],
  defaultModel: { provider: 'claude-code', modelId: 'claude-opus-5-5' },
  models: [
    { ref: 'claude-code/claude-opus-5-5', provider: 'claude-code', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevels: ['low', 'medium', 'high'], fastMode: true },
    { ref: 'openai-codex/gpt-6.2-sol', provider: 'openai-codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', thinkingLevels: ['low', 'medium', 'high'], fastMode: false },
  ],
};

// B-045: the "Aside default" row carried the Claude logo of the provider it happens to resolve to.
test('model picker: "Aside default" has a neutral icon, Codex models are their own group without the Claude logo', async (t) => {
  const { document, root, click } = mount(t);
  const prefs = { profileId: null, model: null, effort: null, fast: false, skills: [] };
  await act(async () => render(h(RunControls, { opts, prefs, onChange: () => {} }), root));
  await click(root.querySelector('.run-chip.model'));
  const rows = [...document.querySelectorAll('.pick-row')];
  const row = (label: string) => rows.find((r) => r.querySelector('.pick-text')?.textContent?.startsWith(label));
  const fills = (el: Element | undefined) => [...(el?.querySelectorAll('.pick-icon [fill]') ?? [])].map((p) => p.getAttribute('fill'));

  const def = row('Aside default');
  assert.ok(def, 'the default row is shown');
  assert.ok(def.querySelector('.pick-icon svg'), 'the default row has an icon');
  assert.ok(!fills(def).includes(CLAUDE_ORANGE), `default row must not use the Claude logo: ${def.innerHTML}`);
  assert.ok(!def.querySelector('.provider-logo'), 'default row uses no provider logo');

  const codex = row('GPT-6.2 Sol');
  assert.ok(codex, 'the Codex model is listed');
  assert.ok(!fills(codex).includes(CLAUDE_ORANGE), 'Codex row must not use the Claude logo');
  assert.ok(fills(row('Claude Opus 5.5')).includes(CLAUDE_ORANGE), 'Claude models keep the Claude logo');

  const heads = [...document.querySelectorAll('.pick-group-head')].map((e) => e.textContent?.trim());
  assert.deepEqual(heads, ['Claude Code', 'OpenAI Codex']);
});
