import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DialogInfo, Viewport } from '@aside-tether/protocol';
import {
  afterActivate,
  applied,
  asking,
  autoStart,
  bump,
  choose,
  failed,
  initialView,
  profileSeen,
  reduceDialogs,
  requestProfile,
  retryAfterClose,
  sessionAnchor,
  startFor,
  started,
  stopped,
  switchRefused,
  unasked,
  type Ask,
  type ViewIntent,
} from './view.ts';

const P = 'profile-1';

/** A phone that streams tab `id` in profile P. */
const streamingTab = (id: string): ViewIntent => started(initialView(null), id, P);

test('B-033 wanted tab missing after reconnect: the phone asks to pick and starts no other tab', () => {
  // Bridge restarted: the socket is new, nothing is streamed, the remembered tab is A.
  let v = stopped(streamingTab('A'));
  assert.deepEqual(autoStart(v, P), { tabId: 'A' }, 'the restart asks for exactly the wanted tab');

  const r = failed(v, v.gen, 'not_found', 'A', P);
  v = r.view;
  assert.equal(r.effect, 'pick');
  assert.equal(v.needsPick, true);
  // Every later automatic restart (wake, driver ready, reconnect) sends nothing at all.
  assert.equal(autoStart(v, P), null);
  assert.equal(retryAfterClose(v, v.gen, P), null);
});

test('B-033 the streamed tab closed: the same tab is retried once, then the phone asks to pick', () => {
  let v = stopped(streamingTab('A')); // view.stopped: tab_closed
  const genAtStop = v.gen;
  assert.deepEqual(retryAfterClose(v, genAtStop, P), { tabId: 'A' }, 'the retry names the same tab, never "the active tab"');
  const r = failed(v, v.gen, 'not_found', 'A', P);
  v = r.view;
  assert.equal(r.effect, 'pick');
  assert.equal(retryAfterClose(v, genAtStop, P), null);

  // Picking a tab (or New) leaves the state.
  v = choose(v, 'B', P);
  assert.equal(v.needsPick, false);
  v = applied(v, v.gen, 'B', P);
  assert.deepEqual(autoStart(v, P), { tabId: 'B' });
});

test('B-033 a start without tab id happens only while nothing is remembered for the profile', () => {
  // First pairing without ?tab=: the documented default is the active tab.
  assert.deepEqual(autoStart(initialView(null), P), {});
  // Deep link: exactly that tab, whatever the profile turns out to be.
  assert.deepEqual(autoStart(initialView('deep'), P), { tabId: 'deep' });
  // After a profile switch in the tab sheet nothing is remembered for the new profile.
  assert.deepEqual(autoStart(choose(streamingTab('A'), null, 'profile-2'), 'profile-2'), {});
  // A driver without profiles (CDP) keeps the wanted tab.
  assert.deepEqual(autoStart(streamingTab('A'), null), { tabId: 'A' });
});

test('B-033 other failures keep the wanted tab and only show the error', () => {
  const v = stopped(streamingTab('A'));
  for (const code of ['driver_unavailable', 'timeout', undefined]) {
    const r = failed(v, v.gen, code, 'A', P);
    assert.equal(r.effect, 'toast');
    assert.equal(r.view.needsPick, false);
    assert.deepEqual(autoStart(r.view, P), { tabId: 'A' });
  }
});

test('B-033 a session whose tab is closed never moves the stream to another tab', () => {
  // Same profile, tab A is streamed: the stream stays, nothing is shown.
  let v = choose(streamingTab('A'), 'anchor', P, true);
  let r = failed(v, v.gen, 'not_found', 'anchor', P);
  assert.equal(r.effect, 'ignore');
  assert.equal(r.view.needsPick, false);
  assert.deepEqual(autoStart(r.view, P), { tabId: 'A' }, 'the next restart goes back to the tab that is streamed');

  // Other profile: the old stream is gone; wait for a pick without opening the picker over the chat.
  v = stopped(choose(streamingTab('A'), 'anchor', 'profile-2', true));
  assert.deepEqual(autoStart(v, 'profile-2'), { tabId: 'anchor' });
  r = failed(v, v.gen, 'not_found', 'anchor', 'profile-2');
  assert.equal(r.effect, 'wait');
  assert.equal(autoStart(r.view, 'profile-2'), null);
});

test('B-033 a hand-picked tab that is already gone keeps the running stream', () => {
  const v = choose(streamingTab('A'), 'gone', P);
  const r = failed(v, v.gen, 'not_found', 'gone', P);
  assert.equal(r.effect, 'toast');
  assert.equal(r.view.needsPick, false);
  assert.equal(r.view.want, 'A');
});

test('B-035 close the current tab, pick B within 1 s: the stream is B and the retry timer stays quiet', () => {
  let v = stopped(streamingTab('A')); // view.stopped: tab_closed, timer armed
  const genAtStop = v.gen;
  v = choose(v, 'B', P); // the user picks B 40 ms later
  const gen = v.gen;

  // Old bridge answer "not streaming": the client starts the picked tab itself.
  assert.equal(afterActivate({ streamId: null }, 'B', true), 'B');
  assert.equal(afterActivate({ streamId: null, tabId: 'B2' }, 'B', true), 'B2', 'a sleeping tab comes back under a new id');
  assert.equal(afterActivate({ streamId: null }, 'B', false), null, 'a hidden page starts no stream');
  assert.equal(afterActivate({ streamId: 7, tabId: 'B' }, 'B', true), null);

  // The 1 s timer fires before and after the reply: it never overrides the choice.
  assert.equal(retryAfterClose(v, genAtStop, P), null);
  v = started(applied(v, gen, 'B', P), 'B', P);
  assert.equal(retryAfterClose(v, genAtStop, P), null);
  assert.deepEqual(autoStart(v, P), { tabId: 'B' });
});

test('B-035 the retry is skipped when a stream is already running again', () => {
  let v = stopped(streamingTab('A'));
  const genAtStop = v.gen;
  v = started(v, 'A', P); // restarted by the driver-ready effect within the second
  assert.equal(retryAfterClose(v, genAtStop, P), null);
});

test('B-039 activate A, then B, A replies last: the wanted tab stays B', () => {
  let v = streamingTab('start');
  v = choose(v, 'A', P);
  const genA = v.gen;
  v = started(v, 'A', P); // view.started for A passes
  v = choose(v, 'B', P);
  const genB = v.gen;
  v = started(v, 'B', P);
  v = applied(v, genB, 'B', P);
  v = applied(v, genA, 'A', P); // the held reply for A arrives last
  assert.equal(v.want, 'B');
  assert.deepEqual(autoStart(stopped(v), P), { tabId: 'B' }, 'hide/show restarts B');
});

test('B-039 a late reply or failure of an older choice changes nothing', () => {
  let v = choose(streamingTab('start'), 'A', P);
  const genA = v.gen;
  v = choose(v, null, 'profile-2'); // the user switched profile meanwhile
  assert.equal(applied(v, genA, 'A', P), v);
  assert.deepEqual(failed(v, genA, 'not_found', 'A', P), { view: v, effect: 'ignore' });

  // New tab: the id is not known yet, but older replies are already stale.
  v = choose(streamingTab('start'), 'A', P);
  const older = v.gen;
  v = bump(v);
  assert.equal(applied(v, older, 'A', P), v);
  assert.equal(applied(v, v.gen, 'new', P).want, 'new');
});

test('B-013 dialogs: a reconnect starts from nothing, open replaces by id, closed removes', () => {
  const dlg = (id: string, message = id): DialogInfo => ({ id, type: 'confirm', message, url: 'https://example.com/' });
  let list = reduceDialogs([], { type: 'open', dialog: dlg('dlg-1') });
  list = reduceDialogs(list, { type: 'open', dialog: dlg('dlg-2') });
  list = reduceDialogs(list, { type: 'open', dialog: dlg('dlg-1', 'again') });
  assert.deepEqual(list.map((d) => d.id), ['dlg-2', 'dlg-1']);
  assert.deepEqual(reduceDialogs(list, { type: 'closed', dialogId: 'dlg-2' }).map((d) => d.message), ['again']);

  // Phone B was offline while phone A answered dlg-1: the new welcome wipes the list, and the
  // snapshot that follows only re-adds what the bridge still has open.
  list = reduceDialogs(list, { type: 'connected' });
  assert.deepEqual(list, []);
  assert.deepEqual(reduceDialogs(list, { type: 'open', dialog: dlg('dlg-3') }).map((d) => d.id), ['dlg-3']);
});

test('B-033 reconnect to a bridge that came back on another default profile: pick a tab, no start without a tab id', () => {
  // Tab b1 of profile B was streamed. The bridge restarted; its welcome snapshot reports profile A.
  let v = stopped(started(initialView(null), 'b1', 'B'));
  assert.equal(autoStart(v, 'A'), null, 'never "the active tab" while a tab is remembered');
  assert.equal(retryAfterClose(v, v.gen, 'A'), null);

  const seen = profileSeen(v, 'B', 'A', true);
  assert.equal(seen.effect, 'pick');
  v = seen.view;
  assert.equal(v.needsPick, true);
  assert.equal(v.want, 'b1');
  // The driver goes connecting -> ready on profile A: a status report is not a profile switch.
  assert.deepEqual(profileSeen(v, 'A', 'A', false), { view: v, effect: 'none' });
  assert.equal(autoStart(v, 'A'), null);
  assert.equal(retryAfterClose(v, v.gen, 'A'), null);
  // Another reconnect while the pick is pending changes nothing either.
  assert.deepEqual(profileSeen(v, 'A', 'A', true), { view: v, effect: 'none' });

  v = choose(v, 'a1', 'A'); // the pick ends it
  assert.deepEqual(autoStart(v, 'A'), { tabId: 'a1' });
});

test('B-033 a profile switched while the phone is connected is not recovery: that profile starts on its active tab', () => {
  // Tab sheet: the phone chose the profile before the bridge reports it.
  let v = choose(streamingTab('A'), null, 'profile-2');
  assert.deepEqual(profileSeen(v, P, 'profile-2', false), { view: v, effect: 'none' });
  assert.deepEqual(autoStart(v, 'profile-2'), {});

  // An agent run or another phone switched it: the old profile's tab is forgotten, no picker.
  const seen = profileSeen(stopped(streamingTab('A')), P, 'profile-2', false);
  assert.equal(seen.effect, 'none');
  assert.equal(seen.view.want, null);
  assert.deepEqual(autoStart(seen.view, 'profile-2'), {});

  // A session in another profile: its tab waits for the switch; nothing is started on the old profile.
  v = stopped(choose(streamingTab('A'), 'anchor', 'profile-2', true));
  assert.equal(autoStart(v, P), null);
  assert.deepEqual(profileSeen(v, P, 'profile-2', false), { view: v, effect: 'none' });
  assert.deepEqual(autoStart(v, 'profile-2'), { tabId: 'anchor' });
});

test('B-033 the retry after a close names the remembered tab or is skipped', () => {
  assert.equal(retryAfterClose(initialView(null), 0, P), null, 'nothing remembered: no start without a tab id from the timer');
  const v = stopped(streamingTab('A'));
  assert.deepEqual(retryAfterClose(v, v.gen, P), { tabId: 'A' });
  assert.equal(retryAfterClose(v, v.gen, 'profile-2'), null);
});

const viewport: Viewport = { width: 390, height: 700, dpr: 2, mobile: true };

/** The client request path (`conn.request`) with replies the test releases by hand. */
function heldRequests() {
  const sent: { t: string; tabId?: string }[] = [];
  const held = new Map<string, (data: unknown) => void>();
  const ask = ((t: string, params: { tabId?: string }) => {
    sent.push(params.tabId === undefined ? { t } : { t, tabId: params.tabId });
    return new Promise((resolve) => held.set(t, resolve));
  }) as Ask;
  return { ask, sent, release: (t: string, data: unknown) => held.get(t)!(data) };
}

test('B-039 New tab still opening, the user picks B: the late tabs.create reply sends no view.start', async () => {
  const { ask, sent, release } = heldRequests();
  let v = streamingTab('A');
  const gen = () => v.gen;

  // "New": the app numbers the choice, asks for the tab and starts it when the reply is in.
  v = bump(v);
  const newGen = v.gen;
  const newTab = ask('tabs.create', {}).then((t) => startFor(ask, gen, newGen, t.id, () => viewport));

  // The sheet is still open: the user picks B, and the bridge streams B.
  v = choose(v, 'B', P);
  const pick = ask('tabs.activate', { tabId: 'B' });
  release('tabs.activate', { streamId: 2, tabId: 'B' });
  v = started(applied(v, v.gen, (await pick).tabId!, P), 'B', P);

  // Only now the bridge answers tabs.create.
  release('tabs.create', { id: 'new', url: 'https://example.com/', title: '', active: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [{ t: 'tabs.create' }, { t: 'tabs.activate', tabId: 'B' }], 'no attach is sent for the superseded New tab');
  assert.equal(await newTab, null);
  assert.equal(v.want, 'B');
});

test('B-039 a start of the latest choice is sent, and its reply counts only while it is the latest', async () => {
  const { ask, sent, release } = heldRequests();
  let v = choose(streamingTab('A'), 'B', P);
  const gen = () => v.gen;

  const start = startFor(ask, gen, v.gen, 'B', () => viewport);
  assert.deepEqual(sent, [{ t: 'view.start', tabId: 'B' }]);
  release('view.start', { streamId: 3, tabId: 'B2' });
  assert.equal((await start)?.tabId, 'B2', 'the id the bridge streams (a woken tab comes back under a new one)');

  const late = startFor(ask, gen, v.gen, 'B', () => viewport);
  v = choose(v, 'C', P); // the user moved on while the reply was on its way
  release('view.start', { streamId: 4, tabId: 'B' });
  assert.equal(await late, null);
});

test('B-033 a refused profile switch keeps the remembered tab: the reconnect asks for that tab, not the active one', () => {
  // Tab A of profile P was streamed; the socket dropped while the tab sheet was open.
  const before = stopped(streamingTab('A'));
  // The user taps profile-2 while the phone reconnects: the request fails, the bridge stays on P.
  let v = choose(before, null, 'profile-2');
  v = switchRefused(v, before, v.gen, P, P);
  assert.equal(v.want, 'A');
  assert.equal(v.profile, P);

  // The phone reconnects to the same bridge, still on profile P.
  const seen = profileSeen(v, P, P, true);
  assert.equal(seen.effect, 'none');
  assert.deepEqual(autoStart(seen.view, P), { tabId: 'A' }, 'the restart names the remembered tab');
});

test('B-033 a refused profile switch while a pick is already required: the pick stays required', () => {
  // The wanted tab A is known to be gone: the phone waits for a pick.
  const gone = stopped(streamingTab('A'));
  const before = failed(gone, gone.gen, 'not_found', 'A', P).view;
  assert.equal(before.needsPick, true);
  const intent = (x: ViewIntent) => ({ want: x.want, profile: x.profile, soft: x.soft, needsPick: x.needsPick });

  // A session of profile-2 is opened (its anchor tab is wanted there); the bridge refuses the switch.
  let v = choose(before, 'anchor', 'profile-2', true);
  v = switchRefused(v, before, v.gen, P, P);
  assert.deepEqual(intent(v), intent(before));
  assert.equal(autoStart(v, P), null, 'the tab that is known to be gone is not asked for again');
  assert.equal(retryAfterClose(v, v.gen, P), null);

  // The same from the tab sheet.
  v = choose(before, null, 'profile-2');
  v = switchRefused(v, before, v.gen, P, P);
  assert.deepEqual(intent(v), intent(before));
  assert.equal(autoStart(v, P), null, 'no start without a tab id either');
});

test('B-033 a refused profile switch does not undo a newer choice or a switch the bridge made after all', () => {
  const before = streamingTab('A');
  const v = choose(before, null, 'profile-2');

  // The user picked tab B before the refusal arrived.
  const picked = choose(v, 'B', P);
  assert.equal(switchRefused(picked, before, v.gen, P, P), picked);
  // The request failed (timeout, socket lost) but the bridge reports the asked profile, or yet another one.
  assert.equal(switchRefused(v, before, v.gen, P, 'profile-2'), v);
  assert.equal(switchRefused(v, before, v.gen, P, 'profile-3'), v);
  // What happened to the stream meanwhile is kept: only the choice is put back.
  const restored = switchRefused(stopped(v), before, v.gen, P, P);
  assert.equal(restored.want, 'A');
  assert.equal(restored.streaming, null);
  assert.equal(restored.gen, v.gen, 'replies to choices made before the switch stay stale');
});

test('B-033 a tab list that cannot be read after the switch is not a refused switch', async () => {
  const sent: string[] = [];
  const bridge = (fail: string) =>
    (async (t: string) => {
      sent.push(t);
      if (t === fail) throw new Error(`${t} failed`);
      return t === 'tabs.list' ? [{ id: 'b1', title: '', url: 'https://example.com/', active: true }] : { profileId: 'profile-2' };
    }) as Ask;

  const refused = await requestProfile(bridge('browser.profile'), 'profile-2');
  assert.equal(refused.switched, false);
  assert.equal(refused.error?.message, 'browser.profile failed');
  assert.deepEqual(sent, ['browser.profile'], 'no tab list of a profile the bridge did not switch to');

  const noList = await requestProfile(bridge('tabs.list'), 'profile-2');
  assert.equal(noList.switched, true, 'the bridge is on the new profile: the choice made for it stands');
  assert.equal(noList.error?.message, 'tabs.list failed');

  const ok = await requestProfile(bridge('none'), 'profile-2');
  assert.deepEqual({ switched: ok.switched, tabs: ok.tabs?.map((x) => x.id), error: ok.error }, { switched: true, tabs: ['b1'], error: undefined });
});

test('B-031 automatic starts (reconnect, wake, driver ready, retry) ask to join; user choices move the stream', async () => {
  const params: unknown[] = [];
  const ask = ((_t: string, p: unknown) => {
    params.push(p);
    return Promise.resolve({ streamId: 1, tabId: 'A' });
  }) as Ask;
  const gen = () => 0;
  await startFor(ask, gen, 0, 'A', () => viewport, 'auto');
  await startFor(ask, gen, 0, 'B', () => viewport, 'explicit');
  await startFor(ask, gen, 0, 'B', () => viewport);
  assert.deepEqual(params, [
    { tabId: 'A', viewport, join: true },
    { tabId: 'B', viewport },
    { tabId: 'B', viewport },
  ]);
});

test('B-095 an automatic start of a page that viewed before is marked `rejoin`; its first one and user choices are not', async () => {
  const params: unknown[] = [];
  const ask = ((_t: string, p: unknown) => {
    params.push(p);
    return Promise.resolve({ streamId: 1, tabId: 'A' });
  }) as Ask;
  const gen = () => 0;
  await startFor(ask, gen, 0, 'A', () => viewport, 'auto', undefined, undefined, true);
  await startFor(ask, gen, 0, 'A', () => viewport, 'auto', undefined, undefined, false);
  await startFor(ask, gen, 0, 'B', () => viewport, 'explicit', undefined, undefined, true);
  assert.deepEqual(params, [
    { tabId: 'A', viewport, join: true, rejoin: true },
    { tabId: 'A', viewport, join: true },
    { tabId: 'B', viewport },
  ]);
});

test('B-031 a woken tab can get a new id without a notice about another device', async () => {
  const { ask, release } = heldRequests();
  const start = startFor(ask, () => 0, 0, 'A', () => viewport, 'auto');
  release('view.start', { streamId: 1, tabId: 'B' });
  assert.deepEqual(await start, { tabId: 'B', showJoinedTabNotice: false });
});

test('B-031 joining another tab shows a notice when the bridge confirms the join', async () => {
  const { ask, release } = heldRequests();
  for (const tabId of ['B', 'A']) {
    const start = startFor(ask, () => 0, 0, 'A', () => viewport, 'auto');
    release('view.start', { streamId: 1, tabId, joined: true });
    assert.deepEqual(await start, { tabId, showJoinedTabNotice: tabId !== 'A' });
  }
});

/** Like `heldRequests`, for several `view.start` in flight: replies are released in the order sent. */
function heldStarts() {
  const sent: string[] = [];
  const held: ((data: unknown) => void)[] = [];
  const ask = ((_t: string, params: { tabId?: string }) => {
    sent.push(params.tabId!);
    return new Promise((resolve) => held.push(resolve));
  }) as Ask;
  return { ask, sent, release: (i: number) => held[i]!({ streamId: i + 2, tabId: sent[i] }) };
}

test('P11 M2 B-055: back to the running session while another session\'s attach is pending re-attaches its own tab', async () => {
  const { ask, sent, release } = heldStarts();
  let v = streamingTab('dashboard'); // session A runs on Dashboard
  /** app.tsx `openSession`, same-profile branch. */
  const open = (anchor: string) => {
    const tab = sessionAnchor(v, anchor);
    if (tab === null) return null;
    v = choose(v, tab, P, true);
    const gen = v.gen;
    v = asking(v, gen);
    return startFor(ask, () => v.gen, gen, tab, () => viewport).then((r) => {
      if (r) v = applied(v, gen, r.tabId, P);
      return r;
    });
  };

  const mail = open('mail'); // session B: its Mail attach is held by the bridge
  const back = open('dashboard'); // back to A while the stream still shows Dashboard
  assert.notEqual(back, null, 'the returning session asks for its own tab again');
  assert.deepEqual(sent, ['mail', 'dashboard']);
  assert.equal(v.want, 'dashboard');

  // The bridge attaches in the order asked: Mail first, then Dashboard.
  release(0);
  assert.equal(await mail, null, 'the older attach no longer counts');
  v = started(v, 'mail', P);
  release(1);
  assert.equal((await back)?.tabId, 'dashboard');
  v = started(v, 'dashboard', P);
  assert.deepEqual([v.want, v.streaming], ['dashboard', 'dashboard']);
});

test('P11 M2 B-055: a session anchor is attached unless it is already the wanted tab', () => {
  const v = streamingTab('dashboard');
  assert.equal(sessionAnchor(v, 'dashboard'), null, 'already wanted and streamed');
  assert.equal(sessionAnchor(v, 'mail'), 'mail');
  assert.equal(sessionAnchor(v, undefined), null, 'a session without a tab leaves the stream alone');
  const chosen = choose(v, 'mail', P, true);
  const pending = asking(chosen, chosen.gen); // Mail asked for, Dashboard still on screen
  assert.equal(sessionAnchor(pending, 'mail'), null, 'its attach is already under way');
  assert.equal(sessionAnchor(pending, 'dashboard'), 'dashboard');
  const gone = failed(stopped(pending), pending.gen, 'not_found', 'mail', P).view; // the wanted tab is gone
  assert.equal(sessionAnchor(gone, 'mail'), 'mail', 'a tab the user has to pick is tried again');
});

test('P11 M2 B-055 review a1: the view.started of an older attach does not replace the latest tab choice', async () => {
  const { ask, sent, release } = heldStarts();
  let v = streamingTab('dashboard'); // session A runs on Dashboard
  /** app.tsx `openSession`, same-profile branch. */
  const open = (anchor: string) => {
    const tab = sessionAnchor(v, anchor);
    if (tab === null) return null;
    v = choose(v, tab, P, true);
    const gen = v.gen;
    v = asking(v, gen);
    return startFor(ask, () => v.gen, gen, tab, () => viewport).then((r) => {
      if (r) v = applied(v, gen, r.tabId, P);
      return r;
    });
  };

  const mail = open('mail'); // session B
  const back = open('dashboard'); // back to A: Dashboard is the latest choice
  // The bridge attaches Mail first: it pushes `view.started` to this phone too, then answers the request.
  v = started(v, 'mail', P);
  release(0);
  assert.equal(await mail, null);
  assert.deepEqual([v.want, v.streaming], ['dashboard', 'mail'], 'Mail is on screen, Dashboard is still what was asked for');

  const again = open('mail'); // B once more, before the Dashboard attach completes
  assert.notEqual(again, null, 'the new Mail choice is sent: the queued Dashboard attach must not win');
  assert.deepEqual(sent, ['mail', 'dashboard', 'mail']);

  v = started(v, 'dashboard', P);
  release(1);
  assert.equal(await back, null, 'the Dashboard attach is the older one now');
  assert.deepEqual([v.want, v.streaming], ['mail', 'dashboard']);
  v = started(v, 'mail', P);
  release(2);
  assert.equal((await again)?.tabId, 'mail');
  assert.deepEqual([v.want, v.streaming], ['mail', 'mail']);

  // Nothing is asked any more: a stream another device moves is followed as before.
  v = started(v, 'other', P);
  assert.deepEqual([v.want, v.streaming], ['other', 'other']);
});

test('P11 M2 B-055 review a1: reopening a session retries its tab after a failed attach', async () => {
  let v = streamingTab('dashboard');
  let reply: () => Promise<unknown> = () => Promise.reject(Object.assign(new Error('Timed out'), { code: 'timeout' }));
  const sent: string[] = [];
  const ask = ((_t: string, params: { tabId?: string }) => {
    sent.push(params.tabId!);
    return reply();
  }) as Ask;
  /** app.tsx `openSession` (same profile) with `startView` and `startFailed`. */
  const open = async (anchor: string) => {
    const tab = sessionAnchor(v, anchor);
    if (tab === null) return 'skipped';
    v = choose(v, tab, P, true);
    const gen = v.gen;
    v = asking(v, gen);
    try {
      const r = await startFor(ask, () => v.gen, gen, tab, () => viewport);
      if (r) v = applied(v, gen, r.tabId, P);
      return 'attached';
    } catch (e) {
      const f = failed(v, gen, (e as { code?: string }).code, tab, P);
      v = f.view;
      return f.effect;
    }
  };

  assert.equal(await open('mail'), 'toast'); // the attach failed, Dashboard is still streamed
  assert.equal(v.streaming, 'dashboard');
  assert.equal(sessionAnchor(v, 'mail'), 'mail', 'the request is over and Mail is not shown: opening it again asks again');

  reply = () => Promise.resolve({ streamId: 2, tabId: 'mail' });
  assert.equal(await open('mail'), 'attached');
  v = started(v, 'mail', P);
  assert.deepEqual(sent, ['mail', 'mail']);
  assert.deepEqual([v.want, v.streaming], ['mail', 'mail']);
  assert.equal(await open('mail'), 'skipped', 'already shown: not asked for again');
});

test('P11 M2 B-055 review a1: a session whose attach is still on its way is not asked for twice', () => {
  const chosen = choose(streamingTab('dashboard'), 'mail', P, true);
  const v = asking(chosen, chosen.gen); // app.tsx `startView`: the request is sent
  assert.equal(sessionAnchor(v, 'mail'), null);
  assert.equal(sessionAnchor(v, 'dashboard'), 'dashboard');
});

test('P11 review a2: a chosen tab that was never asked for is asked for when its session is opened again', () => {
  // Chosen together with a profile switch: the request is left to the next start, none was sent yet.
  const v = choose(streamingTab('dashboard'), 'mail', P, true);
  assert.equal(sessionAnchor(v, 'mail'), 'mail', 'nothing is on its way: skipping it would leave Mail unreachable');
  assert.equal(unasked(v, v.gen), true, 'its start is still owed');
  const sent = asking(v, v.gen);
  assert.equal(unasked(sent, sent.gen), false);
  assert.equal(sessionAnchor(sent, 'mail'), null, 'on its way now: not asked for twice');
  assert.equal(asking(sent, sent.gen - 1), sent, 'a request of an older choice marks nothing');
  assert.equal(unasked(choose(sent, 'news', P, true), sent.gen), false, 'a newer choice owns the start');
});

test('M4a view.start names the codec when given one and returns what the bridge chose', async () => {
  const params: unknown[] = [];
  const ask = ((_t: string, p: { codec?: string }) => {
    params.push(p);
    return Promise.resolve({ streamId: 1, tabId: 'A', ...(p.codec ? { codec: 'jpeg' } : {}) });
  }) as Ask;
  const r = await startFor(ask, () => 0, 0, 'A', () => viewport, 'auto', 'h264');
  assert.deepEqual(params, [{ tabId: 'A', viewport, join: true, codec: 'h264' }]);
  assert.deepEqual(r, { tabId: 'A', showJoinedTabNotice: false, codec: 'jpeg' }, 'a bridge without H.264 answers jpeg');
});

test('B-109: a missing ?tab= deep link asks to pick; it never falls back to the active tab', () => {
  const deep = initialView('gone-id');
  assert.deepEqual(autoStart(deep, P), { tabId: 'gone-id' });
  const r = failed(deep, deep.gen, 'not_found', 'gone-id', P);
  assert.equal(r.effect, 'pick');
  assert.equal(r.view.needsPick, true);
  assert.equal(r.view.deepLink, false);
  assert.equal(autoStart(r.view, P), null, 'nothing is started until the user picks');
  assert.equal(retryAfterClose(r.view, r.view.gen, P), null);

  // If the deep link did exist and streamed, closing it later obeys B-033 (pick, no silent switch).
  let live = started(applied(initialView('ok-id'), 0, 'ok-id', P), 'ok-id', P);
  assert.equal(live.deepLink, false);
  live = stopped(live);
  const later = failed(live, live.gen, 'not_found', 'ok-id', P);
  assert.equal(later.effect, 'pick');
  assert.equal(later.view.needsPick, true);
});

test('B-109: reopened app whose remembered tab is gone asks to pick; it never falls back to the active tab', () => {
  const v = initialView('T1', P, true);
  assert.deepEqual(autoStart(v, P), { tabId: 'T1' });
  assert.equal(profileSeen(v, null, P, true).effect, 'none', 'same profile: nothing to pick');

  const r = failed(v, v.gen, 'not_found', 'T1', P);
  assert.equal(r.effect, 'pick');
  assert.equal(r.view.needsPick, true);
  assert.equal(autoStart(r.view, P), null);
});

test('B-109: reopened app on another profile asks to pick; the remembered tab is not traded for the active tab', () => {
  const r = profileSeen(initialView('T1', 'A', true), null, 'B', true);
  assert.equal(r.effect, 'pick');
  assert.equal(r.view.needsPick, true);
  assert.equal(autoStart(r.view, 'B'), null);
  // A tab that was streamed in this page asks for a pick too (B-033 rule unchanged).
  assert.equal(profileSeen(stopped(started(initialView(null), 'T1', 'A')), null, 'B', true).effect, 'pick');
  // First run (nothing remembered, no ?tab=) still starts on the active tab.
  assert.deepEqual(autoStart(initialView(null), P), {});
});
