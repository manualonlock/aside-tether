import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentOptions, ModelInfo } from '@aside-tether/protocol';
import { effortForModel, formatRunCaption, parseRunPrefs, sessionToRunMeta } from './options.ts';

const model = (thinkingLevels: string[]): ModelInfo => ({ ref: 'p/m', provider: 'p', modelId: 'm', name: 'M', thinkingLevels, fastMode: false }) as unknown as ModelInfo;

test('B-025: switching model keeps an explicitly chosen ultrabrowse effort', () => {
  assert.equal(effortForModel(model(['low', 'medium', 'high']), 'ultrabrowse'), 'ultrabrowse');
  assert.equal(effortForModel(model([]), 'ultrabrowse'), 'ultrabrowse');
});

test('B-025: an effort the new model lacks still falls back to medium, else the first level', () => {
  assert.equal(effortForModel(model(['low', 'medium', 'high']), 'xhigh'), 'medium');
  assert.equal(effortForModel(model(['minimal', 'low']), 'xhigh'), 'minimal');
  assert.equal(effortForModel(model(['low', 'high']), 'high'), 'high');
  assert.equal(effortForModel(null, 'xhigh'), 'xhigh');
  assert.equal(effortForModel(model(['low']), null), null);
});

test('B-040: a corrupt tether.runPrefs.v1 falls back to empty prefs instead of throwing', () => {
  const empty = { lastProfileId: null, byProfile: {} };
  for (const raw of [null, '', 'null', '42', '"x"', '[]', '{', '{"lastProfileId":"a"}', '{"byProfile":null}', '{"byProfile":[]}', '{"lastProfileId":5,"byProfile":{}}']) {
    assert.deepEqual(parseRunPrefs(raw), empty, `raw=${raw}`);
  }
});

test('B-040: valid stored prefs are kept, malformed per-profile entries are dropped', () => {
  const good = { model: 'p/m', effort: 'high', fast: true, skills: ['a'] };
  assert.deepEqual(parseRunPrefs(JSON.stringify({ lastProfileId: 'a', byProfile: { a: good, b: null, c: 'x' } })), { lastProfileId: 'a', byProfile: { a: good } });
  assert.deepEqual(parseRunPrefs(JSON.stringify({ lastProfileId: null, byProfile: {} })), { lastProfileId: null, byProfile: {} });
});

test('M7: formatRunCaption renders profile, model, effort, fast and skills for live runs and first transcript turns', () => {
  const opts: AgentOptions = {
    profiles: [{ id: 'p-nshift', label: 'Egor Ena (nShift)', connected: true }],
    browserProfileId: 'p-nshift',
    defaultProfileId: 'p-nshift',
    models: [{ ref: 'openai-codex/gpt-5.6-sol', provider: 'openai-codex', id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', thinkingLevels: ['medium', 'high'], fastMode: true }],
    defaultModel: null,
    skills: [],
  };
  assert.equal(
    formatRunCaption({ profileId: 'p-nshift', model: 'openai-codex/gpt-5.6-sol', effort: 'high', speed: 'fast', skills: ['slack'] }, opts),
    'nShift · GPT-5.6 Sol · high · fast · skills: slack',
  );
  const fromSession = sessionToRunMeta({
    profileId: 'p-nshift',
    model: { provider: 'openai-codex', modelId: 'gpt-5.6-sol', thinkingLevel: 'medium', fastMode: false },
  });
  assert.equal(formatRunCaption(fromSession, opts, ['nshift-relogin']), 'nShift · GPT-5.6 Sol · medium · skills: nshift-relogin');
  assert.equal(formatRunCaption(undefined, opts, ['slack']), 'skills: slack');
  assert.equal(formatRunCaption(undefined, opts, []), null);
  assert.equal(sessionToRunMeta(null), undefined);
});

test('B-039 a chosen skill the Mac no longer lists is dropped from the selection and not sent', async () => {
  const { parseHTML } = await import('linkedom');
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useRunPrefs } = await import('./options.ts');
  const { document } = parseHTML('<html><body><div id="app"></div></body></html>');
  const stored = JSON.stringify({ lastProfileId: 'p1', byProfile: { p1: { model: null, effort: null, fast: false, skills: ['a', 'gone'] } } });
  const saved: string[] = [];
  Object.assign(globalThis, { document, localStorage: { getItem: () => stored, setItem: (_k: string, v: string) => void saved.push(v), removeItem() {} } });
  const skill = (name: string) => ({ name, description: '', source: 'user' as const });
  const opts = (skills: string[]) =>
    ({ profiles: [{ id: 'p1', label: 'P', connected: true }], browserProfileId: 'p1', defaultProfileId: 'p1', models: [], defaultModel: null, skills: skills.map(skill) }) as unknown as AgentOptions;
  let seen: string[] = [];
  let change: ((p: { skills: string[] }) => void) | null = null;
  function Probe({ o }: { o: AgentOptions | null }) {
    const [prefs, update] = useRunPrefs(o);
    seen = prefs.skills;
    change = update;
    return null;
  }
  const root = document.getElementById('app')!;
  await act(async () => render(h(Probe, { o: null }), root));
  assert.deepEqual(seen, ['a', 'gone'], 'before the options load, the stored choice is kept as is');
  await act(async () => render(h(Probe, { o: opts(['a', 'b']) }), root));
  assert.deepEqual(seen, ['a'], 'once the Mac lists its skills, only existing ones stay chosen (and are sent)');
  await act(async () => change!({ skills: [...seen, 'b'] }));
  assert.deepEqual(JSON.parse(saved.at(-1)!).byProfile.p1.skills, ['a', 'b'], 'choosing another skill saves without the gone one');
  await act(async () => render(null, root));
});
