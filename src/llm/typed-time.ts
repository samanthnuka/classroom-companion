// What a teacher typed about WHEN, in Hindi or Telugu, read by code. The live model has been seen to read
// "aaj shaam 6 baje tak" (by 6 this evening) as "6 hours from now", as no deadline at all, and as next Monday,
// so these words are read here and what was typed wins. Roman letters or the language's own script, digits
// of either. Narrow on purpose: what is not recognised is left to the model, and the teacher still sees the
// date in the draft before anything is sent. Hours spelled out ("paanch baje") are not read.

import type { PartOfDay, Weekday } from '../lib/time';

export type TypedDay = { type: 'relative'; days: number } | { type: 'weekday'; weekday: Weekday };

// Not in the middle of a word, in any script (\b only knows English letters).
const B = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const E = String.raw`(?![\p{L}\p{M}\p{N}])`;

const DAYS: [TypedDay, string][] = [
  [{ type: 'relative', days: 0 }, 'aaj|आज|ivvala|ivala|ee roju|ఈరోజు|ఈ రోజు|ఇవాళ|ఇవ్వాళ'],
  [{ type: 'relative', days: 1 }, 'kal|कल|repu|రేపు'],
  [{ type: 'relative', days: 2 }, 'parso|parson|parsoon|परसों|परसो|ellundi|ఎల్లుండి'],
  [{ type: 'weekday', weekday: 'mon' }, 'somvar|somwar|सोमवार|sommavaram|somavaram|సోమవారం'],
  [{ type: 'weekday', weekday: 'tue' }, 'mangalvar|mangalwar|मंगलवार|mangalavaram|మంగళవారం'],
  [{ type: 'weekday', weekday: 'wed' }, 'budhvar|budhwar|बुधवार|budhavaram|బుధవారం'],
  [{ type: 'weekday', weekday: 'thu' }, 'guruvar|guruwar|brihaspativar|गुरुवार|बृहस्पतिवार|guruvaram|గురువారం'],
  [{ type: 'weekday', weekday: 'fri' }, 'shukravar|shukrawar|शुक्रवार|sukravaram|shukravaram|శుక్రవారం'],
  [{ type: 'weekday', weekday: 'sat' }, 'shanivar|shaniwar|शनिवार|sanivaram|shanivaram|శనివారం'],
  [{ type: 'weekday', weekday: 'sun' }, 'ravivar|raviwar|itwar|रविवार|इतवार|aadivaram|adivaram|ఆదివారం'],
];

const PARTS: [PartOfDay, string][] = [
  ['morning', 'subah|subha|savere|सुबह|सवेरे|udayam|poddunna|ఉదయం|పొద్దున్న'],
  ['afternoon', 'dopahar|dophar|dupahar|दोपहर|madhyahnam|మధ్యాహ్నం'],
  ['evening', 'shaam|sham|शाम|sayantram|saayantram|సాయంత్రం'],
  ['night', 'raat|raatri|रात|ratri|రాత్రి'],
];

// The word that makes a number a time of day, not a count of hours. Telugu "gantalu" (hours) is left out on
// purpose: "6 gantala lopu" means within six hours.
const MARKER = 'baje|bje|bajey|बजे|gantalaku|gantalaki|గంటలకు|గంటకు';
// "until", "by".
const BY = 'tak|तक|se pehle|se pahle|से पहले|varaku|lopu|వరకు|లోపు';

const anyOf = (list: [unknown, string][]) => list.map(([, words]) => words).join('|');
const DAY_ANY = anyOf(DAYS);
const PART_ANY = anyOf(PARTS);
// "6 baje", "6:30 baje", "9 gantalaku": hour, minute, then the marker.
const CLOCK = String.raw`${B}(\d{1,2})(?:[:.](\d{2}))?\s*(?:${MARKER})${E}`;

// "aaj shaam 6 baje tak", "kal subah 9 baje tak", "shukravar 5 baje shaam tak": a day, a time, and "by".
const DUE_TIME = new RegExp(String.raw`${B}(${DAY_ANY})${E}\s+(?:(${PART_ANY})${E}\s*(?:ko\s+)?)?${CLOCK}\s*(?:(${PART_ANY})${E}\s*)?(?:${BY})${E}`, 'gu');
// "shaam 6 baje", "shaam ko 6 baje", "6 baje shaam": a time with its part of the day, without a day or "by".
const CLOCKS = [
  new RegExp(String.raw`${B}(${PART_ANY})${E}\s*(?:ko\s+)?${CLOCK}`, 'gu'),
  new RegExp(String.raw`${CLOCK}\s*(?:ko\s+)?(${PART_ANY})${E}`, 'gu'),
];
// "aaj shaam", "kal subah", "shaam tak": a part of the day alone, next to a day or a "by".
const PARTS_ALONE = [
  new RegExp(String.raw`${B}(?:${DAY_ANY})${E}\s+(?:ko\s+)?(${PART_ANY})${E}`, 'gu'),
  new RegExp(String.raw`${B}(${PART_ANY})${E}\s*(?:${BY})${E}`, 'gu'),
];

const exact = <T>(list: [T, string][]) => list.map(([value, words]) => [value, new RegExp(String.raw`^(?:${words})$`, 'u')] as const);
const DAY_WORDS = exact(DAYS);
const PART_WORDS = exact(PARTS);
const dayOf = (word: string) => DAY_WORDS.find(([, re]) => re.test(word))?.[0];
const partOf = (word: string | undefined) => (word ? PART_WORDS.find(([, re]) => re.test(word))?.[0] : undefined);

const NATIVE_DIGITS = /[०-९౦-౯]/g;
const normal = (message: string) => message.toLowerCase().replace(NATIVE_DIGITS, (d) => String(d.charCodeAt(0) - (d.charCodeAt(0) >= 0x0c66 ? 0x0c66 : 0x0966)));

/** The clock face says 6; the part of the day says which 6. Null where an hour and a part do not go together. */
function clock24(part: PartOfDay | undefined, hour: number, minute: number): string | null {
  if (minute > 59) return null;
  let h: number | null = null;
  if (hour >= 13 && hour <= 23) h = hour; // already on a 24-hour clock
  else if (hour >= 1 && hour <= 12 && part) {
    if (part === 'morning') h = hour <= 11 ? hour : null;
    else if (part === 'afternoon') h = hour === 12 ? 12 : hour <= 6 ? hour + 12 : null;
    else if (part === 'evening') h = hour >= 4 && hour <= 11 ? hour + 12 : null;
    else if (part === 'night') h = hour >= 7 && hour <= 11 ? hour + 12 : null;
  }
  return h === null ? null : `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Exactly one distinct answer, or none: two different times in one message are left to the model. */
const onlyOne = <T>(found: T[]): T | null => {
  const distinct = new Map(found.map((f) => [JSON.stringify(f), f] as [string, T]));
  return distinct.size === 1 ? [...distinct.values()][0] : null;
};

/** "aaj shaam 6 baje tak": the day and the time of day it is due. Null unless all of it was typed and reads one way. */
export function typedDueTime(message: string): { day: TypedDay; time: string } | null {
  const text = normal(message);
  // Another time typed somewhere else ("shaam 6 baje class hai, kal subah 9 baje tak ...") is not one deadline.
  if ([...text.matchAll(new RegExp(CLOCK, 'gu'))].length !== 1) return null;
  const found: { day: TypedDay; time: string }[] = [];
  for (const m of text.matchAll(DUE_TIME)) {
    const day = dayOf(m[1]!);
    const before = partOf(m[2]);
    const after = partOf(m[5]);
    if (before && after && before !== after) return null;
    const time = day && clock24(before ?? after, Number(m[3]), Number(m[4] ?? 0));
    if (!day || !time) return null; // typed, but not something to be sure of: the model's reading stands
    found.push({ day, time });
  }
  return onlyOne(found);
}

/** "shaam 6 baje": the time alone, as HH:MM, with no day and no "by". */
export function typedClock(message: string): string | null {
  const text = normal(message);
  const found: string[] = [];
  const [partFirst, partLast] = CLOCKS;
  for (const m of text.matchAll(partFirst!)) { const t = clock24(partOf(m[1]), Number(m[2]), Number(m[3] ?? 0)); if (t) found.push(t); }
  for (const m of text.matchAll(partLast!)) { const t = clock24(partOf(m[3]), Number(m[1]), Number(m[2] ?? 0)); if (t) found.push(t); }
  return onlyOne(found);
}

/** "kal subah", "shaam tak": a part of the day with no hour. A message with a time in it is read as one, above. */
export function typedPart(message: string): PartOfDay | null {
  const text = normal(message);
  if (new RegExp(CLOCK, 'u').test(text)) return null;
  const found: PartOfDay[] = [];
  for (const re of PARTS_ALONE) for (const m of text.matchAll(re)) { const part = partOf(m[1]); if (part) found.push(part); }
  return onlyOne(found);
}

/** A number followed by "baje" or "gantalaku" is a time of day, never "that many hours from now". */
export const hasTypedClock = (message: string) => new RegExp(CLOCK, 'u').test(normal(message));

/** The weekdays typed in Hindi or Telugu ("somvar", "sukravaram"). */
export function typedWeekdays(message: string): Weekday[] {
  const text = normal(message);
  return DAYS.flatMap(([day, words]) => (day.type === 'weekday' && new RegExp(String.raw`${B}(?:${words})${E}`, 'u').test(text) ? [day.weekday] : []));
}

/** "aaj", "ivvala": today, typed. */
export const typedToday = (message: string) => new RegExp(String.raw`${B}(?:${DAYS[0]![1]})${E}`, 'u').test(normal(message));
