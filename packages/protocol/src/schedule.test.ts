// Wall-clock math is checked in a zone with DST (last Sunday of March / October).
process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, describeRrule, nextRun, parseLocal, scheduleError, toLocalInput } from './schedule.ts';

const local = (s: string) => parseLocal(s)!;
const iso = (d: Date | null) => (d ? toLocalInput(d) : null);

test('daily keeps its clock time across the spring-forward and fall-back nights', () => {
  // 29 Mar 2026: 02:00 -> 03:00. A 09:00 routine is 23 h after the previous one, still at 09:00.
  assert.equal(iso(nextRun({ kind: 'daily', time: '09:00' }, local('2026-03-28T09:00'))), '2026-03-29T09:00');
  assert.equal(iso(nextRun({ kind: 'daily', time: '09:00' }, local('2026-10-24T09:30'))), '2026-10-25T09:00');
  const spring = nextRun({ kind: 'daily', time: '09:00' }, local('2026-03-28T09:00'))!;
  assert.equal(spring.getTime() - local('2026-03-28T09:00').getTime(), 23 * 3600_000);
});

test('daily: later today, else tomorrow; strictly after the given time', () => {
  assert.equal(iso(nextRun({ kind: 'daily', time: '18:30' }, local('2026-12-05T10:00'))), '2026-12-05T18:30');
  assert.equal(iso(nextRun({ kind: 'daily', time: '18:30' }, local('2026-12-05T18:30'))), '2026-12-06T18:30');
});

test('weekly wraps to next week, and to the same weekday when only today is picked and its time passed', () => {
  // 5 Dec 2026 is a Saturday.
  assert.equal(iso(nextRun({ kind: 'weekly', days: [1, 3], time: '09:00' }, local('2026-12-05T12:00'))), '2026-12-07T09:00');
  assert.equal(iso(nextRun({ kind: 'weekly', days: [6], time: '09:00' }, local('2026-12-05T12:00'))), '2026-12-12T09:00');
  assert.equal(iso(nextRun({ kind: 'weekly', days: [6], time: '13:00' }, local('2026-12-05T12:00'))), '2026-12-05T13:00');
  assert.equal(nextRun({ kind: 'weekly', days: [], time: '13:00' }, local('2026-12-05T12:00')), null);
});

test('every runs on a grid from its anchor; once in the past has no next run', () => {
  const anchor = local('2026-12-05T10:00');
  assert.equal(iso(nextRun({ kind: 'every', minutes: 20 }, local('2026-12-05T10:45'), anchor)), '2026-12-05T11:00');
  assert.equal(iso(nextRun({ kind: 'every', minutes: 20 }, local('2026-12-05T11:00'), anchor)), '2026-12-05T11:20');
  assert.equal(iso(nextRun({ kind: 'every', minutes: 5 }, local('2026-12-05T10:00'))), '2026-12-05T10:05');
  assert.equal(nextRun({ kind: 'once', at: '2026-12-05T09:00' }, local('2026-12-05T10:00')), null);
  assert.equal(iso(nextRun({ kind: 'once', at: '2026-12-07T10:00' }, local('2026-12-05T10:00'))), '2026-12-07T10:00');
});

test('describe says the schedule in words', () => {
  assert.equal(describe({ kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }), 'Weekdays · 09:00');
  assert.equal(describe({ kind: 'weekly', days: [0, 6], time: '10:00' }), 'Weekends · 10:00');
  assert.equal(describe({ kind: 'weekly', days: [0, 3, 1], time: '07:15' }), 'Mon, Wed, Sun · 07:15');
  assert.equal(describe({ kind: 'every', minutes: 20 }), 'Every 20 min');
  assert.equal(describe({ kind: 'every', minutes: 60 }), 'Every hour');
  assert.equal(describe({ kind: 'every', minutes: 180 }), 'Every 3 h');
  assert.equal(describe({ kind: 'daily', time: '18:30' }), 'Daily · 18:30');
  assert.equal(describe({ kind: 'once', at: '2026-12-07T10:00' }), 'Once · Mon 7 Dec 10:00');
});

test('describeRrule reads what Aside writes, and gives up on what it cannot read', () => {
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T113500\nRRULE:FREQ=MINUTELY;INTERVAL=20;COUNT=9'), 'Every 20 min · 9 times');
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'), 'Weekdays · 09:00');
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=DAILY;BYHOUR=18;BYMINUTE=30;UNTIL=20261231T000000Z'), 'Daily · 18:30 · until 31 Dec');
  assert.equal(describeRrule('RRULE:FREQ=HOURLY;INTERVAL=2'), 'Every 2 h');
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261207T100000'), 'Once · Mon 7 Dec 10:00');
  assert.equal(describeRrule('RRULE:FREQ=YEARLY'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000Z\nRRULE:FREQ=DAILY'), null);
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T090000\nRRULE:FREQ=MONTHLY;BYDAY=1MO'), null);
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T090000\nRRULE:FREQ=WEEKLY;BYDAY=1MO'), null);
  assert.equal(describeRrule(''), null);
});

test('scheduleError: every at least 5 min, weekly needs a day, once must be in the future', () => {
  const now = local('2026-12-05T10:00');
  assert.equal(scheduleError({ kind: 'every', minutes: 4 }), 'At least every 5 min');
  assert.equal(scheduleError({ kind: 'every', minutes: 5 }), null);
  assert.equal(scheduleError({ kind: 'weekly', days: [], time: '09:00' }), 'Pick at least one day');
  assert.equal(scheduleError({ kind: 'once', at: '2026-12-05T09:59' }, now), 'Pick a time in the future');
  assert.equal(scheduleError({ kind: 'once', at: '2026-02-30T10:00' }, now), 'Pick a date and time');
  assert.equal(scheduleError({ kind: 'daily', time: '24:00' }), 'Pick a time');
  assert.equal(scheduleError({ kind: 'hourly' }), 'Choose a schedule');
});
