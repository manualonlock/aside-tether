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

/** Mount `useRunPrefs` over a saved profile entry; `saved` collects what it writes back. */
async function runPrefsProbe(entry: Record<string, unknown>) {
  const { parseHTML } = await import('linkedom');
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useRunPrefs, newRunParams } = await import('./options.ts');
  const { document } = parseHTML('<html><body><div id="app"></div></body></html>');
  const saved: string[] = [JSON.stringify({ lastProfileId: 'p1', byProfile: { p1: entry } })];
  Object.assign(globalThis, { document, localStorage: { getItem: () => saved.at(-1)!, setItem: (_k: string, v: string) => void saved.push(v), removeItem() {} } });
  const skill = (name: string) => ({ name, description: '', source: 'user' as const });
  const opts = (skills: string[]) =>
    ({ profiles: [{ id: 'p1', label: 'P', connected: true }], browserProfileId: 'p1', defaultProfileId: 'p1', models: [], defaultModel: null, skills: skills.map(skill) }) as unknown as AgentOptions;
  let seen: string[] = [];
  let sent: string[] | undefined;
  let change: ((p: { skills: string[] }) => void) | null = null;
  function Probe({ o }: { o: AgentOptions | null }) {
    const [prefs, update] = useRunPrefs(o);
    seen = prefs.skills;
    sent = newRunParams(prefs, o).skills; // what ChatSheet's new run sends
    change = update;
    return null;
  }
  const root = document.getElementById('app')!;
  return {
    show: (skills: string[] | null) => act(async () => render(h(Probe, { o: skills && opts(skills) }), root)),
    seen: () => seen,
    sent: () => sent,
    change: (skills: string[]) => act(async () => change!({ skills })),
    savedSkills: () => JSON.parse(saved.at(-1)!).byProfile.p1.skills,
    end: () => act(async () => render(null, root)),
  };
}

test('B-039 a chosen skill the Mac no longer lists is dropped from the selection and not sent', async () => {
  const p = await runPrefsProbe({ model: null, effort: null, fast: false, skills: ['a', 'gone'] });
  await p.show(null);
  assert.deepEqual(p.seen(), [], 'before the Mac lists its skills, none is chosen');
  assert.equal(p.sent(), undefined, 'and a new run sends none');
  await p.show(['a', 'b']);
  assert.deepEqual(p.seen(), ['a'], 'once the Mac lists its skills, only existing ones stay chosen');
  assert.deepEqual(p.sent(), ['a'], 'and only those are sent');
  assert.deepEqual(p.savedSkills(), ['a'], 'the gone one is removed from the saved choice');
  await p.show(['a', 'b', 'gone']);
  assert.deepEqual(p.seen(), ['a'], 'a skill of the same name added back later is not chosen again by itself');
  assert.deepEqual(p.sent(), ['a']);
  await p.change([...p.seen(), 'b']);
  assert.deepEqual(p.savedSkills(), ['a', 'b'], 'choosing another skill saves without the gone one');
  await p.end();
});

test('B-039 a saved skills field that is not a list of names is read as none, without breaking the screen', async () => {
  for (const skills of ['gone', 42, null, { a: 1 }, ['a', 7, null]]) {
    const p = await runPrefsProbe({ model: null, effort: null, fast: false, skills });
    await p.show(null);
    await p.show(['a']);
    assert.deepEqual(p.seen(), Array.isArray(skills) ? ['a'] : [], JSON.stringify(skills));
    await p.end();
  }
});
