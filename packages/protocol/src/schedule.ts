/**
 * Routine schedules (M17): pure date math and words, shared by the bridge (which fires runs) and the
 * phone (which previews the next run in the editor). All times are wall-clock times in the local time
 * zone of whoever calls it, or in `timeZone` (IANA) when given: the phone passes the bridge's zone, so its
 * editor checks and previews what the bridge will schedule. Dates are built from wall-clock fields (never
 * `+24h`), so DST days keep the clock; a time in a spring-forward gap rolls forward, one in a fall-back
 * fold is its first occurrence (as a local `Date` does).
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

/** Wall-clock fields of an instant (`mo` 1–12, `dow` 0 = Sunday). */
interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  dow: number;
}

const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

/** A formatter for `timeZone`, or null when the zone is not given or this runtime does not know it. */
function zoneFormat(timeZone: string | undefined): Intl.DateTimeFormat | null {
  if (!timeZone) return null;
  let f = zoneFormats.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    } catch {
      f = null; // an unknown zone: the caller's own
    }
    zoneFormats.set(timeZone, f);
  }
  return f;
}

/** The wall clock of `d` in `timeZone`, else in the local zone. */
function wall(d: Date, timeZone?: string): Wall {
  const f = zoneFormat(timeZone);
  if (!f) return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), dow: d.getDay() };
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), dow: DAYS.indexOf(p.weekday!) };
}

/** UTC offset of `timeZone` at instant `t`, in ms. */
function offsetAt(t: number, timeZone: string): number {
  const w = wall(new Date(t), timeZone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(t / 60_000) * 60_000;
}

/** The instant of a wall-clock time in `timeZone`, else local. Fields may overflow (day 32 = next month's 1st). */
function fromWall(y: number, mo: number, d: number, h: number, mi: number, timeZone?: string): Date {
  if (!zoneFormat(timeZone)) return new Date(y, mo - 1, d, h, mi);
  const tz = timeZone!;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const before = offsetAt(guess - 86_400_000, tz);
  const after = offsetAt(guess + 86_400_000, tz);
  const fits = [guess - before, guess - after].filter((t) => offsetAt(t, tz) === guess - t);
  // Two fits: the fall-back fold, take the first. None: the spring-forward gap, read with the offset before it.
  return new Date(fits.length ? Math.min(...fits) : guess - before);
}

/** `YYYY-MM-DDTHH:MM` as a date (local, or in `timeZone`), or null when malformed or not a real date (Feb 30). */
export function parseLocal(at: string, timeZone?: string): Date | null {
  const m = LOCAL_RE.exec(at);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (zoneFormat(timeZone)) {
    const day = new Date(Date.UTC(y, mo - 1, d));
    return day.getUTCMonth() === mo - 1 && day.getUTCDate() === d ? fromWall(y, mo, d, h, mi, timeZone) : null;
  }
  const date = new Date(y, mo - 1, d, h, mi);
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d ? date : null;
}

/** A date as `YYYY-MM-DDTHH:MM` in the local zone or `timeZone` (the `once` format and a `datetime-local` value). */
export function toLocalInput(d: Date, timeZone?: string): string {
  const w = wall(d, timeZone);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}`;
}

/**
 * Problem with a schedule's shape, or null when it is valid. `now` given: a `once` must be in the future.
 * Words are for a person ("Pick at least one day").
 */
export function scheduleError(s: unknown, now?: Date, timeZone?: string): string | null {
  if (!s || typeof s !== 'object') return 'Choose a schedule';
  const v = s as Record<string, unknown>;
  switch (v.kind) {
    case 'once': {
      const at = typeof v.at === 'string' ? parseLocal(v.at, timeZone) : null;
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
export function nextRun(s: RoutineSchedule, after: Date, anchor?: Date, timeZone?: string): Date | null {
  switch (s.kind) {
    case 'once': {
      const at = parseLocal(s.at, timeZone);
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
      const w = wall(after, timeZone);
      // Eight days covers a weekly wrap to the same weekday next week.
      for (let off = 0; off <= 8; off++) {
        const c = fromWall(w.y, w.mo, w.d + off, t.h, t.m, timeZone);
        if (days && !days.has(wall(c, timeZone).dow)) continue;
        if (c.getTime() > after.getTime()) return c;
      }
      return null;
    }
  }
}

/** "Every 20 min", "Daily · 18:30", "Weekdays · 09:00", "Once · Sun 7 Dec 10:00". */
export function describe(s: RoutineSchedule, timeZone?: string): string {
  switch (s.kind) {
    case 'once': {
      const at = parseLocal(s.at, timeZone);
      return at ? `Once · ${formatDateTime(at, timeZone)}` : 'Once';
    }
    case 'every':
      return everyWords(s.minutes);
    case 'daily':
      return `Daily · ${s.time}`;
    case 'weekly':
      return `${daysWords(s.days)} · ${s.time}`;
  }
}

/** "Sun 7 Dec 10:00" (local, or in `timeZone`) */
export function formatDateTime(d: Date, timeZone?: string): string {
  const w = wall(d, timeZone);
  return `${DAYS[w.dow]} ${w.d} ${MONTHS[w.mo - 1]} ${pad(w.h)}:${pad(w.mi)}`;
}

/** "Mon 8 Dec, 09:00" (the editor's next-run line; local, or in `timeZone`). */
export function formatNextRun(d: Date, timeZone?: string): string {
  const w = wall(d, timeZone);
  return `${DAYS[w.dow]} ${w.d} ${MONTHS[w.mo - 1]}, ${pad(w.h)}:${pad(w.mi)}`;
}

/** The local IANA zone of this runtime ("Europe/Warsaw"), or null when unknown. */
export function localTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** A zone's place for a person: "Europe/Warsaw" → "Warsaw", "America/Argentina/Buenos_Aires" → "Buenos Aires". */
export function zonePlace(timeZone: string): string {
  return (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ');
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
/** RRULE parts each frequency is read with; any other part changes which runs happen, so the words would lie. */
const RRULE_PARTS: Record<string, string[]> = {
  MINUTELY: [],
  HOURLY: [],
  DAILY: ['BYHOUR', 'BYMINUTE'],
  WEEKLY: ['BYHOUR', 'BYMINUTE', 'BYDAY'],
};
const RRULE_COMMON = ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'WKST'];

/** "20261102", "20261102T113500" (optionally "Z") as fields, or null when malformed or not a real date and time. */
function icalDate(value: string): { y: number; mo: number; d: number; h: number; mi: number; utc: boolean } | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/i.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) return null;
  return { y, mo, d, h, mi, utc: !!m[7] };
}

/**
 * Words for an iCalendar RRULE as Aside stores it (`DTSTART;TZID=…:20261102T113500\nRRULE:FREQ=…`), or
 * null when it uses something this does not fully read (the raw rule is shown then): unknown or list
 * parts, other properties, a start in UTC, date-only or in another zone than this one, malformed values.
 * A UTC UNTIL is shown as its date in this zone. The clock
 * time is DTSTART's wall time (BYHOUR / BYMINUTE win when present).
 */
export function describeRrule(rrule: string): string | null {
  if (typeof rrule !== 'string' || !rrule.trim()) return null;
  let start: { y: number; mo: number; d: number; h: number; mi: number } | null = null;
  let rule: Record<string, string> | null = null;
  for (const raw of rrule.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.lastIndexOf(':');
    const head = line.slice(0, colon).split(';');
    const name = head[0]!.toUpperCase();
    const value = line.slice(colon + 1);
    if (name === 'DTSTART') {
      if (start) return null;
      for (const param of head.slice(1)) {
        const [k, v] = param.split('=');
        // A start in another zone would be shown as if it were this zone's wall time.
        if (k?.toUpperCase() === 'TZID') {
          if (v !== localTimeZone()) return null;
        } else if (k?.toUpperCase() !== 'VALUE' || v?.toUpperCase() !== 'DATE-TIME') return null; // VALUE=DATE: no clock time
      }
      const at = icalDate(value);
      // A UTC start would be shown as if it were local wall time, a date-only one as midnight: let the raw rule speak.
      if (!at || at.utc || !/T/i.test(value)) return null;
      start = at;
    } else if (name === 'RRULE' || (colon === -1 && line.startsWith('FREQ='))) {
      if (rule) return null;
      rule = {};
      for (const part of (colon === -1 ? line : value).split(';')) {
        const [k, v, extra] = part.split('=');
        if (!k || v === undefined || extra !== undefined || rule[k.toUpperCase()] !== undefined) return null;
        rule[k.toUpperCase()] = v.toUpperCase();
      }
    } else return null; // EXDATE, RDATE, …: runs this does not show
  }
  if (!rule) {
    if (!start) return null;
    return `Once · ${formatDateTime(new Date(start.y, start.mo - 1, start.d, start.h, start.mi))}`;
  }
  const parts = rule.FREQ ? RRULE_PARTS[rule.FREQ] : undefined;
  if (!parts || Object.keys(rule).some((k) => !RRULE_COMMON.includes(k) && !parts.includes(k))) return null;
  if (rule.INTERVAL !== undefined && !/^\d+$/.test(rule.INTERVAL)) return null;
  const interval = rule.INTERVAL ? Number(rule.INTERVAL) : 1;
  if (interval < 1) return null;
  // One clock time only: "BYHOUR=9,18" is two runs a day.
  if (rule.BYHOUR !== undefined && !(/^\d{1,2}$/.test(rule.BYHOUR) && Number(rule.BYHOUR) <= 23)) return null;
  if (rule.BYMINUTE !== undefined && !(/^\d{1,2}$/.test(rule.BYMINUTE) && Number(rule.BYMINUTE) <= 59)) return null;
  if (rule.COUNT !== undefined && !/^\d+$/.test(rule.COUNT)) return null;
  const untilAt = rule.UNTIL !== undefined ? icalDate(rule.UNTIL) : null;
  if (rule.UNTIL !== undefined && !untilAt) return null;
  // A UTC cutoff is a date in the schedule's zone (this one: a start in another zone is not read).
  const until = untilAt?.utc ? wall(new Date(Date.UTC(untilAt.y, untilAt.mo - 1, untilAt.d, untilAt.h, untilAt.mi))) : untilAt;
  const hour = rule.BYHOUR !== undefined ? Number(rule.BYHOUR) : start?.h;
  const minute = rule.BYMINUTE !== undefined ? Number(rule.BYMINUTE) : (start?.mi ?? 0);
  const clock = hour !== undefined ? `${pad(hour)}:${pad(minute)}` : null;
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
      // "1MO" (first Monday of the month) is not "every Monday".
      const days = rule.BYDAY ? rule.BYDAY.split(',').map((d) => RRULE_DAYS[d]) : start ? [new Date(start.y, start.mo - 1, start.d).getDay()] : [];
      if (!days.length || days.some((d) => d === undefined)) return null;
      // Every other week on all seven days is not "Daily".
      if (interval > 1 && new Set(days).size === 7) return null;
      const label = daysWords(days as number[]);
      words = `${interval === 1 ? label : `Every ${interval} weeks · ${label}`}${clock ? ` · ${clock}` : ''}`;
      break;
    }
    default:
      return null;
  }
  if (rule.COUNT !== undefined) words += ` · ${rule.COUNT} times`;
  else if (until) words += ` · until ${until.d} ${MONTHS[until.mo - 1]}`;
  return words;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
