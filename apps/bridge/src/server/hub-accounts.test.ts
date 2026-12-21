import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ServerMessage } from '@aside-tether/protocol';
import { fakeRepl, waitFor } from '../browser/fake-repl-testkit.ts';
import { loadConfig } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub } from './hub.ts';

const waitMs = 3000;

const CATALOG = {
  '["models","provider-catalog","openai-codex"]': { value: { visibleModelIds: ['gpt-6.2-sol'], models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] } },
  '["models","provider-catalog","anthropic"]': { value: { visibleModelIds: ['claude-opus-5-5'], models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] } },
};

/** An Aside account's data dir with one connected provider and one user skill. */
function accountHome(root: string, id: number, provider: string, skill: string): void {
  const home = join(root, String(id));
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: { [provider]: {} } }));
  writeFileSync(join(home, 'cache', 'models.json'), JSON.stringify(CATALOG));
  mkdirSync(join(home, 'skills', 'user', skill), { recursive: true });
  writeFileSync(join(home, 'skills', 'user', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: d\n---\n`);
}

/**
 * Two Aside accounts: "Work" (u1, current: Codex, profiles w1/w2) and "Personal" (u0: a Claude
 * subscription, profile h1). Data dirs under `<fake>/u/<id>`, as `~/.aside/u/<id>`.
 */
function setup(t: TestContext) {
  const fake = fakeRepl();
  const root = join(fake.dir, 'u');
  accountHome(root, 1, 'openai-codex', 'work-skill');
  accountHome(root, 0, 'claude-code', 'home-skill');
  writeFileSync(join(fake.dir, 'accounts.json'), JSON.stringify({ currentAccountId: 1, accounts: [{ id: 0, name: 'Personal' }, { id: 1, name: 'Work' }] }));
  const row = (profileId: string) => ({ profileId, label: profileId, connected: true });
  writeFileSync(join(fake.dir, 'profiles.json'), JSON.stringify({ profiles: [row('w1'), row('w2')] }));
  writeFileSync(join(fake.dir, 'profiles-u0.json'), JSON.stringify({ profiles: [row('h1')] }));
  const cfg = {
    ...loadConfig({ TETHER_DRIVER: 'repl', TETHER_ASIDE_BIN: fake.asideBin, TETHER_ASIDE_PROFILE: 'w1', TETHER_TOKEN: 'test-token', TETHER_PORT: '18801' }),
    // The default guess (u/0): the bridge moves to the current account's dir by itself.
    asideHome: join(root, '0'),
    asideHomeDefault: true,
  };
  const messages: ServerMessage[] = [];
  const logs: string[] = [];
  const hub = new Hub(cfg, (m) => logs.push(m));
  const pump = new FramePump({ send: () => {}, bufferedAmount: () => 0 }, { ackTimeoutMs: 2000 });
  const session = { authed: true, viewing: false, pump, send: (m: ServerMessage) => messages.push(m), close: () => {} } as unknown as ClientSession;
  hub.add(session);
  t.after(async () => {
    await hub.shutdown();
    fake.cleanup();
  });
  const ready = () => messages.filter((m) => m.t === 'driver.state' && m.status === 'ready').length;
  return { fake, hub, session, messages, logs, ready };
}

test('every account lists its profiles; models and skills follow the account of the browser profile', { timeout: 10_000 }, async (t) => {
  const { fake, hub, session, messages, ready } = setup(t);
  hub.start();
  await waitFor(t, () => ready() === 1, 'driver ready on the Work profile', waitMs);
  assert.equal(fake.count('mcp w1'), 1, 'a profile of the current account keeps the plain --profile');

  const options = await hub.handlers['agent.options'](session, {});
  assert.deepEqual(
    options.profiles.map((p) => [p.id, p.accountId, p.accountName]),
    [['w1', 1, 'Work'], ['w2', 1, 'Work'], ['h1', 0, 'Personal']],
  );
  assert.equal(options.accountId, 1);
  assert.deepEqual(options.models.map((m) => m.ref), ['openai-codex/gpt-6.2-sol'], 'the current account, not u/0');
  assert.deepEqual(options.skills.map((s) => s.name), ['work-skill']);
  const personal = options.accounts?.find((a) => a.accountId === 0);
  assert.deepEqual(personal?.models.map((m) => m.ref), ['claude-code/claude-opus-5-5'], "the other account's Claude subscription");
  assert.deepEqual(personal?.skills.map((s) => s.name), ['home-skill']);

  await hub.handlers['browser.profile'](session, { profileId: 'h1' });
  assert.equal(fake.count('mcp u0:h1'), 1, 'the REPL reaches the profile through its account');
  assert.ok(messages.some((m) => m.t === 'agent.account' && m.accountId === 0), 'phones are told to load the new account');
  const after = await hub.handlers['agent.options'](session, {});
  assert.equal(after.accountId, 0);
  assert.deepEqual(after.models.map((m) => m.ref), ['claude-code/claude-opus-5-5']);
  assert.deepEqual(after.skills.map((s) => s.name), ['home-skill']);
});

test('a new session in another account runs with its --account and moves the bridge there', { timeout: 10_000 }, async (t) => {
  const { hub, session, messages, ready } = setup(t);
  const run = t.mock.method(hub.agent, 'run', () => 'test-run');
  hub.start();
  await waitFor(t, () => ready() === 1, 'driver ready', waitMs);
  await hub.handlers['agent.run'](session, { prompt: 'hello', profileId: 'h1' });
  const args = run.mock.calls[0]!.arguments[0] as { account?: string | null; profileId?: string };
  assert.equal(args.account, 'u0');
  assert.equal(args.profileId, 'h1');
  assert.ok(messages.some((m) => m.t === 'agent.account' && m.accountId === 0));

  await hub.handlers['agent.run'](session, { prompt: 'again', profileId: 'w2' });
  assert.equal((run.mock.calls[1]!.arguments[0] as { account?: string | null }).account, null, 'the current account needs no flag');
});
