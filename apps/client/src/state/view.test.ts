import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DialogInfo } from '@beside/protocol';
import { afterActivate, applied, autoStart, bump, choose, failed, initialView, reduceDialogs, retryAfterClose, started, stopped, type ViewIntent } from './view.ts';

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
  // After a profile switch the old profile's tab is not "remembered" for the new one.
  assert.deepEqual(autoStart(streamingTab('A'), 'profile-2'), {});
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
