// Wall-clock math is checked in a zone with DST (last Sunday of March / October).
process.env.TZ = 'Europe/Warsaw';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, describeRrule, formatNextRun, nextRun, parseLocal, scheduleError, toLocalInput } from './schedule.ts';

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

test('an explicit time zone (the bridge\'s) wins over the caller\'s: wall times, DST gap and fold, validation and words', () => {
  const ny = 'America/New_York';
  const now = new Date('2026-12-06T15:44:00Z'); // 10:44 in New York, 16:44 in Warsaw (this process)
  // 09:00 tomorrow in New York is 14:00Z; in this process's zone it would be 08:00Z.
  assert.equal(nextRun({ kind: 'once', at: '2026-12-07T09:00' }, now, undefined, ny)?.toISOString(), '2026-12-07T14:00:00.000Z');
  assert.equal(nextRun({ kind: 'once', at: '2026-12-07T09:00' }, now)?.toISOString(), '2026-12-07T08:00:00.000Z');
  // Noon today: still ahead in New York, already past here.
  assert.equal(scheduleError({ kind: 'once', at: '2026-12-06T12:00' }, now, ny), null);
  assert.equal(scheduleError({ kind: 'once', at: '2026-12-06T12:00' }, now), 'Pick a time in the future');
  assert.equal(scheduleError({ kind: 'once', at: '2026-02-30T10:00' }, now, ny), 'Pick a date and time');
  // New York springs forward on 14 Mar 2027 (02:00 -> 03:00): daily 09:00 keeps its clock, 23 h later.
  const sat = new Date('2027-03-13T14:00:00Z'); // Sat 09:00 EST
  assert.equal(nextRun({ kind: 'daily', time: '09:00' }, sat, undefined, ny)?.toISOString(), '2027-03-14T13:00:00.000Z');
  // A wall time in the gap rolls forward (as a local Date does); one in the fall-back fold is its first occurrence.
  assert.equal(parseLocal('2027-03-14T02:30', ny)?.toISOString(), '2027-03-14T07:30:00.000Z');
  assert.equal(parseLocal('2026-11-01T01:30', ny)?.toISOString(), '2026-11-01T05:30:00.000Z');
  // Weekly picks the weekday in that zone: 01:00Z Mon 7 Dec is still Sunday evening in New York.
  assert.equal(nextRun({ kind: 'weekly', days: [0], time: '21:00' }, new Date('2026-12-07T01:00:00Z'), undefined, ny)?.toISOString(), '2026-12-07T02:00:00.000Z');
  assert.equal(toLocalInput(new Date('2026-12-07T14:00:00Z'), ny), '2026-12-07T09:00');
  assert.equal(formatNextRun(new Date('2026-12-07T14:00:00Z'), ny), 'Mon 7 Dec, 09:00');
  assert.equal(describe({ kind: 'once', at: '2026-12-07T09:00' }, ny), 'Once · Mon 7 Dec 09:00');
  // An unknown zone falls back to the caller's.
  assert.equal(nextRun({ kind: 'once', at: '2026-12-07T09:00' }, now, undefined, 'Not/AZone')?.toISOString(), '2026-12-07T08:00:00.000Z');
});

test('describeRrule gives up on rules it only half reads instead of naming another schedule', () => {
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=DAILY;BYDAY=MO,WE'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=HOURLY;BYMINUTE=0,30'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO;BYSETPOS=1'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR,SA,SU'), null);
  assert.equal(describeRrule('DTSTART:20260230T090000'), null);
  assert.equal(describeRrule('DTSTART;TZID=America/New_York:20261102T090000\nRRULE:FREQ=DAILY'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=DAILY;BYHOUR=25'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=DAILY;UNTIL=soon'), null);
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=DAILY\nEXDATE:20261103T090000'), null);
  // Still read: same-zone TZID, plain weekly days, single clock overrides, COUNT / UNTIL.
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T090000\nRRULE:FREQ=DAILY;INTERVAL=2;COUNT=3'), 'Every 2 days · 09:00 · 3 times');
  assert.equal(describeRrule('DTSTART:20261102T090000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE'), 'Every 2 weeks · Mon, Wed · 09:00');
});

test('describeRrule: a date-only start is not shown at midnight, and a UTC UNTIL is the schedule zone\'s date', () => {
  assert.equal(describeRrule('DTSTART;VALUE=DATE:20261102\nRRULE:FREQ=DAILY'), null);
  assert.equal(describeRrule('DTSTART:20261102\nRRULE:FREQ=DAILY'), null);
  assert.equal(describeRrule('DTSTART;VALUE=DATE:20261102'), null);
  assert.equal(describeRrule('DTSTART;VALUE=PERIOD:20261102T090000\nRRULE:FREQ=DAILY'), null);
  // 23:30Z on 31 Dec is 00:30 on 1 Jan in Warsaw: the 00:15 run that day is still in.
  assert.equal(describeRrule('DTSTART;TZID=Europe/Warsaw:20261102T001500\nRRULE:FREQ=DAILY;UNTIL=20261231T233000Z'), 'Daily · 00:15 · until 1 Jan');
  // Still read: an explicit DATE-TIME start, a floating UNTIL.
  assert.equal(describeRrule('DTSTART;VALUE=DATE-TIME:20261102T090000\nRRULE:FREQ=DAILY;UNTIL=20261231T090000'), 'Daily · 09:00 · until 31 Dec');
});
