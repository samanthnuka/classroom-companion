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
