import { join } from 'node:path';
import type { ProfileInfo } from '@aside-tether/protocol';

/**
 * Aside accounts. One Mac can be signed in to several Aside accounts (`aside account list`), each
 * with its own browser profiles, connected model providers (a Claude or ChatGPT subscription),
 * skills and sessions under `~/.aside/u/<id>`. A plain `aside host profiles` lists only the current
 * account's profiles, so the bridge asks every account and remembers which one a profile is in.
 */

export type ExecFile = (file: string, args: string[], opts: { timeout: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;

export interface AsideAccount {
  id: number;
  name: string;
}

export interface AccountList {
  currentId: number;
  accounts: AsideAccount[];
}

/** Profiles of every account; `currentAccountId` is null when the account list could not be read. */
export interface ProfileListing {
  currentAccountId: number | null;
  accounts: AsideAccount[];
  profiles: ProfileInfo[];
}

const CLI_ENV = { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', CI: '1' };

/** `aside account list --json`, or null when it is not an account list (older CLI, error output). Signed-out accounts are left out. */
export function parseAccountList(stdout: string): AccountList | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const r = raw as { currentAccountId?: unknown; accounts?: unknown };
  if (!r || typeof r !== 'object' || !Array.isArray(r.accounts) || typeof r.currentAccountId !== 'number') return null;
  const accounts: AsideAccount[] = [];
  for (const a of r.accounts as { id?: unknown; name?: unknown; email?: unknown; hasSession?: unknown }[]) {
    if (!a || typeof a.id !== 'number' || !Number.isInteger(a.id) || a.id < 0) continue;
    if (a.hasSession === false && a.id !== r.currentAccountId) continue;
    const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : typeof a.email === 'string' ? a.email : `Account ${a.id}`;
    accounts.push({ id: a.id, name });
  }
  if (!accounts.some((a) => a.id === r.currentAccountId)) return null;
  return { currentId: r.currentAccountId, accounts };
}

/** `--account` value for a CLI call in this account; null for the CLI's current account (no flag, as before accounts were known). */
export function accountArg(accountId: number | null | undefined, currentId: number | null): string | null {
  return accountId === null || accountId === undefined || accountId === currentId ? null : `u${accountId}`;
}

/** Data dir of an account: `<root>/<id>` (`~/.aside/u/<id>`). */
export function accountHome(root: string, accountId: number): string {
  return join(root, String(accountId));
}

function parseProfiles(stdout: string): ProfileInfo[] {
  const raw = JSON.parse(stdout) as { profiles?: { profileId: string; label: string; connected: boolean }[] };
  return (raw.profiles ?? []).map((p) => ({ id: p.profileId, label: p.label, connected: !!p.connected }));
}

/**
 * Browser profiles of every signed-in account: the current account's first, then the others by id.
 * With one account (or a CLI without `account list`) it is the plain `host profiles` list, unchanged.
 * A profile listed by two accounts counts for the first that has it connected. An account that fails
 * to list is left out; when every account fails, the current one's error is thrown, as before.
 */
export async function listAllProfiles(exec: ExecFile, bin: string): Promise<ProfileListing> {
  const list = await exec(bin, ['account', 'list', '--json'], { timeout: 15_000, env: CLI_ENV })
    .then(({ stdout }) => parseAccountList(stdout))
    .catch(() => null);
  if (!list || list.accounts.length < 2) {
    const { stdout } = await exec(bin, ['host', 'profiles', '--json'], { timeout: 15_000, env: CLI_ENV });
    return { currentAccountId: list?.currentId ?? null, accounts: list?.accounts ?? [], profiles: parseProfiles(stdout) };
  }
  const ordered = [...list.accounts].sort((a, b) => Number(b.id === list.currentId) - Number(a.id === list.currentId) || a.id - b.id);
  const results = await Promise.allSettled(
    ordered.map(async (a) => {
      const args = ['host', 'profiles', ...(a.id === list.currentId ? [] : ['--account', `u${a.id}`]), '--json'];
      return parseProfiles((await exec(bin, args, { timeout: 15_000, env: CLI_ENV })).stdout);
    }),
  );
  if (results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  const at = new Map<string, number>();
  const profiles: ProfileInfo[] = [];
  const listed: AsideAccount[] = [];
  results.forEach((r, i) => {
    const account = ordered[i]!;
    if (r.status === 'rejected') return;
    listed.push(account);
    for (const p of r.value) {
      const tagged = { ...p, accountId: account.id, accountName: account.name };
      const seen = at.get(p.id);
      if (seen === undefined) {
        at.set(p.id, profiles.length);
        profiles.push(tagged);
      } else if (!profiles[seen]!.connected && p.connected) profiles[seen] = tagged;
    }
  });
  return { currentAccountId: list.currentId, accounts: listed, profiles };
}

/** A profile's name for pickers: with several accounts, its account's name follows ("Work — Alex"). */
export function profileDisplayLabel(p: ProfileInfo): string {
  return p.accountName ? `${p.label} — ${p.accountName}` : p.label;
}
