process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AsideRoutineSummary, RoutineSummary } from '@aside-tether/protocol';
import { blankForm, duration, formDraft, formErrors, formFromRoutine, nextRunLine, relIn, runNote, runStart, scheduleLine, visibleAside } from './routines.ts';

const now = new Date(2026, 11, 5, 10, 0).getTime(); // Sat 5 Dec 2026 10:00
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
