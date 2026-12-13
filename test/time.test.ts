// Relative deadlines are worked out by code, in the school's timezone.
import { describe, expect, it } from 'vitest';
import { formatDay, formatWhen, inQuietHours, isDayFrom, localDayKey, quietEndsAt, resolveDeadline, type DeadlineSpec } from '../src/lib/time';
import { groundDeadline, withoutDueClause } from '../src/llm/understand';

const at = (iso: string) => new Date(`${iso}+05:30`);
const due = (spec: DeadlineSpec, now: string) => {
  const r = resolveDeadline(spec, at(now), 'Asia/Kolkata');
  return r.ok ? formatWhen(r.dueAt, 'Asia/Kolkata') : r.reason;
};
const MON = '2026-12-14T10:00:00';

describe('resolveDeadline', () => {
  it.each([
    ['tomorrow', { type: 'relative', days: 1 }, MON, 'Tue 15 Dec, 8:00 pm'],
    ['tomorrow evening', { type: 'relative', days: 1, part_of_day: 'evening' }, MON, 'Tue 15 Dec, 6:00 pm'],
    ['day after', { type: 'relative', days: 2 }, MON, 'Wed 16 Dec, 8:00 pm'],
    ['next Friday, said on Monday', { type: 'weekday', weekday: 'fri' }, MON, 'Fri 18 Dec, 8:00 pm'],
    ['Friday, said on a Friday', { type: 'weekday', weekday: 'fri' }, '2026-12-18T10:00:00', 'Fri 25 Dec, 8:00 pm'],
    ['Monday 9am', { type: 'weekday', weekday: 'mon', time: '09:00' }, '2026-12-18T10:00:00', 'Mon 21 Dec, 9:00 am'],
    ['in 3 hours', { type: 'hours', hours: 3 }, MON, 'Mon 14 Dec, 1:00 pm'],
    ['the 5th, said on the 14th', { type: 'date', day: 5 }, MON, 'Tue 5 Jan, 8:00 pm'],
    ['5 January, said in December', { type: 'date', day: 5, month: 1 }, MON, 'Tue 5 Jan, 8:00 pm'],
    // A day the month does not have is never moved to the next month's 1st or 2nd.
    ['the 31st, said in a 30-day month', { type: 'date', day: 31 }, '2026-11-05T10:00:00', 'Thu 31 Dec, 8:00 pm'],
    ['the 30th, said in early February', { type: 'date', day: 30 }, '2027-02-05T10:00:00', 'Tue 30 Mar, 8:00 pm'],
    ['30 February, which is no date', { type: 'date', day: 30, month: 2 }, MON, 'missing'],
    ['29 February, said before a year that is not a leap year', { type: 'date', day: 29, month: 2 }, MON, 'missing'],
    ['29 February, said in December before a leap year', { type: 'date', day: 29, month: 2 }, '2027-12-14T10:00:00', 'Tue 29 Feb, 8:00 pm'],
    ['a day number no month has', { type: 'date', day: 32 }, MON, 'missing'],
    ['day zero', { type: 'date', day: 0 }, MON, 'missing'],
    ['month thirteen', { type: 'date', day: 5, month: 13 }, MON, 'missing'],
    ['tonight, but it is already past', { type: 'relative', days: 0 }, '2026-12-14T20:30:00', 'past'],
    ['no day given', { type: 'none' }, MON, 'missing'],
  ] as [string, DeadlineSpec, string, string][])('%s', (_name, spec, now, expected) => {
    expect(due(spec, now)).toBe(expected);
  });
});

// Misreadings seen from the live model, with the words that were typed.
describe('what the teacher typed beats the model', () => {
  const read = (message: string, spec: DeadlineSpec) => {
    const out = groundDeadline(message, spec as any, at(MON), 'Asia/Kolkata')!;
    const r = resolveDeadline(out as DeadlineSpec, at(MON), 'Asia/Kolkata');
    return { due: r.ok ? formatWhen(r.dueAt, 'Asia/Kolkata') : r.reason, saidNext: !!out.said_next };
  };

  it('keeps the day typed after "by", "due" or "submit on"', () => {
    // Seen on the live bot on a Friday: "by Monday" was drafted for Sunday.
    const friday = (message: string, spec: DeadlineSpec) => {
      const now = at('2026-12-11T19:30:00');
      const out = groundDeadline(message, spec as any, now, 'Asia/Kolkata')!;
      const r = resolveDeadline(out as DeadlineSpec, now, 'Asia/Kolkata');
      return r.ok ? formatWhen(r.dueAt, 'Asia/Kolkata') : r.reason;
    };
    expect(friday('learn the doha on page 22 by Monday', { type: 'relative', days: 2 })).toBe('Mon 14 Dec, 8:00 pm');
    expect(friday('essay due on Tuesday', { type: 'date', day: 14 })).toBe('Tue 15 Dec, 8:00 pm');
    expect(friday('submit your drawing on Monday evening', { type: 'relative', days: 2, part_of_day: 'evening' })).toBe('Mon 14 Dec, 6:00 pm');
    // These stay with the model: two days named, a date given, or "before".
    expect(friday('submit by Monday, we discuss it on Tuesday', { type: 'relative', days: 4 })).toBe('Tue 15 Dec, 8:00 pm');
    expect(friday('finish by Monday 21st', { type: 'date', day: 21 })).toBe('Mon 21 Dec, 8:00 pm');
    expect(friday('read it before Monday', { type: 'relative', days: 2 })).toBe('Sun 13 Dec, 8:00 pm');
  });

  it('does not read "Monday", said on a Monday, as today', () => {
    const change = 'Change of plan, lab report is due Monday not Friday.';
    expect(read(change, { type: 'relative', days: 0 }).due).toBe('Mon 21 Dec, 8:00 pm');
    expect(read('lab report due mon', { type: 'date', day: 14, month: 12 }).due).toBe('Mon 21 Dec, 8:00 pm');
  });

  it('keeps "today" as today, even with the day named', () => {
    expect(read('submit today, Monday test', { type: 'relative', days: 0 }).due).toBe('Mon 14 Dec, 8:00 pm');
    expect(read('finish it before you leave', { type: 'relative', days: 0 }).due).toBe('Mon 14 Dec, 8:00 pm');
  });

  it('keeps a typed clock time', () => {
    expect(read('9A homework: read pages 20 to 25 by Thursday 6pm', { type: 'weekday', weekday: 'thu' }).due).toBe('Thu 17 Dec, 6:00 pm');
    expect(read('bring your notebook tomorrow at 7:30 am', { type: 'relative', days: 1 }).due).toBe('Tue 15 Dec, 7:30 am');
    expect(read('the test was at 9am; revise tonight', { type: 'relative', days: 0 }).due).toBe('Mon 14 Dec, 8:00 pm');
  });

  it('cuts the due clause from the instructions and nothing else', () => {
    expect(withoutDueClause('Do exercise 4.2 q1 to q8, bring it day after. Those who did the extra sheet can skip q8.'))
      .toBe('Do exercise 4.2 q1 to q8. Those who did the extra sheet can skip q8.');
    expect(withoutDueClause('Complete questions 1 to 8 and submit your homework by Friday evening.')).toBe('Complete questions 1 to 8.');
    expect(withoutDueClause('Read chapter 3. Due tomorrow.')).toBe('Read chapter 3.');
    expect(withoutDueClause('Do questions 1 to 8, and bring it the day after tomorrow.')).toBe('Do questions 1 to 8.');
    expect(withoutDueClause('Show all working. Submit by 6pm tomorrow.')).toBe('Show all working.');
    expect(withoutDueClause('Bring your geometry box tomorrow.')).toBe('Bring your geometry box tomorrow.');
    expect(withoutDueClause('Write about what you will do on Sunday.')).toBe('Write about what you will do on Sunday.');
    expect(withoutDueClause('Submit it on Monday.')).toBeNull();
  });

  it('keeps "evening" and "next"', () => {
    expect(read('revise chapter 3 for a test tomorrow evening', { type: 'relative', days: 1 }).due).toBe('Tue 15 Dec, 6:00 pm');
    expect(read('lab report due next Friday', { type: 'weekday', weekday: 'fri' })).toEqual({ due: 'Fri 18 Dec, 8:00 pm', saidNext: true });
  });
});

describe('quiet hours', () => {
  it('wraps midnight and ends at 7am school time', () => {
    for (const [time, quiet] of [['20:59', false], ['21:00', true], ['02:00', true], ['06:59', true], ['07:00', false]] as const) {
      expect(inQuietHours(at(`2026-12-14T${time}:00`), '21:00', '07:00', 'Asia/Kolkata')).toBe(quiet);
    }
    expect(quietEndsAt(at('2026-12-14T22:00:00'), '07:00', 'Asia/Kolkata')).toEqual(at('2026-12-15T07:00:00'));
    expect(quietEndsAt(at('2026-12-15T05:00:00'), '07:00', 'Asia/Kolkata')).toEqual(at('2026-12-15T07:00:00'));
  });
});

describe('calendar days', () => {
  it('writes a day as the date itself, whatever the time zone', () => {
    expect(formatDay('2026-12-18')).toBe('Fri 18 Dec');
    expect(formatDay('2027-01-01')).toBe('Fri 1 Jan');
  });

  it('knows today in the school\'s own calendar, which is not always the same date as UTC', () => {
    expect(localDayKey(at('2026-12-14T00:10:00'), 'Asia/Kolkata')).toBe('2026-12-14'); // 18:40 UTC the day before
    expect(localDayKey(at('2026-12-14T23:50:00'), 'Asia/Kolkata')).toBe('2026-12-14');
    expect(localDayKey(at('2026-12-15T00:10:00'), 'Asia/Kolkata')).toBe('2026-12-15');
  });

  it('accepts a real day that is today or later, and nothing else', () => {
    expect(isDayFrom('2026-12-14', '2026-12-14')).toBe(true);
    expect(isDayFrom('2027-02-28', '2026-12-14')).toBe(true);
    expect(isDayFrom('2026-12-13', '2026-12-14')).toBe(false); // yesterday
    expect(isDayFrom('2026-02-30', '2026-01-01')).toBe(false); // there is no 30 February
    expect(isDayFrom('2027-02-29', '2026-01-01')).toBe(false); // not a leap year
    expect(isDayFrom('2028-02-29', '2026-01-01')).toBe(true);
    expect(isDayFrom('2026-13-01', '2026-01-01')).toBe(false);
    expect(isDayFrom('tomorrow', '2026-01-01')).toBe(false);
    expect(isDayFrom('2026-12-1', '2026-01-01')).toBe(false);
    expect(isDayFrom(20261215, '2026-01-01')).toBe(false);
    expect(isDayFrom(undefined, '2026-01-01')).toBe(false);
  });
});

// Hindi and Telugu, as typed. The first group is what the live model was seen to make of "aaj shaam 6 baje tak"
// (by 6 this evening): "6 hours from now", no deadline, and Monday.
describe('Hindi and Telugu times, typed', () => {
  const read = (message: string, spec: DeadlineSpec | null, now = MON) => {
    const out = groundDeadline(message, spec as any, at(now), 'Asia/Kolkata');
    const r = resolveDeadline(out as DeadlineSpec, at(now), 'Asia/Kolkata');
    return r.ok ? formatWhen(r.dueAt, 'Asia/Kolkata') : r.reason;
  };

  it('reads "by 6 this evening" whatever the model made of it', () => {
    const message = 'aaj shaam 6 baje tak ye worksheet bhej do';
    for (const seen of [
      { type: 'hours', hours: 6 }, // 4:00 pm
      { type: 'none' }, // no deadline
      { type: 'weekday', weekday: 'mon', part_of_day: 'evening', time: '18:00' }, // next Monday
      { type: 'relative', days: 0, part_of_day: 'afternoon' },
      null,
    ] as (DeadlineSpec | null)[]) expect(read(message, seen)).toBe('Mon 14 Dec, 6:00 pm');
  });

  it.each([
    ['kal subah 9 baje tak jama karo', 'Tue 15 Dec, 9:00 am'],
    ['parso dopahar 2 baje tak', 'Wed 16 Dec, 2:00 pm'],
    ['parso dopahar 12 baje tak', 'Wed 16 Dec, 12:00 pm'],
    ['shukravar shaam 5:30 baje tak', 'Fri 18 Dec, 5:30 pm'],
    ['kal raat 9 baje tak', 'Tue 15 Dec, 9:00 pm'],
    ['kal 6 baje shaam tak', 'Tue 15 Dec, 6:00 pm'],
    ['kal shaam ko 6 baje tak', 'Tue 15 Dec, 6:00 pm'],
    ['kal 18 baje tak', 'Tue 15 Dec, 6:00 pm'],
    ['kal sham 6 bje se pehle', 'Tue 15 Dec, 6:00 pm'],
    ['आज शाम ६ बजे तक', 'Mon 14 Dec, 6:00 pm'],
    ['कल सुबह 9 बजे तक', 'Tue 15 Dec, 9:00 am'],
    ['ivvala sayantram 6 gantalaku varaku', 'Mon 14 Dec, 6:00 pm'],
    ['repu udayam 9 gantalaku lopu', 'Tue 15 Dec, 9:00 am'],
    ['sukravaram sayantram 5 gantalaku varaku', 'Fri 18 Dec, 5:00 pm'],
    ['ellundi ratri 8 gantalaku varaku', 'Wed 16 Dec, 8:00 pm'],
    ['ఈ రోజు సాయంత్రం 6 గంటలకు వరకు', 'Mon 14 Dec, 6:00 pm'],
    ['రేపు ఉదయం ౯ గంటలకు వరకు', 'Tue 15 Dec, 9:00 am'],
  ])('reads %s', (message, expected) => {
    // Whatever day type the model gave, or none: the typed day, hour and part of the day win.
    for (const seen of [{ type: 'relative', days: 3 }, { type: 'none' }, { type: 'hours', hours: 6 }] as DeadlineSpec[]) {
      expect(read(message, seen)).toBe(expected);
    }
  });

  it('keeps the day the model read, and adds the typed time or part of the day', () => {
    // A time with its part of the day, but no "by": the same as "tomorrow at 7:30 am" in English.
    expect(read('kal shaam 6 baje test hai, chapter 3 padho', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 6:00 pm');
    expect(read('kal subah tak chapter 3 padho', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 am');
    expect(read('shaam tak ye karo', { type: 'relative', days: 0 })).toBe('Mon 14 Dec, 6:00 pm');
    expect(read('परसों रात तक', { type: 'relative', days: 2 })).toBe('Wed 16 Dec, 8:00 pm');
    // The model's own time stands.
    expect(read('kal shaam 6 baje test hai', { type: 'relative', days: 1, time: '17:00' })).toBe('Tue 15 Dec, 5:00 pm');
  });

  it('leaves to the model what it cannot be sure of', () => {
    // No part of the day: 6 in the morning or in the evening?
    expect(read('kal 6 baje tak', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm');
    // ...but 6 baje is never "6 hours from now", so there is no deadline and the teacher is asked.
    expect(read('kal 6 baje tak', { type: 'hours', hours: 6 })).toBe('missing');
    // There is no 2 in the evening, and two different times are not one deadline.
    expect(read('shaam 2 baje tak', { type: 'relative', days: 0 })).toBe('Mon 14 Dec, 8:00 pm');
    expect(read('raat 12 baje tak', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm');
    expect(read('aaj shaam 5 baje tak ya kal subah 9 baje tak', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm');
    expect(read('kal subah 9 baje tak, shaam 6 baje tak', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm');
    expect(read('kal subah 9 baje shaam tak', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm'); // morning or evening?
    // "In 3 hours" has no clock word, so it stays hours.
    expect(read('3 ghante mein bhej do', { type: 'hours', hours: 3 })).toBe('Mon 14 Dec, 1:00 pm');
    // Not a deadline: no "by" and no part of the day that goes with a day.
    expect(read('shaam ko class mein dekhenge', { type: 'relative', days: 1 })).toBe('Tue 15 Dec, 8:00 pm');
    // A day and a time with no "by" are not made into a deadline when the model found none.
    expect(read('kal shaam 6 baje class hai', { type: 'none' })).toBe('missing');
    // A time that has gone is not moved to tomorrow.
    expect(read('aaj shaam 6 baje tak', { type: 'none' }, '2026-12-14T19:00:00')).toBe('past');
  });

  it('counts a Hindi or Telugu weekday, said on that weekday, as next week, and "aaj" as today', () => {
    expect(read('lab report somvar ko dena hai, shukravar ko nahi', { type: 'relative', days: 0 })).toBe('Mon 21 Dec, 8:00 pm');
    expect(read('sommavaram varaku lab report ivvandi', { type: 'relative', days: 0 })).toBe('Mon 21 Dec, 8:00 pm');
    expect(read('सोमवार तक लैब रिपोर्ट', { type: 'date', day: 14, month: 12 })).toBe('Mon 21 Dec, 8:00 pm');
    expect(read('aaj somvar hai, aaj hi jama karo', { type: 'relative', days: 0 })).toBe('Mon 14 Dec, 8:00 pm');
    // A day that is not today is left alone.
    expect(read('shukravar tak lab report', { type: 'relative', days: 0 })).toBe('Mon 14 Dec, 8:00 pm');
  });
});
