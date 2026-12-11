/** A short stand-in for some text, for keys that must differ when the words differ. */
export const fingerprint = (text: string) =>
  [...text.trim().toLowerCase()].reduce((h, c) => Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0, 2166136261).toString(36);

/** "A, B, C and 26 more": a full class never fits in one message. */
export const listNames = (names: string[], max = 3) =>
  names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', ');

// Words that say nothing about which task is meant.
const SMALL = new Set('a an and are at be by date do due for homework i in is it last my of on submit task the this to we what when work'.split(' '));

/** The telling words of a task name or a message, for "which task is this about?". */
export const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x && !SMALL.has(x));
