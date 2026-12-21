import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountArg, listAllProfiles, parseAccountList, profileDisplayLabel, type ExecFile } from './accounts.ts';
import { AsideAgent } from './aside-agent.ts';

const ACCOUNTS = {
  currentAccountId: 1,
  accounts: [
    { id: 0, name: 'Personal', hasSession: true },
    { id: 1, name: 'Work', hasSession: true },
    { id: 2, name: 'Gone', hasSession: false },
  ],
};
const profiles = (...rows: [string, string, boolean?][]) => JSON.stringify({ profiles: rows.map(([profileId, label, connected = true]) => ({ profileId, label, connected })) });

/** Fake CLI over a table of `args.join(' ')` -> stdout (a thrown Error for `Error:` values); every call is recorded. */
function fakeExec(table: Record<string, string>) {
  const calls: string[] = [];
  const exec: ExecFile = async (_bin, args) => {
    const key = args.join(' ');
    calls.push(key);
    const out = table[key];
    if (out === undefined || out.startsWith('Error:')) throw Object.assign(new Error(out ?? `no fake for ${key}`), { stderr: out ?? '' });
    return { stdout: out };
  };
  return { exec, calls };
}

test('account list: signed-in accounts and the current one; anything else is not a list', () => {
  assert.deepEqual(parseAccountList(JSON.stringify(ACCOUNTS)), {
    currentId: 1,
    accounts: [
      { id: 0, name: 'Personal' },
      { id: 1, name: 'Work' },
    ],
  });
  assert.equal(parseAccountList(profiles(['p1', 'A'])), null, 'a fake that answers every call with profiles');
  assert.equal(parseAccountList('{}'), null);
  assert.equal(parseAccountList('not json'), null);
  assert.equal(parseAccountList(JSON.stringify({ currentAccountId: 5, accounts: [{ id: 0, name: 'A' }] })), null, 'current account missing');
});

test('account flag: none for the CLI current account, u<id> for another', () => {
  assert.equal(accountArg(1, 1), null);
  assert.equal(accountArg(null, 1), null);
  assert.equal(accountArg(0, 1), 'u0');
  assert.equal(accountArg(3, null), 'u3');
});

test('profiles: one account (or no account list) is the plain host profiles call, unchanged', async () => {
  const { exec, calls } = fakeExec({ 'account list --json': '{}', 'host profiles --json': profiles(['p1', 'Home']) });
  assert.deepEqual(await listAllProfiles(exec, 'aside'), {
    currentAccountId: null,
    accounts: [],
    profiles: [{ id: 'p1', label: 'Home', connected: true }],
  });
  assert.deepEqual(calls, ['account list --json', 'host profiles --json']);

  const one = fakeExec({
    'account list --json': JSON.stringify({ currentAccountId: 1, accounts: [{ id: 1, name: 'Work' }] }),
    'host profiles --json': profiles(['p1', 'Home']),
  });
  const listing = await listAllProfiles(one.exec, 'aside');
  assert.equal(listing.currentAccountId, 1, 'the data dir follows the current account even with one account');
  assert.deepEqual(listing.profiles, [{ id: 'p1', label: 'Home', connected: true }], 'no account fields with one account');
});

test('profiles: every signed-in account, current first, tagged with its account; duplicates count once', async () => {
  const { exec, calls } = fakeExec({
    'account list --json': JSON.stringify(ACCOUNTS),
    'host profiles --json': profiles(['w1', 'Alex Artsishevsky'], ['w2', 'Profile 2', false]),
    'host profiles --account u0 --json': profiles(['h1', 'Personal'], ['w1', 'Alex Artsishevsky']),
  });
  const listing = await listAllProfiles(exec, 'aside');
  assert.equal(listing.currentAccountId, 1);
  assert.deepEqual(listing.profiles, [
    { id: 'w1', label: 'Alex Artsishevsky', connected: true, accountId: 1, accountName: 'Work' },
    { id: 'w2', label: 'Profile 2', connected: false, accountId: 1, accountName: 'Work' },
    { id: 'h1', label: 'Personal', connected: true, accountId: 0, accountName: 'Personal' },
  ]);
  assert.ok(!calls.includes('host profiles --account u2 --json'), 'a signed-out account is not asked');
  assert.equal(profileDisplayLabel(listing.profiles[2]!), 'Personal — Personal');
});

test('profiles: an account that fails is left out; only every account failing is an error, as before', async () => {
  const other = fakeExec({
    'account list --json': JSON.stringify(ACCOUNTS),
    'host profiles --json': profiles(['w1', 'Work']),
    'host profiles --account u0 --json': 'Error: account signed out',
  });
  const listing = await listAllProfiles(other.exec, 'aside');
  assert.deepEqual(listing.profiles.map((p) => p.id), ['w1']);
  assert.deepEqual(listing.accounts.map((a) => a.id), [1]);

  const current = fakeExec({
    'account list --json': JSON.stringify(ACCOUNTS),
    'host profiles --json': 'Error: Not logged in',
    'host profiles --account u0 --json': profiles(['h1', 'Home']),
  });
  assert.deepEqual((await listAllProfiles(current.exec, 'aside')).profiles.map((p) => p.id), ['h1'], "the other account's profiles still show");

  const all = fakeExec({
    'account list --json': JSON.stringify(ACCOUNTS),
    'host profiles --json': 'Error: Not logged in',
    'host profiles --account u0 --json': 'Error: Not logged in either',
  });
  await assert.rejects(listAllProfiles(all.exec, 'aside'), /Not logged in/);
});

test('profiles: a profile two accounts list counts for the one that has it connected', async () => {
  const { exec } = fakeExec({
    'account list --json': JSON.stringify(ACCOUNTS),
    'host profiles --json': profiles(['p1', 'Shared', false]),
    'host profiles --account u0 --json': profiles(['p1', 'Shared', true]),
  });
  assert.deepEqual((await listAllProfiles(exec, 'aside')).profiles, [{ id: 'p1', label: 'Shared', connected: true, accountId: 0, accountName: 'Personal' }]);
});

test('agent: a session in another account runs and is steered and stopped through that account', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-test-accounts-'));
  const bin = join(home, 'fake-aside');
  const log = join(home, 'calls');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    if (process.argv[2] === 'exec') { console.error('Created new session: sessOther0001'); setTimeout(() => {}, 300); }
    else console.log('ok');
  `,
    { mode: 0o700 },
  );
  const agent = new AsideAgent({ asideBin: bin, asideHome: home, profile: null });
  t.after(async () => {
    await agent.shutdown();
    rmSync(home, { recursive: true, force: true });
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[]).join(' ')) : []);
  const done = new Promise<void>((resolve) => agent.on('event', (e) => e.kind === 'done' && resolve()));
  agent.run({ prompt: 'hi', profileId: 'h1', account: 'u0' });
  await done;
  // The bridge moved on to the current account: the session still goes to its own.
  agent.setAccount({ account: null, asideHome: home });
  await agent.steer('sessOther0001', 'go on');
  await agent.stop('sessOther0001');
  await agent.steer('sessCurrent01', 'here');
  assert.deepEqual(calls(), [
    'exec --account u0:h1 -- hi',
    'session steer --account u0 sessOther0001 -- go on',
    'session stop --account u0 sessOther0001',
    'session steer sessCurrent01 -- here',
  ]);
  agent.setAccount({ account: 'u3', asideHome: home });
  await agent.steer('sessListed001', 'x');
  assert.equal(calls()[4], 'session steer --account u3 sessListed001 -- x', "a listed session is in the bridge's account");
  const second = new Promise<void>((resolve) => agent.on('event', (e) => e.kind === 'done' && resolve()));
  agent.run({ prompt: 'new', profileId: 'p9' });
  await second;
  assert.equal(calls()[5], 'exec --account u3:p9 -- new', "a new run without its own account is in the bridge's");
  // A session of another account that this bridge did not start: the hub names its account.
  await agent.steer('sessForeign01', 'y', 'u0');
  assert.equal(await agent.isSessionRunning('sessForeign01', 'u0'), false);
  assert.deepEqual(calls().slice(6), ['session steer --account u0 sessForeign01 -- y', 'session list --account u0 --json']);
});
