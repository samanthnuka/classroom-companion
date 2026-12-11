import { describe, expect, it } from 'vitest';
import { asksForList } from '../src/telegram/phrases';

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
