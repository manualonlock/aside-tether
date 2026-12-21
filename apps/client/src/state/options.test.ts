import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentOptions, ModelInfo } from '@aside-tether/protocol';
import type { BridgeConnection, ConnState } from '../net/connection.ts';
import { effortForModel, formatRunCaption, optionsForProfile, parseRunPrefs, profileGroups, profileLabel, retargetPrefs, sessionToRunMeta, withSkills } from './options.ts';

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

test('B-073 a chosen model the current list lacks is not sent and the chip shows Aside default; listed again, it is sent', async () => {
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useRunPrefs, newRunParams } = await import('./options.ts');
  const { shownModel, followsDefault } = await import('./run-pickers.ts');
  const { root } = await domWithSaved({ model: 'openai-codex/fixture-sol', effort: null, fast: false, skills: [] });
  const sol = { ref: 'openai-codex/fixture-sol', provider: 'openai-codex', id: 'fixture-sol', name: 'Fixture Sol', thinkingLevels: [], fastMode: false };
  const opus = { ref: 'claude-code/opus', provider: 'claude-code', id: 'opus', name: 'Opus', thinkingLevels: [], fastMode: false };
  const withModels = (models: (typeof sol)[]) =>
    ({ ...(optsWith([]) as object), models, defaultModel: { provider: 'claude-code', modelId: 'opus', thinkingLevel: 'medium', fastMode: false } }) as unknown as AgentOptions;
  let sent: string | undefined;
  let chip = '';
  let usesDefault = false;
  let change: ((p: { effort: string }) => void) | null = null;
  function Probe({ o }: { o: AgentOptions | null }) {
    const [prefs, update] = useRunPrefs(o);
    sent = newRunParams(prefs, o).model;
    chip = shownModel(o, prefs).name;
    usesDefault = followsDefault(o, prefs);
    change = update;
    return null;
  }
  const show = (o: AgentOptions | null) => act(async () => render(h(Probe, { o }), root));
  await show(null);
  assert.equal(sent, undefined, 'before the list loads, the saved model is not sent');
  await show(withModels([opus, sol]));
  assert.equal(sent, 'openai-codex/fixture-sol', 'listed: sent');
  assert.equal(chip, 'Fixture Sol');
  await show(withModels([opus]));
  assert.equal(sent, undefined, 'no longer listed (provider disconnected): no model is sent, Aside picks its default');
  assert.equal(chip, 'Opus', 'the chip shows the default model');
  assert.equal(usesDefault, true, 'and the picker ticks "Aside default"');
  await act(async () => change!({ effort: 'high' }));
  assert.equal(JSON.parse(localStorage.getItem('x')!).byProfile.p1.model, 'openai-codex/fixture-sol', 'the saved choice is kept');
  await show(withModels([opus, sol]));
  assert.equal(sent, 'openai-codex/fixture-sol', 'listed again (provider reconnected): sent again');
  await act(async () => render(null, root));
});

test('B-073 after a reconnect, a chosen model is sent only once this connection has listed it', async () => {
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useAgentOptions, useRunPrefs, newRunParams } = await import('./options.ts');
  const { root } = await domWithSaved({ model: 'p/m', effort: null, fast: false, skills: [] });
  const replies: ((o: AgentOptions) => void)[] = [];
  const conn = {
    request: (t: string) => (t === 'agent.options' ? new Promise<AgentOptions>((r) => replies.push(r)) : Promise.reject(new Error(t))),
    on: () => () => {},
  } as unknown as BridgeConnection;
  const listed = { ...(optsWith([]) as object), models: [{ ref: 'p/m', provider: 'p', id: 'm', name: 'M', thinkingLevels: [], fastMode: false }] } as unknown as AgentOptions;
  let sent: string | undefined;
  function Probe({ state }: { state: ConnState }) {
    const o = useAgentOptions(conn, state);
    const [prefs] = useRunPrefs(o);
    sent = newRunParams(prefs, o).model;
    return null;
  }
  const show = (state: ConnState) => act(async () => render(h(Probe, { state }), root));
  await show('open');
  await act(async () => replies.shift()!(listed));
  assert.equal(sent, 'p/m');
  await show('reconnecting');
  await show('open');
  assert.equal(sent, undefined, 'the old connection\'s model list does not count');
  await act(async () => replies.shift()!(listed));
  assert.equal(sent, 'p/m', 'the new connection lists it: sent');
  await act(async () => render(null, root));
});

test('B-073 Aside default model is sent only while this connection lists it (reconnect, unlisted default)', async () => {
  const { h, render } = await import('preact');
  const { act } = await import('preact/test-utils');
  const { useAgentOptions, useRunPrefs, newRunParams } = await import('./options.ts');
  const { root } = await domWithSaved({ model: null, effort: null, fast: false, skills: [] });
  const replies: ((o: AgentOptions) => void)[] = [];
  const conn = {
    request: (t: string) => (t === 'agent.options' ? new Promise<AgentOptions>((r) => replies.push(r)) : Promise.reject(new Error(t))),
    on: () => () => {},
  } as unknown as BridgeConnection;
  const sol = { ref: 'openai-codex/fixture-sol', provider: 'openai-codex', id: 'fixture-sol', name: 'Fixture Sol', thinkingLevels: [], fastMode: false };
  const opus = { ref: 'claude-code/opus', provider: 'claude-code', id: 'opus', name: 'Opus', thinkingLevels: [], fastMode: false };
  const withModels = (models: (typeof sol)[]) =>
    ({ ...(optsWith([]) as object), models, defaultModel: { provider: 'openai-codex', modelId: 'fixture-sol', thinkingLevel: 'medium', fastMode: false } }) as unknown as AgentOptions;
  let sent: string | undefined;
  function Probe({ state }: { state: ConnState }) {
    const o = useAgentOptions(conn, state);
    const [prefs] = useRunPrefs(o);
    sent = newRunParams(prefs, o).model;
    return null;
  }
  const show = (state: ConnState) => act(async () => render(h(Probe, { state }), root));
  await show('open');
  await act(async () => replies.shift()!(withModels([opus, sol])));
  assert.equal(sent, 'openai-codex/fixture-sol', 'listed default: sent');
  await show('reconnecting');
  await show('open');
  assert.equal(sent, undefined, 'reconnected, models not listed yet: no model is sent');
  await act(async () => replies.shift()!(withModels([opus])));
  assert.equal(sent, undefined, 'the default model is not in this connection\'s list: no model is sent');
  await act(async () => render(null, root));
});

// Several Aside accounts on one Mac: each has its own profiles, model providers and skills.
const codex = { ref: 'openai-codex/gpt-6.2-sol', provider: 'openai-codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', thinkingLevels: ['high'], fastMode: false };
const claude = { ref: 'claude-code/claude-opus-5-5', provider: 'claude-code', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevels: ['high'], fastMode: true };
const accSkill = (name: string) => ({ name, description: '', source: 'user' as const });
const multi: AgentOptions = {
  profiles: [
    { id: 'w1', label: 'Alex Artsishevsky', connected: true, accountId: 1, accountName: 'Work' },
    { id: 'w2', label: 'Gemini', connected: true, accountId: 1, accountName: 'Work' },
    { id: 'h1', label: 'Personal', connected: true, accountId: 0, accountName: 'Personal' },
    { id: 'h2', label: 'Gemini', connected: true, accountId: 0, accountName: 'Personal' },
  ],
  browserProfileId: 'w1',
  defaultProfileId: 'w1',
  accountId: 1,
  models: [codex],
  defaultModel: null,
  skills: [accSkill('work')],
  accounts: [
    { accountId: 1, name: 'Work', models: [codex], defaultModel: null, skills: [accSkill('work')] },
    { accountId: 0, name: 'Personal', models: [claude], defaultModel: { provider: 'claude-code', modelId: 'claude-opus-5-5' }, skills: [accSkill('home')] },
  ],
};

test("accounts: a new session's models and skills are those of its profile's account", () => {
  assert.equal(optionsForProfile(multi, 'w2'), multi, 'the browser account: unchanged');
  const personal = optionsForProfile(multi, 'h1')!;
  assert.deepEqual(personal.models, [claude]);
  assert.deepEqual(personal.skills.map((s) => s.name), ['home']);
  assert.equal(personal.defaultModel?.modelId, 'claude-opus-5-5');
  assert.equal(personal.accountId, 0);
  assert.equal(optionsForProfile(personal, 'w1')!.models[0], codex, 'scoped options can be scoped again');
  const single = { ...multi, accounts: undefined };
  assert.equal(optionsForProfile(single, 'h1'), single, 'one account: unchanged');
});

test('accounts: profiles group by account, current first; same names get the account', () => {
  assert.deepEqual(profileGroups(multi.profiles).map((g) => [g.name, g.profiles.map((p) => p.id)]), [['Work', ['w1', 'w2']], ['Personal', ['h1', 'h2']]]);
  assert.equal(profileGroups([{ id: 'a', label: 'A', connected: true }]).length, 1);
  assert.equal(profileLabel(multi, 'w1'), 'Alex Artsishevsky');
  assert.equal(profileLabel(multi, 'h2'), 'Gemini · Personal');
  assert.equal(profileLabel(multi, 'w2'), 'Gemini · Work');
});

test("accounts: a skills update reaches its account, and the top level only for the browser's account", () => {
  const other = withSkills(multi, [accSkill('new')], 0);
  assert.deepEqual(other.skills.map((s) => s.name), ['work']);
  assert.deepEqual(other.accounts?.[1]?.skills.map((s) => s.name), ['new']);
  const own = withSkills(multi, [accSkill('w2')], 1);
  assert.deepEqual(own.skills.map((s) => s.name), ['w2']);
  assert.deepEqual(withSkills(multi, [accSkill('x')]).skills.map((s) => s.name), ['x'], 'no account: the top level, as before');
});

test("accounts: a routine moved to another account's profile drops a model that account lacks", () => {
  const prefs = { profileId: 'h1', model: codex.ref, effort: 'high', fast: true, skills: [] };
  assert.deepEqual(retargetPrefs(prefs, multi), { ...prefs, model: null, fast: false });
  const ok = { ...prefs, model: claude.ref };
  assert.equal(retargetPrefs(ok, multi), ok, 'a model the account lists stays');
  const single = { ...multi, accounts: undefined };
  assert.equal(retargetPrefs(prefs, single), prefs, 'one account: unchanged');
});
