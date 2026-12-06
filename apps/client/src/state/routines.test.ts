process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextRun, type AgentOptions, type AsideRoutineSummary, type RoutineSummary } from '@aside-tether/protocol';
import { blankForm, duration, formDraft, formErrors, formFromRoutine, nextRunLine, relIn, routineFastOk, routinePrefs, routineSeed, runDot, runNote, saveKey, runStart, scheduleLine, seedPrefs, unpinDefault, visibleAside } from './routines.ts';

const now = new Date(2026, 11, 5, 10, 0).getTime(); // Sat 5 Dec 2026 10:00
const prefsNone = { profileId: 'p1', model: null, effort: null, fast: false, skills: [] };
const at = (h: number, m = 0, d = 5) => new Date(2026, 11, d, h, m).toISOString();

const tether = (patch: Partial<RoutineSummary> = {}): RoutineSummary => ({
  source: 'tether',
  id: 'r1',
  name: 'Every 5 min',
  prompt: 'Say hi',
  schedule: { kind: 'every', minutes: 20 },
  enabled: true,
  scheduleText: 'Every 20 min',
  nextRunAt: at(13),
  lastRun: null,
  runningRunId: null,
  runningSessionId: null,
  createdAt: at(9),
  updatedAt: at(9),
  ...patch,
});
const aside = (id: string, status: string): AsideRoutineSummary => ({ source: 'aside', id, name: id, prompt: '', status, scheduleText: null, rrule: 'RRULE:FREQ=YEARLY', nextRunAt: null, lastRun: null, runningSessionId: null });

test('card line: schedule in words, then the next run or Paused; an unread Aside rule shows raw', () => {
  assert.equal(scheduleLine(tether(), now), 'Every 20 min · in 3h');
  assert.equal(scheduleLine(tether({ enabled: false }), now), 'Every 20 min · Paused');
  assert.equal(scheduleLine(tether({ nextRunAt: at(10, 12) }), now), 'Every 20 min · in 12 min');
  assert.equal(scheduleLine(aside('a', 'active'), now), 'RRULE:FREQ=YEARLY');
  assert.equal(scheduleLine(aside('a', 'paused'), now), 'RRULE:FREQ=YEARLY · Paused');
});

test('Aside routines: finished ones hide behind "Show finished"', () => {
  const list = [aside('a', 'active'), aside('b', 'deleted'), aside('c', 'paused')];
  assert.deepEqual(visibleAside(list, false), { shown: [list[0], list[2]], finished: 1 });
  assert.equal(visibleAside(list, true).shown.length, 3);
});

test('run rows: start, duration and note', () => {
  assert.equal(runStart(at(9), now), 'Today 09:00');
  assert.equal(runStart(at(18, 30, 4), now), 'Yesterday 18:30');
  assert.equal(runStart(at(9, 0, 3), now), 'Thu 3 Dec 09:00');
  assert.equal(duration({ startedAt: at(9), endedAt: new Date(Date.parse(at(9)) + 192_000).toISOString() }), '3m 12s');
  assert.equal(duration({ startedAt: at(9) }), '');
  assert.equal(runNote({ id: 'x', startedAt: at(9), status: 'skipped' }), 'Skipped — previous run still going');
  assert.match(runNote({ id: 'x', startedAt: at(9), endedAt: at(10), status: 'skipped', count: 4, summary: 'previous run still going' }), /^Skipped — previous run still going · 4 times, last \d\d:\d\d$/);
  assert.equal(runNote({ id: 'x', startedAt: at(9), status: 'missed' }), 'Missed while the bridge was off');
  assert.equal(relIn(at(10, 0), now), 'now');
});

test('editor: errors per field, the next-run line, and a round trip through a saved routine', () => {
  const f = blankForm(now);
  assert.deepEqual(Object.keys(formErrors(f, now)).sort(), ['name', 'prompt']);
  const weekly = { ...f, name: 'Inbox', prompt: 'Check mail', kind: 'weekly' as const, days: [], time: '09:00' };
  assert.equal(formErrors(weekly, now).schedule, 'Pick at least one day');
  assert.equal(nextRunLine(weekly, now), 'Pick at least one day');
  assert.equal(nextRunLine({ ...weekly, days: [1] }, now), 'Next run: Mon 7 Dec, 09:00');
  assert.equal(formErrors({ ...weekly, kind: 'every', every: '4', unit: 'min' }, now).schedule, 'At least every 5 min');
  const pastOnce = { ...weekly, kind: 'once' as const, date: '2020-01-01', time: '09:00' };
  assert.equal(formErrors(pastOnce, now).schedule, 'Pick a time in the future');
  assert.equal(formErrors(pastOnce, now, { kind: 'once', at: '2020-01-01T09:00' }).schedule, undefined);

  const prefs = { profileId: 'p1', model: 'anthropic/x', effort: 'low', fast: true, skills: ['s'] };
  const draft = formDraft({ ...weekly, kind: 'every', every: '2', unit: 'h', continueSession: true }, prefs, false);
  assert.deepEqual(draft, { name: 'Inbox', prompt: 'Check mail', schedule: { kind: 'every', minutes: 120 }, profileId: 'p1', model: 'anthropic/x', effort: 'low', continueSession: true });
  const back = formFromRoutine({ ...draft }, now);
  assert.equal(back.kind, 'every');
  assert.equal(back.every, '2');
  assert.equal(back.unit, 'h');
});

test('a stopped run with partial output still says Stopped; each quiet state has its own dot', () => {
  const run = { id: 'x', startedAt: at(9), status: 'stopped' as const };
  assert.equal(runNote(run), 'Stopped');
  assert.equal(runNote({ ...run, summary: '1 2 3' }), 'Stopped — 1 2 3');
  assert.deepEqual(['stopped', 'skipped', 'missed', 'failed', 'ok', 'running'].map((status) => runDot({ status: status as never })), ['stopped', 'skipped', 'missed', 'bad', 'ok', 'live']);
});

test('a model that is not pinned stays Default in the editor and in a new routine', () => {
  const def = { provider: 'openai-codex', modelId: 'gpt-6.2-sol', thinkingLevel: 'low', fastMode: false };
  const session = { profileId: 'p1', model: 'openai-codex/gpt-6.2-sol', effort: 'low', fast: false, skills: [] };
  assert.deepEqual(routinePrefs(tether({ profileId: 'p2' }), session), { profileId: 'p2', model: null, effort: null, fast: false, skills: [] });
  assert.equal(routinePrefs(tether({ model: 'claude-code/haiku' }), session).model, 'claude-code/haiku');
  assert.deepEqual(unpinDefault(session, def), { ...session, model: null, effort: null });
  assert.equal(unpinDefault({ ...session, model: 'claude-code/haiku' }, def).model, 'claude-code/haiku');
  // The draft of an unpinned routine carries no model, effort or speed.
  const draft = formDraft({ ...blankForm(now), name: 'n', prompt: 'p' }, unpinDefault(session, def), true);
  assert.equal('model' in draft || 'effort' in draft || 'speed' in draft, false);
  assert.deepEqual(seedPrefs({ profileId: 'p3', model: 'claude-code/haiku', effort: 'high', speed: 'fast' }, session, def), { profileId: 'p3', model: 'claude-code/haiku', effort: 'high', fast: true, skills: [] });
});

test('Repeat as routine: the first prompt of a complete chat, the last of a partly loaded one, none when nobody wrote one', () => {
  const prompts = [null, '  Check the inbox\nand summarise  ', 'thanks'];
  assert.deepEqual(routineSeed(prompts, true, { profileId: 'p1' }), { name: 'Check the inbox', prompt: 'Check the inbox\nand summarise', meta: { profileId: 'p1' } });
  assert.equal(routineSeed(prompts, false, undefined)?.prompt, 'thanks');
  assert.equal(routineSeed([null, ' '], true, undefined), null);
  assert.equal(routineSeed(['x'.repeat(100)], true, undefined)!.name.length, 60);
});

test('a phone in New York edits a routine of a bridge in Warsaw: preview, validation and save use the Mac\'s zone', (t) => {
  process.env.TZ = 'America/New_York';
  t.after(() => (process.env.TZ = 'Europe/Warsaw'));
  const bridge = 'Europe/Warsaw';
  const phoneNow = Date.parse('2026-12-06T15:44:00Z'); // 10:44 on the phone, 16:44 on the Mac
  const f = { ...blankForm(phoneNow, bridge), name: 'Inbox', prompt: 'Check mail', kind: 'once' as const, date: '2026-12-07', time: '09:00' };
  // What the bridge schedules for this wall time (it runs in its own zone).
  const bridgeNext = nextRun(formDraft(f, prefsNone, false).schedule, new Date(phoneNow), undefined, bridge)!;
  assert.equal(bridgeNext.toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(nextRunLine(f, phoneNow, undefined, bridge), 'Next run: Mon 7 Dec, 09:00 (Mac\'s time, Warsaw)');
  assert.deepEqual(formErrors(f, phoneNow, undefined, bridge), {});
  // Noon today is still ahead on the phone but past on the Mac: refused here as the bridge would refuse it.
  const noon = { ...f, date: '2026-12-06', time: '12:00' };
  assert.equal(formErrors(noon, phoneNow, undefined, bridge).schedule, 'Pick a time in the future');
  assert.equal(nextRunLine(noon, phoneNow, undefined, bridge), 'Pick a time in the future');
  // The blank form's once default is in the future on the Mac.
  assert.deepEqual(formErrors({ ...blankForm(phoneNow, bridge), name: 'n', prompt: 'p', kind: 'once' }, phoneNow, undefined, bridge), {});
});

test('Fast picked on a routine that follows a fast-capable default model is saved', () => {
  const opts = {
    profiles: [],
    models: [{ ref: 'openai-codex/fixture-sol', provider: 'openai-codex', id: 'fixture-sol', name: 'Fixture Sol', fastMode: true }],
    defaultModel: { provider: 'openai-codex', modelId: 'fixture-sol', thinkingLevel: 'low' },
  } as unknown as AgentOptions;
  const prefs = { ...prefsNone, fast: true };
  assert.equal(routineFastOk(opts, prefs), true);
  const draft = formDraft({ ...blankForm(now), name: 'n', prompt: 'p' }, prefs, routineFastOk(opts, prefs));
  assert.equal(draft.speed, 'fast');
  assert.equal('model' in draft, false);
  // A pinned model without fast mode still drops it.
  assert.equal(routineFastOk({ ...opts, models: [...opts.models, { ref: 'x/slow', provider: 'x', id: 'slow', name: 'Slow', thinkingLevels: [], fastMode: false }] } as AgentOptions, { ...prefs, model: 'x/slow' }), false);
});

test('a finished one-off opened for a rename says No run left, not Pick a time in the future', () => {
  const stored = { kind: 'once' as const, at: '2020-01-01T09:00' };
  const f = { ...formFromRoutine({ name: 'Old', prompt: 'p', schedule: stored }, now), name: 'Renamed' };
  assert.deepEqual(formErrors(f, now, stored), {});
  assert.equal(nextRunLine(f, now, stored), 'No run left');
  // Moved to another past time: both say so.
  const moved = { ...f, date: '2020-02-01' };
  assert.equal(formErrors(moved, now, stored).schedule, 'Pick a time in the future');
  assert.equal(nextRunLine(moved, now, stored), 'Pick a time in the future');
});

test('the editor opens on the Mac\'s calendar: blank defaults and a stored one-off do not follow the phone\'s clock', (t) => {
  t.after(() => (process.env.TZ = 'Europe/Warsaw'));
  const bridge = 'Europe/Warsaw';
  // 01:30 in Warsaw, 20:30 the evening before in New York; the phone's 02:00 does not exist that night (spring forward).
  process.env.TZ = 'America/New_York';
  const springNow = Date.parse('2027-03-14T00:30:00Z');
  const blank = blankForm(springNow, bridge);
  assert.equal(blank.time, '02:00'); // the Mac's next full hour
  assert.equal(blank.date, '2027-03-15'); // the Mac's tomorrow
  // An existing one-off opened and saved with only a new name keeps its instant.
  const now = Date.parse('2027-03-20T12:00:00Z');
  for (const phone of ['America/New_York', 'America/Nuuk']) {
    process.env.TZ = phone; // Nuuk springs forward over its midnight: 23:30 on 27 Mar does not exist there
    for (const at of ['2027-03-28T23:30', '2027-03-27T23:30']) {
      const schedule = { kind: 'once' as const, at };
      const f = { ...formFromRoutine({ name: 'Old', prompt: 'p', schedule, continueSession: false }, now, bridge), name: 'New' };
      const saved = formDraft(f, prefsNone, false).schedule;
      assert.deepEqual(saved, schedule, `${phone} ${at}`);
      assert.equal(nextRun(saved, new Date(now), undefined, bridge)!.toISOString(), nextRun(schedule, new Date(now), undefined, bridge)!.toISOString());
      assert.deepEqual(formErrors(f, now, schedule, bridge), {});
    }
  }
});

test('B-063 a routine save keeps its key while the same draft is resent, a changed draft gets a new one', () => {
  const draftA = { name: 'A', prompt: 'p', schedule: { kind: 'every', minutes: 60 } };
  const first = saveKey(null, draftA);
  assert.match(first.key, /^[\w-]{8,128}$/);
  assert.equal(saveKey(first, { ...draftA }).key, first.key, 'a resend after a lost reply reuses the key');
  assert.notEqual(saveKey(first, { ...draftA, name: 'B' }).key, first.key, 'an edited draft is a new save');
});

test('B-101 editorBack: Cancel or Back from an editor opened from a chat returns to that chat (null), else to the routine or the list', async () => {
  const { editorBack } = await import('./routines.ts');
  const routine = { id: 'r1', name: 'Inbox' } as RoutineSummary;
  assert.equal(editorBack({ kind: 'edit', seed: { name: 'x', prompt: 'y' }, fromChat: true }), null);
  assert.deepEqual(editorBack({ kind: 'edit', routine }), { kind: 'detail', id: 'r1', source: 'tether', name: 'Inbox' });
  assert.deepEqual(editorBack({ kind: 'edit' }), { kind: 'list' });
  assert.deepEqual(editorBack({ kind: 'edit', copyOf: { id: 'a' } as AsideRoutineSummary }), { kind: 'list' });
});
