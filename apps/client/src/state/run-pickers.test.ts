import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentOptions, ModelInfo } from '@aside-tether/protocol';
import type { RunPrefs } from './options.ts';
import { effortLabel, effortLevels, followsDefault, modelsByProvider, pickModel, providerKind, providerName, shortModelName, shownEffort, shownModel, skillRows } from './run-pickers.ts';

const m = (provider: string, id: string, name: string, levels: string[] = ['low', 'medium', 'high'], fastMode = false): ModelInfo => ({ ref: `${provider}/${id}`, provider, id, name, thinkingLevels: levels, fastMode });
const opus = m('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high', 'max'], true);
const sol = m('openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', ['minimal', 'low', 'medium', 'high', 'xhigh']);
const opts: AgentOptions = {
  profiles: [],
  browserProfileId: null,
  defaultProfileId: null,
  models: [opus, sol],
  defaultModel: { provider: 'openai', modelId: 'gpt-6.2-sol', thinkingLevel: 'high' },
  skills: [],
};
const prefs = (p: Partial<RunPrefs> = {}): RunPrefs => ({ profileId: 'p1', model: null, effort: null, fast: false, skills: [], ...p });

test('composer: no pinned model shows Aside default model, its effort and provider', () => {
  assert.equal(followsDefault(opts, prefs()), true);
  assert.deepEqual(shownModel(opts, prefs()), { model: sol, name: 'GPT-6.2 Sol', provider: 'openai' });
  assert.equal(shownEffort(opts, prefs()), 'high');
});

test('composer: a pinned model shows itself; an effort not chosen is medium', () => {
  assert.equal(followsDefault(opts, prefs({ model: opus.ref })), false);
  assert.equal(shownModel(opts, prefs({ model: opus.ref })).name, 'Claude Opus 5.5');
  assert.equal(shownEffort(opts, prefs({ model: opus.ref })), 'medium');
  assert.equal(shownModel(opts, prefs({ model: 'x/gone-model' })).name, 'gone-model', 'a model the catalog dropped still shows its id');
});

test('composer: picking the default unpins and brings its own effort and speed; another model keeps a supported effort', () => {
  assert.deepEqual(pickModel(opts, prefs({ model: opus.ref, effort: 'max' }), null), { model: null, effort: null, fast: false });
  assert.deepEqual(pickModel(opts, prefs({ effort: 'xhigh' }), opus.ref), { model: opus.ref, effort: 'medium' });
  assert.deepEqual(pickModel(opts, prefs({ effort: 'ultrabrowse' }), opus.ref), { model: opus.ref, effort: 'ultrabrowse' });
});

test('composer: chip labels are short, sheet labels readable', () => {
  assert.equal(effortLabel('xhigh'), 'Extra high');
  assert.equal(effortLabel('xhigh', true), 'X-High');
  assert.equal(effortLabel('ultrabrowse', true), 'Ultra');
  assert.equal(effortLabel('weird'), 'weird');
  assert.equal(shortModelName('Claude Opus 5.5'), 'Opus 5.5');
  assert.equal(shortModelName('GPT-6.2 Sol'), 'GPT-6.2 Sol');
  assert.equal(shortModelName('Gemini'), 'Gemini');
  assert.deepEqual(effortLevels(m('x', 'y', 'Y', [])), ['low', 'medium', 'high']);
});

test('composer: models group by provider in catalog order', () => {
  assert.deepEqual(modelsByProvider([opus, sol, m('anthropic', 'h', 'Haiku')]).map(([p, l]) => [p, l.length]), [['anthropic', 2], ['openai', 1]]);
});

test('composer: skills list chosen first, then the user own, filtered by name or description', () => {
  const skills = [
    { name: 'b-builtin', description: 'Reads PDFs', source: 'builtin' },
    { name: 'a-builtin', description: 'Fills forms', source: 'builtin' },
    { name: 'mine', description: 'Logs in to Teams', source: 'user' },
  ];
  assert.deepEqual(skillRows(skills, ['b-builtin'], '').map((s) => s.name), ['b-builtin', 'mine', 'a-builtin']);
  assert.deepEqual(skillRows(skills, [], 'teams').map((s) => s.name), ['mine']);
});

test('composer: provider logos follow the bridge ids (claude-code, openai-codex) and fall back to the model id', () => {
  assert.equal(providerKind('claude-code', 'claude-opus-5-5'), 'claude');
  assert.equal(providerKind('openai-codex', 'gpt-6.2-sol'), 'openai');
  assert.equal(providerKind('anthropic'), 'claude');
  assert.equal(providerKind('google', 'gemini-4-neon'), 'gemini');
  assert.equal(providerKind('acme', 'gpt-6.1-terra'), 'openai');
  assert.equal(providerKind('acme', 'llama-5'), null);
  assert.equal(providerName('claude-code'), 'Claude Code');
  assert.equal(providerName('openai-codex'), 'OpenAI Codex');
  assert.equal(providerName('my-llm'), 'My Llm');
});
