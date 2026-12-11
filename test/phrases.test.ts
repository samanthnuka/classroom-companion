import { describe, expect, it } from 'vitest';
import { asksForList, asksForTime, asksOnlyWhenDue } from '../src/telegram/phrases';

describe('asking for the list of work', () => {
  it.each([
    'what is my homework?', "What's my homework", 'what is pending?', 'what is pending', 'mam any pending work for me',
    'aaj ka homework kya hai', 'which tasks are pending', 'what homework do i have', 'hi mam what is the homework',
    'any homework today sir', 'homework?', 'what are my tasks',
  ])('%s', (message) => expect(asksForList(message)).toBe(true));

  it.each([
    'what is the homework page number', 'what is question 3 about', 'i have a doubt in homework', 'homework done',
    'my homework is pending, will do tonight', 'what is pending in question 4', 'when is the homework due',
    'is any homework compulsory?', 'i did not get any homework', 'send the homework again',
  ])('not: %s', (message) => expect(asksForList(message)).toBe(false));
});

describe('asking only when it is due', () => {
  it.each([
    'when do we have to submit?', 'when is the poem due?', 'when is it due', 'last date?', 'what is the last date to submit',
    'deadline?', "what's the deadline", 'mam when should i submit this', 'last date kab hai', 'kab submit karna hai',
  ])('%s', (message) => expect(asksOnlyWhenDue(message)).toBe(true));

  it.each([
    'when is the poem due and which lines?', 'which page was it', 'when can i submit it late?', 'when will you check my homework?',
    'can I submit on Tuesday?', 'when is question 3 due', 'i will submit when it is done, it is hard',
  ])('not: %s', (message) => expect(asksOnlyWhenDue(message)).toBe(false));
});

describe('asking for more time', () => {
  it.each([
    'sorry mam I was sick yesterday, can I submit on Tuesday?', 'can you extend the deadline please', 'may i give it tomorrow',
    'mam please give more time', 'can we submit after the exam?',
  ])('%s', (message) => expect(asksForTime(message)).toBe(true));

  it.each([
    'will do it tomorrow', 'I will submit by Friday', 'half done, will finish by night', 'when do we have to submit?',
    'can you solve q3 for me',
  ])('not: %s', (message) => expect(asksForTime(message)).toBe(false));
});
