// Messages whose meaning is plain enough to read without the model, which has been seen to get
// each of them wrong. Every pattern has to match the whole message, so anything more specific
// still goes to the model.

// "mam", "hi sir", "ok teacher": how a message often starts.
const OPENER = String.raw`^\s*(?:(?:hi+|hey|hello|ok(?:ay)?|mam|ma['’]?am|sir|miss|teacher|please|pls)\b[\s,.!]*)*`;
const CLOSER = String.raw`(?:\s+(?:today|tonight|for\s+(?:me|today)|do\s+(?:i|we)\s+have|(?:is|are)\s+there|mam|ma['’]?am|sir|miss|please|pls))*\s*[?.!]*\s*$`;
const WORK = String.raw`(?:home\s?work|hw|assignments?|tasks?|work)`;

const LIST = new RegExp(`${OPENER}(?:${[
  // "what is my homework", "which tasks are pending", "what homework do I have"
  String.raw`(?:what|which)(?:['’]?s|\s+is|\s+are)?(?:\s+all)?(?:\s+(?:my|the|our|today['’]?s))?(?:\s+pending)?\s+${WORK}(?:\s+(?:is|are))?(?:\s+(?:pending|left|due))?`,
  // "what is pending"
  String.raw`(?:what|anything)(?:['’]?s|\s+is)?\s+(?:pending|left)`,
  // "any homework", "pending work?"
  String.raw`(?:any\s+)?(?:pending\s+)?${WORK}(?:\s+pending)?`,
  // "aaj ka homework kya hai"
  String.raw`(?:aaj|today)\s+(?:ka|ki|ke)\s+${WORK}\s+kya\s+h(?:ai)?`,
].join('|')})${CLOSER}`, 'i');

/** "What is my homework?", "what is pending?": wants the list, however many tasks are on it. */
export const asksForList = (text: string): boolean => LIST.test(text);

const WHEN_DUE = new RegExp(`${OPENER}(?:${[
  String.raw`when\b[^?.!]*?\b(?:due|submit(?:ted)?|submission|hand(?:ed)?[\s-]?in|(?:give|send)\s+(?:it|this))\b[^?.!]*`,
  String.raw`(?:what(?:['’]?s|\s+is)\s+)?(?:the\s+)?(?:last\s+date|due\s+date|deadline|submission\s+date)(?:\s+(?:to|for|of)\b[^?.!]*)?`,
  String.raw`(?:last\s+date|submission)\s+kab\s+h(?:ai)?`,
  String.raw`kab\s+(?:tak\s+)?(?:submit|jama)\b[^?.!]*`,
].join('|')})\s*[?.!]*\s*$`, 'i');

// Anything else being asked in the same breath means the teacher may still be needed.
const ALSO_ASKS = /\b(which|how|why|where|pages?|lines?|questions?|q\s?\d+|late|later|after|extra|more|check|marks?)\b/i;

/** "When do we submit?": the due date answers it, so the teacher is not asked. */
export const asksOnlyWhenDue = (text: string): boolean => WHEN_DUE.test(text) && !ALSO_ASKS.test(text);

const MORE_TIME = /\b(?:extension|extend|more\s+time|(?:submit|give|send|hand(?:\s+it)?\s+in)\b[^.?!]*\b(?:later|late|tomorrow|next\s+week|after|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i;
const REQUEST = /\?\s*$|^\s*(?:(?:sorry|please|pls|mam|ma['’]?am|sir|miss)\b[\s,.]*)*(?:can|may|could|shall)\b|\b(?:please|pls)\b/i;

/** "Can I submit on Tuesday?": a request for the teacher. Saying "I will submit tomorrow" is not. */
export const asksForTime = (text: string): boolean => MORE_TIME.test(text) && REQUEST.test(text);
