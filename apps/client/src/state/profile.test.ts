import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProfileInfo, TabInfo, Viewport } from '@aside-tether/protocol';
import { caughtUp, noSwitch, passingThrough, requested, resolveProfile, sessionProfilePlan, settled, switchTo, type ProfileCatalog } from './profile.ts';
import { applied, asking, autoStart, choose, initialView, sessionAnchor, startFor, started, stopped, unasked, type Ask, type StartKind } from './view.ts';

const profile = (id: string, connected = true): ProfileInfo => ({ id, label: id, connected });
const catalog = (profiles: ProfileInfo[], defaultProfileId: string | null = null, browserProfileId: string | null = null): ProfileCatalog => ({
  profiles,
  defaultProfileId,
  browserProfileId,
});

test('B-010 a remembered profile the bridge no longer lists is not used and is forgotten', () => {
  const opts = catalog([profile('personal'), profile('work')], 'personal', 'work');
  assert.deepEqual(resolveProfile('deleted-profile-999', opts), { profileId: 'personal', forget: true });
  // No usable default: the profile the browser is on, then the first connected one.
  assert.deepEqual(resolveProfile('deleted-profile-999', catalog([profile('personal'), profile('work')], null, 'work')), { profileId: 'work', forget: true });
  assert.deepEqual(resolveProfile('deleted-profile-999', catalog([profile('personal', false), profile('work')], 'personal', null)), { profileId: 'work', forget: true });
});

test('B-010 a remembered profile that is listed but disconnected is not used now, and is kept for later', () => {
  const opts = catalog([profile('personal'), profile('work', false)], 'personal', 'personal');
  assert.deepEqual(resolveProfile('work', opts), { profileId: 'personal', forget: false });
  // Nothing connected at all: no id is sent, the bridge decides.
  assert.deepEqual(resolveProfile('work', catalog([profile('personal', false), profile('work', false)], 'personal', 'personal')), { profileId: null, forget: false });
});

test('B-010 a remembered profile that is listed and connected is kept; an unknown list proves nothing', () => {
  const opts = catalog([profile('personal'), profile('work')], 'personal', 'personal');
  assert.deepEqual(resolveProfile('work', opts), { profileId: 'work', forget: false });
  assert.deepEqual(resolveProfile(null, opts), { profileId: 'personal', forget: false });
  // Options not loaded yet, or the bridge could not read the profile list: the id is neither
  // trusted as checked nor forgotten (the bridge verifies it when it is used).
  assert.deepEqual(resolveProfile('work', null), { profileId: 'work', forget: false });
  assert.deepEqual(resolveProfile('work', catalog([], 'personal', null)), { profileId: 'work', forget: false });
  assert.deepEqual(resolveProfile(null, catalog([], 'personal', null)), { profileId: 'personal', forget: false });
});

test('B-011 A→B→A: a session in A opened while the switch to B is pending sends a switch back to A', () => {
  // The bridge still reports Personal: the switch to Work was requested, its report is on the way.
  const pendingWork = requested(noSwitch, 'work');
  assert.equal(pendingWork.pending, 'work');
  assert.equal(sessionProfilePlan('personal', pendingWork, 'personal'), 'switch');
  // Another session of the pending profile gets its own request too: the latest choice has a reply of its own.
  assert.equal(sessionProfilePlan('work', pendingWork, 'personal'), 'switch');

  // Nothing pending: the reported profile decides, as before.
  assert.equal(sessionProfilePlan('personal', noSwitch, 'personal'), 'stay');
  assert.equal(sessionProfilePlan('work', noSwitch, 'personal'), 'switch');
  assert.equal(sessionProfilePlan('work', noSwitch, null), 'stay', 'CDP / unknown profile: no switch');
  assert.equal(sessionProfilePlan(undefined, pendingWork, 'personal'), 'stay', 'a session without a profile follows nothing');
});

test('B-011 a reply to an older switch request does not count; the latest one settles the switch', () => {
  let s = requested(noSwitch, 'work');
  const first = s.seq;
  s = requested(s, 'personal');
  const second = s.seq;

  const late = settled(s, first);
  assert.equal(late.latest, false);
  assert.equal(late.state.pending, 'personal', 'the newer request is still pending');

  const done = settled(late.state, second);
  assert.equal(done.latest, true);
  assert.equal(done.state.pending, null);
  // Settled: a profile another phone selects later is not "corrected".
  assert.equal(sessionProfilePlan('personal', done.state, 'personal'), 'stay');
});

/** `conn.request` with `browser.profile` replies the test releases (or fails) by profile. */
function heldSwitches(tabs: TabInfo[] = []) {
  const sent: string[] = [];
  const held = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const ask = ((t: string, params: { profileId?: string }) => {
    if (t === 'tabs.list') return Promise.resolve(tabs);
    sent.push(params.profileId!);
    return new Promise((resolve, reject) => held.set(params.profileId!, { resolve, reject }));
  }) as Ask;
  return {
    ask,
    sent,
    ok: (id: string) => held.get(id)!.resolve({ profileId: id }),
    fail: (id: string, message: string) => held.get(id)!.reject(new Error(message)),
  };
}

test('B-011 A→B→A on the wire: both switches are sent, the superseded error is dropped, the last reply is applied', async () => {
  const tab: TabInfo = { id: 'p1', url: 'https://example.com/', title: 'Personal tab', active: true };
  const { ask, sent, ok, fail } = heldSwitches([tab]);
  const box = { current: noSwitch };

  const toWork = switchTo(ask, box, 'work');
  assert.equal(sessionProfilePlan('personal', box.current, 'personal'), 'switch');
  const toPersonal = switchTo(ask, box, 'personal');
  assert.deepEqual(sent, ['work', 'personal']);

  // The bridge rejects the superseded request first.
  fail('work', 'profile switch superseded');
  assert.equal(await toWork, null, 'nothing to toast, no tab list to apply, busy stays');
  assert.equal(box.current.pending, 'personal');

  ok('personal');
  const r = await toPersonal;
  assert.equal(r?.switched, true);
  assert.deepEqual(r?.tabs, [tab]);
  assert.equal(box.current.pending, null);
});

test('B-011 a late success of the older request is ignored as well', async () => {
  const { ask, ok } = heldSwitches();
  const box = { current: noSwitch };
  const toWork = switchTo(ask, box, 'work');
  const toPersonal = switchTo(ask, box, 'personal');

  ok('work'); // the bridge reached Work before it saw the second request
  assert.equal(await toWork, null);
  assert.equal(box.current.pending, 'personal');
  ok('personal');
  assert.equal((await toPersonal)?.switched, true);
});

test('B-011 A→B→A: the bridge passing through B does not make the phone forget the tab it wants in A', () => {
  // Session in Personal with its tab, opened while the switch to Work was pending.
  const s = requested(requested(noSwitch, 'work'), 'personal');
  const v = stopped(choose(started(initialView(null), 'w0', 'work'), 'anchor-a', 'personal', true));

  assert.equal(passingThrough(s, 'work'), true, 'driver.state of the superseded switch');
  assert.equal(passingThrough(s, 'personal'), false);
  assert.equal(passingThrough(noSwitch, 'work'), false, 'no request of ours: somebody switched on purpose');
  // The intent survived the Work report, so the ready Personal driver starts the session's tab.
  assert.deepEqual(autoStart(v, 'personal'), { tabId: 'anchor-a' });
  assert.equal(caughtUp(v, 'personal'), v);
});

test('B-011 a switch settled with the bridge on yet another profile: its reports are caught up with', () => {
  // Another phone chose Lab while our switch was pending; our request failed and no report follows.
  const v = stopped(choose(started(initialView(null), 'w0', 'work'), 'anchor-a', 'personal', true));
  const after = caughtUp(v, 'lab');
  assert.equal(after.want, null);
  assert.equal(after.profile, 'lab');
  assert.deepEqual(autoStart(after, 'lab'), {});
  // No profiles (CDP) or no tab wanted: nothing to catch up with.
  assert.equal(caughtUp(v, null), v);
  const none = choose(v, null, 'personal');
  assert.equal(caughtUp(none, 'lab'), none);
});

/**
 * The phone's side of opening sessions (app.tsx `openSession`, `switchProfile`, `restartView`,
 * `startView`) against a bridge that accepts every switch and attaches every tab. The reply to
 * `tabs.list` is held until the test releases it; `view.started` reaches the phone before the reply.
 */
function sessionPhone() {
  const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  const starts: string[] = [];
  const lists: ((tabs: TabInfo[]) => void)[] = [];
  const box = { current: noSwitch };
  const phone = { v: started(initialView(null), 'p1', 'p'), reported: 'p' as string };
  const ask = ((t: string, params: { profileId?: string; tabId?: string }) => {
    if (t === 'browser.profile') return Promise.resolve({ profileId: params.profileId });
    if (t === 'tabs.list') return new Promise((resolve) => lists.push(resolve));
    starts.push(params.tabId!);
    phone.v = started(phone.v, params.tabId!, phone.reported);
    return Promise.resolve({ streamId: starts.length, tabId: params.tabId });
  }) as Ask;
  const start = async (tabId: string | undefined, gen: number, kind: StartKind) => {
    phone.v = asking(phone.v, gen);
    const r = await startFor(ask, () => phone.v.gen, gen, tabId, () => viewport, kind);
    if (r) phone.v = applied(phone.v, gen, r.tabId, phone.reported);
  };
  const restart = async () => {
    const plan = autoStart(phone.v, phone.reported);
    if (plan) await start(plan.tabId, phone.v.gen, 'auto');
  };
  const switchProfile = async (profileId: string, tabId: string) => {
    phone.v = choose(phone.v, tabId, profileId, true);
    const gen = phone.v.gen;
    const r = await switchTo(ask, box, profileId);
    if (!r) return;
    const now = caughtUp(phone.v, phone.reported);
    const moved = now !== phone.v;
    phone.v = now;
    if (moved && now.streaming === null) await restart();
    else if (unasked(now, gen)) await restart(); // the `owedStart` effect
  };
  const open = async (profileId: string, anchor: string): Promise<'switch' | 'attach' | 'skipped'> => {
    if (sessionProfilePlan(profileId, box.current, phone.reported) === 'switch') {
      await switchProfile(profileId, anchor);
      return 'switch';
    }
    const tab = sessionAnchor(phone.v, anchor);
    if (tab === null) return 'skipped';
    phone.v = choose(phone.v, tab, phone.reported, true);
    await start(tab, phone.v.gen, 'explicit');
    return 'attach';
  };
  /** `driver.state`: the bridge is ready on `profileId`; the old stream ended and the ready effect restarts the view. */
  const arrive = async (profileId: string) => {
    phone.v = stopped(phone.v);
    phone.reported = profileId;
    await restart();
  };
  return { phone, starts, lists, open, arrive, tick: () => new Promise((resolve) => setImmediate(resolve)) };
}

test('P11 review a2: a second session opened on the profile the bridge just arrived on gets its tab attached', async () => {
  const { phone, starts, lists, open, arrive, tick } = sessionPhone();

  const first = open('q', 'q1'); // session 1 lives on profile q
  await tick();
  await arrive('q');
  assert.deepEqual([phone.v.want, phone.v.streaming, phone.v.pending], ['q1', 'q1', false]);
  assert.equal(lists.length, 1, 'the first switch still waits for its tab list');

  // Session 2 on the same profile: the bridge is there already, so it answers at once and reports nothing.
  const second = open('q', 'q2');
  await tick();
  lists[1]!([]);
  assert.equal(await second, 'switch');
  lists[0]!([]);
  await first;

  assert.deepEqual(starts, ['q1', 'q2'], 'no driver report follows: the tab is asked for when the switch settles');
  assert.deepEqual([phone.v.want, phone.v.streaming, phone.v.pending], ['q2', 'q2', false]);
  assert.equal(await open('q', 'q2'), 'skipped', 'shown now: not asked for again');
});

test('P11 review a2: a switch whose tab the ready effect already asked for sends no second start', async () => {
  const { phone, starts, lists, open, arrive, tick } = sessionPhone();
  const first = open('q', 'q1');
  await tick();
  await arrive('q');
  lists[0]!([]);
  await first;
  assert.deepEqual(starts, ['q1']);
  assert.deepEqual([phone.v.want, phone.v.streaming, phone.v.pending], ['q1', 'q1', false]);
});
