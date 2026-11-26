import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildModelList, parseFrontMatter } from './catalog.ts';
import { OptionError, buildPrompt, validateRunOptions } from './prompt.ts';
import { toSummary } from './session-store.ts';

const cache = {
  '["models","aside-catalog","v2"]': {
    value: { models: [{ id: 'gpt-6-sol', name: 'GPT-6 Sol', availableThinkingLevels: ['low', 'medium', 'high', 'xhigh'] }] },
  },
  '["models","provider-catalog","openai-codex"]': {
    value: {
      visibleModelIds: ['gpt-6-sol', 'gpt-5.6-sol', 'hidden-for-account'],
      models: [
        { id: 'gpt-6-sol', name: 'x', supportsFastMode: true },
        { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', supportsFastMode: false, thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' } },
        { id: 'hidden-for-account', name: 'nope' },
      ],
    },
  },
  '["models","provider-catalog","anthropic"]': {
    value: { visibleModelIds: ['claude-opus-5-5'], models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', supportsFastMode: true }] },
  },
};
const connected = {
  providers: {
    'openai-codex': { accountModelCatalog: { modelIds: ['gpt-6-sol', 'gpt-5.6-sol'] } },
    'claude-code': { accountModelCatalog: {} },
  },
};

test('model list: connected providers only, account allowlist, v2 names and levels', () => {
  const models = buildModelList(connected, cache);
  assert.deepEqual(
    models.map((m) => m.ref),
    ['openai-codex/gpt-6-sol', 'openai-codex/gpt-5.6-sol', 'claude-code/claude-opus-5-5'],
  );
  assert.equal(models[0]!.name, 'GPT-6 Sol');
  assert.deepEqual(models[0]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0]!.fastMode, true);
  assert.deepEqual(models[1]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(models[2]!.name, 'Claude Opus 5.5');
});

test('model list: missing catalogs degrade to empty', () => {
  assert.deepEqual(buildModelList({}, {}), []);
  assert.deepEqual(buildModelList({ providers: { unknown: {} } }, cache), []);
});

test('front matter: quoted and bare values', () => {
  assert.deepEqual(parseFrontMatter('---\nname: "nshift-relogin"\ndescription: "Check \\"all\\" tabs"\n---\n# x'), { name: 'nshift-relogin', description: 'Check "all" tabs' });
  assert.deepEqual(parseFrontMatter('---\nname: slack\ndescription: Read this.\nicon: x\n---'), { name: 'slack', description: 'Read this.' });
  assert.deepEqual(parseFrontMatter('# no front matter'), {});
});

test('prompt: unchanged without context, delimited preamble with skills and tabs', () => {
  assert.equal(buildPrompt('hi', {}), 'hi');
  const p = buildPrompt('compare them', { skills: ['slack'], tabs: [{ id: 'T1', title: 'Jira\nboard', url: 'https://x' }] });
  assert.match(p, /^\[Context from Beside\]\nUse these Aside skills for this task: slack\./);
  assert.match(p, /\[1\] Jira board \| https:\/\/x \| targetId T1/);
  assert.ok(p.endsWith('[/Context]\n\ncompare them'));
});

test('run options: rejects values that are not plain identifiers', () => {
  validateRunOptions({ model: 'openai-codex/gpt-5.6-sol', effort: 'high', speed: 'fast', profileId: 'c4cb80f3-2b92', skills: ['nshift-relogin'] });
  for (const bad of [{ model: '--help' }, { model: 'a/b c' }, { effort: 'turbo' }, { speed: 'slow' }, { profileId: '../x' }, { skills: ['$(x)'] }]) {
    assert.throws(() => validateRunOptions(bad as never), OptionError, JSON.stringify(bad));
  }
});

test('session row -> summary', () => {
  const s = toSummary({
    id: 'abc',
    title: 'T',
    status: 'idle',
    model: '{"provider":"openai-codex","modelId":"gpt-6-sol","thinkingLevel":"high","fastMode":true}',
    browser_binding: '{"profileId":"P1","windowId":1,"anchorTargetId":"TAB"}',
    active_tab_target_id: null,
    source: 'cli',
    created_at: 1_764_000_000,
    updated_at: 1_764_000_060,
  });
  assert.equal(s.profileId, 'P1');
  assert.equal(s.anchorTargetId, 'TAB');
  assert.equal(s.model?.modelId, 'gpt-6-sol');
  assert.equal(s.updatedAt, new Date(1_764_000_060_000).toISOString());
  assert.equal(toSummary({ ...({} as any), id: 'x', title: '', status: 'idle', model: '{}', browser_binding: null, created_at: 0, updated_at: 0 }).model, undefined);
});

test('driver errors become readable messages', async () => {
  const { toRequestError } = await import('../server/client-session.ts');
  assert.match(toRequestError(new Error('MCP tools/call timed out after 30000ms')).message, /didn't respond within 30 s/);
  assert.equal(toRequestError(new Error('Error: Error: No active browser tab is available to attach.\n at <eval>')).code, 'driver_unavailable');
  assert.equal(toRequestError(new Error('Error: Error: boom\n at <eval> (repl.js:3:1)')).message, 'boom');
});
