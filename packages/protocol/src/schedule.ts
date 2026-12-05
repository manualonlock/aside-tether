/**
 * Routine schedules (M17): pure date math and words, shared by the bridge (which fires runs) and the
 * phone (which previews the next run in the editor). All times are wall-clock times in the local time
 * zone of whoever calls it; dates are built from local fields (never `+24h`), so DST days keep the clock.
 */

export type RoutineSchedule =
  /** One run at a local date and time, `YYYY-MM-DDTHH:MM`. */
  | { kind: 'once'; at: string }
  /** Every N minutes (at least `MIN_EVERY_MINUTES`) from the routine's anchor. */
  | { kind: 'every'; minutes: number }
  | { kind: 'daily'; time: string }
  /** `days`: 0 = Sunday … 6 = Saturday. */
  | { kind: 'weekly'; days: number[]; time: string };

export const MIN_EVERY_MINUTES = 5;
/** Longest interval: one week. */
export const MAX_EVERY_MINUTES = 7 * 24 * 60;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

export function parseTime(time: string): { h: number; m: number } | null {
  const m = TIME_RE.exec(time);
  return m ? { h: Number(m[1]), m: Number(m[2]) } : null;
}

/** `YYYY-MM-DDTHH:MM` as a local date, or null when malformed or not a real date (Feb 30). */
export function parseLocal(at: string): Date | null {
  const m = LOCAL_RE.exec(at);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(y, mo - 1, d, h, mi);
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d ? date : null;
}

/** A local date as `YYYY-MM-DDTHH:MM` (the `once` format and a `datetime-local` value). */
export function toLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Problem with a schedule's shape, or null when it is valid. `now` given: a `once` must be in the future.
 * Words are for a person ("Pick at least one day").
 */
export function scheduleError(s: unknown, now?: Date): string | null {
  if (!s || typeof s !== 'object') return 'Choose a schedule';
  const v = s as Record<string, unknown>;
  switch (v.kind) {
    case 'once': {
      const at = typeof v.at === 'string' ? parseLocal(v.at) : null;
      if (!at) return 'Pick a date and time';
      if (now && at.getTime() <= now.getTime()) return 'Pick a time in the future';
      return null;
    }
    case 'every': {
      const n = v.minutes;
      if (typeof n !== 'number' || !Number.isInteger(n)) return 'Enter a whole number';
      if (n < MIN_EVERY_MINUTES) return `At least every ${MIN_EVERY_MINUTES} min`;
      if (n > MAX_EVERY_MINUTES) return 'At most once a week';
      return null;
    }
    case 'daily':
      return typeof v.time === 'string' && parseTime(v.time) ? null : 'Pick a time';
    case 'weekly': {
      if (!Array.isArray(v.days) || !v.days.length) return 'Pick at least one day';
      if (!v.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) || new Set(v.days).size !== v.days.length) return 'Pick at least one day';
      return typeof v.time === 'string' && parseTime(v.time) ? null : 'Pick a time';
    }
    default:
      return 'Choose a schedule';
  }
}

/**
 * The first run strictly after `after`, or null (a `once` in the past, a malformed schedule).
 * `every` runs on a grid from `anchor` (when the schedule was set or the routine switched on); without
 * one, `after` is the anchor.
 */
export function nextRun(s: RoutineSchedule, after: Date, anchor?: Date): Date | null {
  switch (s.kind) {
    case 'once': {
      const at = parseLocal(s.at);
      return at && at.getTime() > after.getTime() ? at : null;
    }
    case 'every': {
      if (!Number.isInteger(s.minutes) || s.minutes < 1) return null;
      const step = s.minutes * 60_000;
      const base = (anchor ?? after).getTime();
      if (base > after.getTime()) return new Date(base);
      const k = Math.floor((after.getTime() - base) / step) + 1;
      return new Date(base + k * step);
    }
    case 'daily':
    case 'weekly': {
      const t = parseTime(s.time);
      if (!t) return null;
      const days = s.kind === 'weekly' ? new Set(s.days) : null;
      if (days && !days.size) return null;
      // Eight days covers a weekly wrap to the same weekday next week.
      for (let off = 0; off <= 8; off++) {
        const c = new Date(after.getFullYear(), after.getMonth(), after.getDate() + off, t.h, t.m);
        if (days && !days.has(c.getDay())) continue;
        if (c.getTime() > after.getTime()) return c;
      }
      return null;
    }
  }
}

/** "Every 20 min", "Daily · 18:30", "Weekdays · 09:00", "Once · Sun 7 Dec 10:00". */
export function describe(s: RoutineSchedule): string {
  switch (s.kind) {
    case 'once': {
      const at = parseLocal(s.at);
      return at ? `Once · ${formatDateTime(at)}` : 'Once';
    }
    case 'every':
      return everyWords(s.minutes);
    case 'daily':
      return `Daily · ${s.time}`;
    case 'weekly':
      return `${daysWords(s.days)} · ${s.time}`;
  }
}

/** "Sun 7 Dec 10:00" */
export function formatDateTime(d: Date): string {
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "Mon 8 Dec, 09:00" (the editor's next-run line). */
export function formatNextRun(d: Date): string {
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function everyWords(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? 'Every day' : `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} h`;
  return `Every ${minutes} min`;
}

function daysWords(days: number[]): string {
  const set = new Set(days);
  if (set.size === 7) return 'Daily';
  if (set.size === 5 && [1, 2, 3, 4, 5].every((d) => set.has(d))) return 'Weekdays';
  if (set.size === 2 && set.has(0) && set.has(6)) return 'Weekends';
  // Monday first, as the editor's chips.
  return [1, 2, 3, 4, 5, 6, 0].filter((d) => set.has(d)).map((d) => DAYS[d]).join(', ');
}

const RRULE_DAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/**
 * Words for an iCalendar RRULE as Aside stores it (`DTSTART;TZID=…:20261102T113500\nRRULE:FREQ=…`), or
 * null when it uses something this does not read. The clock time is DTSTART's wall time (BYHOUR /
 * BYMINUTE win when present).
 */
export function describeRrule(rrule: string): string | null {
  if (typeof rrule !== 'string' || !rrule.trim()) return null;
  let start: { y: number; mo: number; d: number; h: number; mi: number } | null = null;
  let utc = false;
  let rule: Record<string, string> | null = null;
  for (const raw of rrule.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.lastIndexOf(':');
    const name = line.slice(0, colon).split(';')[0]!.toUpperCase();
    const value = line.slice(colon + 1);
    if (name === 'DTSTART') {
      const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/.exec(value);
      // A UTC start would be shown as if it were local wall time: let the raw rule speak.
      if (/Z$/i.test(value.trim())) utc = true;
      if (m) start = { y: +m[1]!, mo: +m[2]!, d: +m[3]!, h: +(m[4] ?? 0), mi: +(m[5] ?? 0) };
    } else if (name === 'RRULE' || (colon === -1 && line.startsWith('FREQ='))) {
      rule = {};
      for (const part of (colon === -1 ? line : value).split(';')) {
        const [k, v] = part.split('=');
        if (k && v !== undefined) rule[k.toUpperCase()] = v.toUpperCase();
      }
    }
  }
  if (utc) return null;
  if (!rule) {
    if (!start) return null;
    return `Once · ${formatDateTime(new Date(start.y, start.mo - 1, start.d, start.h, start.mi))}`;
  }
  // "1MO" (first Monday of the month) is not "every Monday".
  if (rule.BYDAY && /\d/.test(rule.BYDAY)) return null;
  const interval = rule.INTERVAL ? Number(rule.INTERVAL) : 1;
  if (!Number.isInteger(interval) || interval < 1) return null;
  const hour = rule.BYHOUR !== undefined ? Number(rule.BYHOUR) : start?.h;
  const minute = rule.BYMINUTE !== undefined ? Number(rule.BYMINUTE) : (start?.mi ?? 0);
  const clock = hour !== undefined && Number.isInteger(hour) && Number.isInteger(minute) && !rule.BYHOUR?.includes(',') ? `${pad(hour)}:${pad(minute)}` : null;
  let words: string;
  switch (rule.FREQ) {
    case 'MINUTELY':
      words = everyWords(interval);
      break;
    case 'HOURLY':
      words = everyWords(interval * 60);
      break;
    case 'DAILY':
      words = `${interval === 1 ? 'Daily' : `Every ${interval} days`}${clock ? ` · ${clock}` : ''}`;
      break;
    case 'WEEKLY': {
      const days = rule.BYDAY ? rule.BYDAY.split(',').map((d) => RRULE_DAYS[d]) : start ? [new Date(start.y, start.mo - 1, start.d).getDay()] : [];
      if (!days.length || days.some((d) => d === undefined)) return null;
      const label = daysWords(days as number[]);
      words = `${interval === 1 ? label : `Every ${interval} weeks · ${label}`}${clock ? ` · ${clock}` : ''}`;
      break;
    }
    default:
      return null;
  }
  if (rule.COUNT && /^\d+$/.test(rule.COUNT)) words += ` · ${rule.COUNT} times`;
  else if (rule.UNTIL) {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(rule.UNTIL);
    if (m) words += ` · until ${+m[3]!} ${MONTHS[+m[2]! - 1]}`;
  }
  return words;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
