import { test } from 'node:test';
import assert from 'node:assert/strict';

test('G-011: ✕ on a tab the bridge cannot close explains instead of sending a close that does nothing', async () => {
  const { closeAction, CLOSE_HINT } = await import('./tab-sheet.ts');
  assert.equal(closeAction({ closeable: false }), 'hint');
  assert.equal(closeAction({}), 'close', 'missing = closeable (CDP, tabs Aside Tether opened)');
  assert.equal(closeAction({ closeable: true }), 'close');
  assert.match(CLOSE_HINT, /laptop/);
});

test('G-012: a pending or failing profile switch never blocks picking another profile; the latest pick wins', async () => {
  const { profileButton } = await import('./tab-sheet.ts');
  const work = { id: 'work', connected: true };
  const home = { id: 'home', connected: true };
  // On home, a switch to work is pending (its driver keeps failing).
  assert.deepEqual(profileButton(home, 'home', 'work', 'profile'), { checked: false, disabled: false, sends: true }, 'back to the working profile');
  assert.deepEqual(profileButton(work, 'home', 'work', 'profile'), { checked: true, disabled: false, sends: false }, 'the pending pick is shown, not sent twice');
  assert.deepEqual(profileButton({ id: 'lab', connected: true }, 'home', 'work', 'profile').disabled, false);
  // Settled: the bridge's profile decides again.
  assert.deepEqual(profileButton(home, 'home', null, null), { checked: true, disabled: false, sends: false });
  assert.equal(profileButton({ id: 'off', connected: false }, 'home', null, null).disabled, true, 'a disconnected profile stays disabled');
  assert.equal(profileButton(work, 'home', null, 'new-tab').disabled, true, 'a new tab being opened still holds the sheet');
});

test('G-015: while an agent run is live in this profile the sheet offers the tab it works in', async () => {
  const { agentTab } = await import('./tab-sheet.ts');
  const tab = (id: string) => ({ id, title: id, url: `https://${id}.test/`, active: false });
  const tabs = [tab('t1'), tab('t2'), tab('t3')];
  const s = (id: string, anchorTargetId: string | undefined, updatedAt: string, profileId = 'home') => ({ id, title: id, status: 'running', createdAt: '', updatedAt, profileId, anchorTargetId });
  const running = new Set(['run1', 'run2']);
  const sessions = [s('idle1', 't1', '2026-11-27T10:05:00Z'), s('run1', 't2', '2026-11-27T10:01:00Z'), s('run2', 't3', '2026-11-27T10:03:00Z')];

  assert.equal(agentTab(sessions, running, tabs, 'home'), 't3', 'the most recently active live run; idle sessions never count');
  assert.equal(agentTab(sessions, new Set(), tabs, 'home'), null, 'no live run: no offer');
  assert.equal(agentTab(sessions, null, tabs, 'home'), null, 'run state not known yet');
  assert.equal(agentTab([s('run1', 'gone', '2026-11-27T10:01:00Z')], running, tabs, 'home'), null, 'its tab is not open in this profile');
  assert.equal(agentTab([s('run1', undefined, '2026-11-27T10:01:00Z')], running, tabs, 'home'), null, 'no anchor tab known');
  assert.equal(agentTab([s('run1', 't2', '2026-11-27T10:01:00Z', 'work')], running, tabs, 'home'), null, 'a run in another profile');
  assert.equal(agentTab([s('run1', 't2', '2026-11-27T10:01:00Z', 'work')], running, tabs, null), 't2', 'no profile notion (CDP)');
});

test('M12: new-tab address input trims values and ignores blank submits', async () => {
  const { newTabTarget } = await import('./tab-sheet.ts');
  assert.equal(newTabTarget(''), null);
  assert.equal(newTabTarget('   \t\n '), null);
  assert.equal(newTabTarget('  github.com/openai  '), 'github.com/openai');
  assert.equal(newTabTarget('weather berlin'), 'weather berlin');
});

/** The part of app.tsx's `openNewTab` around `openTab`: "Opening tab…", the busy New button, toasts. */
async function newTabHarness() {
  const { openTab } = await import('./tab-sheet.ts');
  const held: { url?: string; resolve: (tab: unknown) => void; reject: (e: Error) => void }[] = [];
  const ask = ((_t: string, p: { url?: string }) => new Promise((resolve, reject) => held.push({ url: p.url, resolve, reject }))) as never;
  const ui = { gen: 0, opening: false, busy: false, toasts: [] as string[], started: [] as string[] };
  const opens = { current: null as number | null };
  const open = (url?: string) => {
    ui.busy = true;
    ui.gen += 1;
    ui.opening = true;
    return openTab(ask, opens, () => ui.gen, ui.gen, url, {
      start: (tab) => {
        ui.started.push(tab.id);
        ui.opening = false;
      },
      failed: (e: Error | null) => {
        ui.opening = false;
        if (e) ui.toasts.push(e.message);
      },
      done: () => {
        ui.busy = false;
      },
    });
  };
  const shown = () => ({ opening: ui.opening, busy: ui.busy, toasts: [...ui.toasts], started: [...ui.started] });
  return { held, ui, open, shown };
}
const newTab = (id: string) => ({ id, title: id, url: `https://${id}.test/`, active: true });

test('B-019: an older new-tab open that fails leaves the newer open its "Opening tab…", busy New and no toast', async () => {
  const { held, open, shown } = await newTabHarness();
  const first = open('https://one.example/');
  const second = open('https://two.example/'); // bookmark rows stay tappable while New is busy
  assert.deepEqual(held.map((h) => h.url), ['https://one.example/', 'https://two.example/']);

  held[0]!.reject(new Error('OLD-FAIL-ONE'));
  await first;
  assert.deepEqual(shown(), { opening: true, busy: true, toasts: [], started: [] }, 'the second open is still on its way');

  held[1]!.resolve(newTab('two'));
  await second;
  assert.deepEqual(shown(), { opening: false, busy: false, toasts: [], started: ['two'] }, 'the newer open completes as usual');
});

test('B-019: an older new-tab open that succeeds late does not free New while the newer one is pending', async () => {
  const { held, open, shown } = await newTabHarness();
  const first = open('https://one.example/');
  const second = open('https://two.example/');
  held[0]!.resolve(newTab('one'));
  await first;
  assert.deepEqual(shown(), { opening: true, busy: true, toasts: [], started: [] }, 'not streamed (as before), and New stays busy');
  held[1]!.reject(new Error('NEW-FAIL-TWO'));
  await second;
  assert.deepEqual(shown(), { opening: false, busy: false, toasts: ['NEW-FAIL-TWO'], started: [] }, 'the latest open reports its own failure');
});

test('B-019: the latest new-tab open always frees New, also after the user picked another tab meanwhile', async () => {
  const one = await newTabHarness();
  const failing = one.open();
  one.held[0]!.reject(new Error('FAIL'));
  await failing;
  assert.deepEqual(one.shown(), { opening: false, busy: false, toasts: ['FAIL'], started: [] }, 'a single failing open: toast, overlay gone, New free');

  const left = await newTabHarness();
  const late = left.open('https://one.example/');
  left.ui.gen += 1; // the user picked an existing tab while the open was pending
  left.held[0]!.reject(new Error('FAIL-AFTER-LEAVING'));
  await late;
  assert.deepEqual(left.shown(), { opening: false, busy: false, toasts: [], started: [] }, 'nothing to say about an open the user left; New is not stuck');

  const made = await newTabHarness();
  const created = made.open('https://one.example/');
  made.ui.gen += 1;
  made.held[0]!.resolve(newTab('one'));
  await created;
  assert.equal(made.shown().busy, false, 'New is not stuck when the tab opens after the user left');
  assert.deepEqual(made.shown().started, [], 'and the stream stays on the tab the user picked');
});

test('pinTiles: every pin gets a tile, with its open pinned tab when there is one; unpinned tabs stay in the list', async () => {
  const { pinTiles } = await import('./tab-sheet.ts');
  const pins = [
    { title: 'Gmail', url: 'https://mail.google.com/mail/u/0/#inbox', iconUrl: 'data:image/png;base64,AA' },
    { title: 'Edux', url: 'https://gakko.pjwstk.edu.pl/edux/10124' },
  ];
  const tabs = [
    { id: 'g', title: 'Inbox (3)', url: 'https://mail.google.com/mail/u/0/#label/x', pinned: true },
    { id: 'n', title: 'New Tab', url: 'chrome://newtab/', pinned: true },
    { id: 'x', title: 'Other', url: 'https://example.com/', pinned: true },
    { id: 'm', title: 'Gmail too', url: 'https://mail.google.com/', pinned: false },
  ];
  const { tiles, rest } = pinTiles(pins, tabs);
  assert.deepEqual(tiles.map((t) => [t.title, t.tab?.id ?? null]), [['Gmail', 'g'], ['Edux', null], ['Other', 'x']]);
  assert.equal(tiles[0]!.iconUrl, 'data:image/png;base64,AA');
  assert.deepEqual(rest.map((t) => t.id), ['n', 'm'], 'a pinned New Tab and an unpinned tab of a pinned site stay in the list');
  assert.deepEqual(pinTiles([], [{ id: 'a', title: 'A', url: 'https://a.example/' }]).tiles, []);
});
