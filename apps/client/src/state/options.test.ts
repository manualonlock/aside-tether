import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentOptions, ModelInfo } from '@aside-tether/protocol';
import type { BridgeConnection, ConnState } from '../net/connection.ts';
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

const skill = (name: string) => ({ name, description: '', source: 'user' as const });
const optsWith = (skills: string[]) =>
  ({ profiles: [{ id: 'p1', label: 'P', connected: true }], browserProfileId: 'p1', defaultProfileId: 'p1', models: [], defaultModel: null, skills: skills.map(skill) }) as unknown as AgentOptions;

/** linkedom document + a localStorage holding one saved profile entry; `saved` collects what is written back. */
async function domWithSaved(entry: Record<string, unknown>) {
  const { parseHTML } = await import('linkedom');
  const { document } = parseHTML('<html><body><div id="app"></div></body></html>');
  const saved: string[] = [JSON.stringify({ lastProfileId: 'p1', byProfile: { p1: entry } })];
  Object.assign(globalThis, { document, localStorage: { getItem: () => saved.at(-1)!, setItem: (_k: string, v: string) => void saved.push(v), removeItem() {} } });
  return { root: document.getElementById('app')!, savedSkills: () => JSON.parse(saved.at(-1)!).byProfile.p1.skills };
}

/** Mount `useRunPrefs` over a saved profile entry and a given skills list (null = options not loaded). */
async function runPrefsProbe(entry: Record<string, unknown>) {
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useRunPrefs, newRunParams } = await import('./options.ts');
  const { root, savedSkills } = await domWithSaved(entry);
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
  return {
    show: (skills: string[] | null) => act(async () => render(h(Probe, { o: skills && optsWith(skills) }), root)),
    seen: () => seen,
    sent: () => sent,
    change: (skills: string[]) => act(async () => change!({ skills })),
    savedSkills,
    end: () => act(async () => render(null, root)),
  };
}

test('B-039 a skills list that is briefly empty never erases the chosen skills', async () => {
  const p = await runPrefsProbe({ model: null, effort: null, fast: false, skills: ['a', 'b'] });
  await p.show(null);
  assert.deepEqual(p.seen(), [], 'before the Mac lists its skills, none is counted');
  assert.equal(p.sent(), undefined, 'and a new run sends none');
  await p.show(['a', 'b']);
  assert.deepEqual(p.seen(), ['a', 'b']);
  await p.show([]);
  assert.deepEqual(p.seen(), [], 'while the list is empty none is counted');
  assert.equal(p.sent(), undefined, 'or sent');
  assert.deepEqual(p.savedSkills(), ['a', 'b'], 'but the saved choice is kept');
  await p.show(['a', 'b']);
  assert.deepEqual(p.seen(), ['a', 'b'], 'and both are chosen again when the list comes back');
  assert.deepEqual(p.sent(), ['a', 'b']);
  await p.end();
});

test('B-039 a partial skills list sends only listed skills and keeps the others saved', async () => {
  const p = await runPrefsProbe({ model: null, effort: null, fast: false, skills: ['a', 'b'] });
  await p.show(['a', 'b']);
  await p.show(['b', 'c']);
  assert.deepEqual(p.seen(), ['b'], 'only the listed one is counted');
  assert.deepEqual(p.sent(), ['b'], 'and sent');
  assert.deepEqual(p.savedSkills(), ['a', 'b']);
  await p.change([...p.seen(), 'c']);
  assert.deepEqual([...p.savedSkills()].sort(), ['a', 'b', 'c'], 'choosing another skill meanwhile keeps the unlisted one saved');
  await p.show(['a', 'b', 'c']);
  assert.deepEqual([...p.seen()].sort(), ['a', 'b', 'c'], 'and it is chosen again when listed');
  assert.deepEqual([...p.sent()!].sort(), ['a', 'b', 'c']);
  await p.end();
});

test('B-039 after a reconnect, skills are sent only once this connection has listed them', async () => {
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useAgentOptions, useRunPrefs, newRunParams } = await import('./options.ts');
  const { root } = await domWithSaved({ model: null, effort: null, fast: false, skills: ['a', 'b'] });
  const replies: ((o: AgentOptions) => void)[] = [];
  const listeners = new Map<string, Set<(m: unknown) => void>>();
  const conn = {
    request: (t: string) => (t === 'agent.options' ? new Promise<AgentOptions>((r) => replies.push(r)) : Promise.reject(new Error(t))),
    on: (t: string, fn: (m: unknown) => void) => {
      const set = listeners.get(t) ?? new Set();
      listeners.set(t, set.add(fn));
      return () => void set.delete(fn);
    },
  } as unknown as BridgeConnection;
  const push = (skills: string[]) => act(async () => listeners.get('agent.skills')?.forEach((fn) => fn({ skills: skills.map(skill) })));
  let sent: string[] | undefined;
  let seen: string[] = [];
  function Probe({ state }: { state: ConnState }) {
    const o = useAgentOptions(conn, state);
    const [prefs] = useRunPrefs(o);
    seen = prefs.skills;
    sent = newRunParams(prefs, o).skills;
    return null;
  }
  const show = (state: ConnState) => act(async () => render(h(Probe, { state }), root));
  await show('open');
  await act(async () => replies.shift()!(optsWith(['a', 'b'])));
  assert.deepEqual(sent, ['a', 'b'], 'first connection: both listed and sent');
  await show('reconnecting');
  await show('open');
  assert.equal(replies.length, 1, 'the new connection asked for options again');
  assert.deepEqual(seen, [], 'before this connection lists skills, none is counted');
  assert.equal(sent, undefined, 'and a new run sends none (the old list does not count)');
  await push(['b']);
  assert.deepEqual(sent, ['b'], 'a skills push on this connection counts');
  await act(async () => replies.shift()!(optsWith(['a', 'b'])));
  assert.deepEqual(sent, ['a', 'b'], 'and so does the options reply');
  await act(async () => render(null, root));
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
