// Is this task the same piece of work as one a student has already done? Rules only, never the model.
//
// When a student moves section, the new section's earlier tasks are put on their list so they can catch
// up, EXCEPT work that is the same as, or too like to tell apart from, something they have already handed
// in. Getting that wrong one way (giving it twice) wastes a child's evening; the other way (leaving out a
// task that was different) the teacher can fix by setting it again. So when it is unclear, it is left out,
// and the teacher is told what was left out and why.

export interface Piece { subject: string | null; title: string; topic?: string | null }

/** Words that say what kind of task it is, not which one. */
const FILLER = new Set([
  'a', 'an', 'the', 'of', 'on', 'for', 'to', 'and', 'in', 'at', 'by', 'with', 'from', 'your', 'my', 'our', 'about',
  'homework', 'hw', 'assignment', 'task', 'worksheet', 'sheet', 'practice', 'revision', 'revise', 'questions', 'question',
  'qs', 'q', 'work', 'classwork', 'cw', 'activity', 'complete', 'do', 'solve', 'attempt', 'submit', 'notebook', 'nb',
]);

const clean = (s: string) => s.toLowerCase().replace(/[’']/g, '').match(/[\p{L}\p{N}]+(?:\.[\p{N}]+)?/gu) ?? [];

/** "Fractions worksheets" → {fractions}; the numbers (chapter 4, exercise 4.2) are kept apart: they tell one from the next. */
export function tokens(title: string): { words: Set<string>; numbers: Set<string> } {
  const words = new Set<string>();
  const numbers = new Set<string>();
  for (const t of clean(title)) {
    if (/\d/.test(t)) { numbers.add(t); continue; }
    // A plural is the same word: "worksheets", "fractions".
    const word = t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t;
    if (!FILLER.has(t) && !FILLER.has(word)) words.add(word);
  }
  return { words, numbers };
}

const inside = (a: Set<string>, b: Set<string>) => [...a].every((x) => b.has(x));
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && inside(a, b);

export type Match = 'same' | 'similar' | 'different';

/**
 * 'same': the same words and the same numbers. 'similar': one is inside the other, or they share at least
 * half their words, and the numbers do not say they are different pieces (chapter 3, chapter 4); also the same
 * words where one names more numbers than the other. 'different' otherwise, and always for two subjects that
 * differ. Unclear counts as similar.
 */
export function compare(a: Piece, b: Piece): Match {
  if (a.subject && b.subject && a.subject.trim().toLowerCase() !== b.subject.trim().toLowerCase()) return 'different';
  // When both teachers say which chapter or topic it is, that settles what the titles cannot: another topic is other work,
  // and the same topic is at least like it (the numbers in the titles can still say they are different pieces).
  const topics = compareTopics(a.topic, b.topic);
  if (topics === 'different') return 'different';
  const byTitle = compareTitles(a.title, b.title);
  return byTitle === 'different' && topics === 'same' && !numbersDiffer(a.title, b.title) ? 'similar' : byTitle;
}

/**
 * Two topics, read like titles (case, spacing and plurals do not matter). 'none' when one is missing or has nothing but filler.
 * 'unclear' when one names more than the other ("Fractions" and "Fractions and decimals"): then the titles decide.
 */
function compareTopics(a?: string | null, b?: string | null): 'none' | 'same' | 'unclear' | 'different' {
  const x = tokens(a ?? '');
  const y = tokens(b ?? '');
  if (!(x.words.size + x.numbers.size) || !(y.words.size + y.numbers.size)) return 'none';
  if (sameSet(x.words, y.words) && sameSet(x.numbers, y.numbers)) return 'same';
  const oneInsideTheOther = (p: Set<string>, q: Set<string>) => inside(p, q) || inside(q, p);
  return oneInsideTheOther(x.words, y.words) && oneInsideTheOther(x.numbers, y.numbers) ? 'unclear' : 'different';
}

/** Both name numbers and neither's are inside the other's: chapter 5, not chapter 6; questions 1 to 8, not 9 to 15. */
function numbersDiffer(a: string, b: string): boolean {
  const x = tokens(a).numbers;
  const y = tokens(b).numbers;
  return x.size > 0 && y.size > 0 && !inside(x, y) && !inside(y, x);
}

function compareTitles(a: string, b: string): Match {
  const x = tokens(a);
  const y = tokens(b);
  // Nothing but numbers or filler left on either side: only an identical title counts.
  if (!x.words.size || !y.words.size) {
    return clean(a).join(' ') === clean(b).join(' ') && clean(a).length ? 'same' : 'different';
  }
  // Where one only adds to the other ("exercise 4.2" and "exercise 4.2, questions 1 to 8") it is unclear, so not different.
  if (numbersDiffer(a, b)) return 'different';
  if (sameSet(x.words, y.words)) return sameSet(x.numbers, y.numbers) ? 'same' : 'similar';
  const shared = [...x.words].filter((w) => y.words.has(w)).length;
  if (!shared) return 'different';
  const union = x.words.size + y.words.size - shared;
  return shared === Math.min(x.words.size, y.words.size) || shared / union >= 0.5 ? 'similar' : 'different';
}

/** The first piece of what they have done that this one is the same as, or too like. */
export const findDone = (done: Piece[], task: Piece): { piece: Piece; match: Match } | null => {
  for (const d of done) {
    const match = compare(d, task);
    if (match !== 'different') return { piece: d, match };
  }
  return null;
};
