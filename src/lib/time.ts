// All times are stored as UTC ISO strings. The school's timezone is only used to
// understand what a person meant ("tomorrow evening") and to display times.

export const DEFAULT_TZ = 'Asia/Kolkata';

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function localParts(date: Date, tz = DEFAULT_TZ): LocalParts {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    formatters.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(date)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const hour = p.hour === 24 ? 0 : p.hour;
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { year: p.year, month: p.month, day: p.day, hour, minute: p.minute, weekday };
}

function offsetMs(date: Date, tz: string) {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(date.getTime() / 60000) * 60000;
}

/** Wall-clock time in `tz` → instant. Day overflow (e.g. 32 Jan) is normalised. */
export function fromLocal(year: number, month: number, day: number, hour: number, minute: number, tz = DEFAULT_TZ): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let t = wall - offsetMs(new Date(wall), tz);
  t = wall - offsetMs(new Date(t), tz);
  return new Date(t);
}

/** "Fri 18 Dec, 6:00 pm" */
export function formatWhen(iso: string | Date, tz = DEFAULT_TZ): string {
  const p = localParts(new Date(iso), tz);
  const day = WEEKDAYS[p.weekday];
  const h = p.hour % 12 || 12;
  const mm = String(p.minute).padStart(2, '0');
  return `${day[0].toUpperCase()}${day.slice(1)} ${p.day} ${MONTHS[p.month - 1]}, ${h}:${mm} ${p.hour < 12 ? 'am' : 'pm'}`;
}

/** "Fri 18 Dec" for a calendar day written YYYY-MM-DD. It is the date itself, so no time zone is involved. */
export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
  return `${weekday[0].toUpperCase()}${weekday.slice(1)} ${d} ${MONTHS[m - 1]}`;
}

/** A calendar day, YYYY-MM-DD, that is real (no 30 February) and not before `today` (also YYYY-MM-DD). */
export const isDayFrom = (day: unknown, today: string): day is string => {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < today) return false;
  const [y, m, d] = day.split('-').map(Number);
  const made = new Date(Date.UTC(y, m - 1, d, 12));
  return made.getUTCFullYear() === y && made.getUTCMonth() === m - 1 && made.getUTCDate() === d;
};

export function localDayKey(date: Date | string, tz = DEFAULT_TZ): string {
  const p = localParts(new Date(date), tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Value for <input type="datetime-local"> */
export function toLocalInput(iso: string, tz = DEFAULT_TZ): string {
  const p = localParts(new Date(iso), tz);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}`;
}

export function fromLocalInput(value: string, tz = DEFAULT_TZ): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return fromLocal(y, mo, d, h, mi, tz);
}

const minutesOf = (hm: string) => {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + (m || 0);
};

/** Quiet window may wrap midnight (21:00 → 07:00). start === end means "no quiet hours". */
export function inQuietHours(date: Date, start: string, end: string, tz = DEFAULT_TZ): boolean {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === e) return false;
  const p = localParts(date, tz);
  const now = p.hour * 60 + p.minute;
  return s < e ? now >= s && now < e : now >= s || now < e;
}

/** The next moment the quiet window ends, at or after `date`. */
export function quietEndsAt(date: Date, end: string, tz = DEFAULT_TZ): Date {
  const p = localParts(date, tz);
  const [h, m] = end.split(':').map(Number);
  let t = fromLocal(p.year, p.month, p.day, h, m || 0, tz);
  if (t.getTime() <= date.getTime()) t = fromLocal(p.year, p.month, p.day + 1, h, m || 0, tz);
  return t;
}

// ---------------------------------------------------------------------------
// Deadlines. The language model only describes what the teacher SAID
// ("weekday: fri"); this code does the calendar arithmetic.
// ---------------------------------------------------------------------------

export const PARTS_OF_DAY = {
  morning: '08:00',
  noon: '12:00',
  afternoon: '16:00',
  evening: '18:00',
  night: '20:00', // deliberately before quiet hours
  end_of_day: '20:00',
} as const;
export type PartOfDay = keyof typeof PARTS_OF_DAY;

/** Used when the teacher gives a day but no time. */
export const DEFAULT_DUE_TIME = '20:00';
export const MAX_DAYS_AHEAD = 120;

export interface DeadlineSpec {
  type: 'relative' | 'weekday' | 'date' | 'hours' | 'none';
  days?: number | null; // relative: 0 today, 1 tomorrow, 2 day after
  weekday?: Weekday | null;
  day?: number | null;
  month?: number | null;
  hours?: number | null;
  part_of_day?: PartOfDay | null;
  time?: string | null; // "HH:MM"
  said_next?: boolean | null;
}

export type Resolved =
  | { ok: true; dueAt: Date }
  | { ok: false; reason: 'missing' | 'past' | 'too_far' };

export function resolveDeadline(spec: DeadlineSpec | null | undefined, now: Date, tz = DEFAULT_TZ): Resolved {
  if (!spec || spec.type === 'none') return { ok: false, reason: 'missing' };
  const today = localParts(now, tz);

  const explicit = spec.time && /^([01]?\d|2[0-3]):[0-5]\d$/.test(spec.time) ? spec.time : null;
  const clock = explicit ?? (spec.part_of_day ? PARTS_OF_DAY[spec.part_of_day] : DEFAULT_DUE_TIME);
  const [h, m] = clock.split(':').map(Number);
  const at = (month: number, day: number, year = today.year) => fromLocal(year, month, day, h, m, tz);

  let due: Date;
  switch (spec.type) {
    case 'relative': {
      if (spec.days == null) return { ok: false, reason: 'missing' };
      due = at(today.month, today.day + spec.days);
      break;
    }
    case 'weekday': {
      if (!spec.weekday) return { ok: false, reason: 'missing' };
      // The first such day AFTER today. "Friday" said on a Friday means next week.
      const ahead = (WEEKDAYS.indexOf(spec.weekday) - today.weekday + 7) % 7 || 7;
      due = at(today.month, today.day + ahead);
      break;
    }
    case 'date': {
      const day = spec.day;
      if (day == null || !Number.isInteger(day) || day < 1 || day > 31) return { ok: false, reason: 'missing' };
      if (spec.month != null && (!Number.isInteger(spec.month) || spec.month < 1 || spec.month > 12)) return { ok: false, reason: 'missing' };
      // The day has to exist in the month it lands in. Without this "the 31st" said in November became 1 December,
      // and "30 February" became 2 March. A month that has no such day is skipped; a date that never exists is asked again.
      const real = (month: number, year = today.year) => {
        const d = at(month, day, year);
        return localParts(d, tz).day === day ? d : null;
      };
      const after = (d: Date | null) => (d && d.getTime() > now.getTime() ? d : null);
      let found: Date | null = null;
      if (spec.month != null) {
        // "5 Jan" said in December means next year.
        found = after(real(spec.month)) ?? after(real(spec.month, today.year + 1));
      } else {
        // "the 5th" said on the 20th means next month.
        for (let month = today.month; month <= today.month + 12 && !found; month++) found = after(real(month));
      }
      if (!found) return { ok: false, reason: 'missing' };
      due = found;
      break;
    }
    case 'hours': {
      if (spec.hours == null) return { ok: false, reason: 'missing' };
      due = new Date(now.getTime() + spec.hours * 3600_000);
      break;
    }
    default:
      return { ok: false, reason: 'missing' };
  }

  if (due.getTime() <= now.getTime()) return { ok: false, reason: 'past' };
  if (due.getTime() - now.getTime() > MAX_DAYS_AHEAD * 86400_000) return { ok: false, reason: 'too_far' };
  return { ok: true, dueAt: due };
}

export const addDays = (iso: string, days: number) => new Date(new Date(iso).getTime() + days * 86400_000).toISOString();
