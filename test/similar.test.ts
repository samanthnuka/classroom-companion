// Is this task the same piece of work as one already done? Rules only (src/domain/similar.ts).
//
// The two ways to be wrong are not equal. Giving a child work they have already done wastes their
// evening; leaving out a task that was different costs the teacher a minute to set it again. So when it
// is unclear the answer is "similar", and these tests pin both sides: the plainly different stay
// different, the plainly alike are caught, and the unclear are left out.
import { describe, expect, it } from 'vitest';
import { compare, findDone, tokens } from '../src/domain/similar';

const maths = (title: string) => ({ subject: 'Maths', title });

describe('the same piece of work', () => {
  it.each([
    ['Fractions worksheet', 'Fractions worksheet'],
    ['Fractions worksheet', 'fractions   WORKSHEET!'],
    ['Fractions worksheet', 'Fractions homework'],
    ['Fractions', 'Fractions practice sheet'],
    ['Exercise 4.2', 'Exercise 4.2 questions'],
    ['Photosynthesis diagram', 'Diagram of photosynthesis'],
    ['Poem: The Road Not Taken', 'The Road Not Taken (poem)'],
  ])('%s = %s', (a, b) => {
    expect(['same', 'similar']).toContain(compare(maths(a), maths(b)));
  });

  it('counts a plural as the same word', () => {
    expect(compare(maths('Fraction worksheet'), maths('Fractions worksheet'))).toBe('same');
  });
});

describe('too like to tell apart', () => {
  it.each([
    ['Fractions', 'Fractions worksheet 2'], // one names a number and the other does not: unclear
    ['Photosynthesis diagram', 'Photosynthesis diagram and notes'], // one inside the other
    ['Algebra basics test', 'Algebra basics quiz'], // half the words are the same
    ['Exercise 4.2 questions 1 to 8', 'Exercise 4.2 homework'], // the same exercise, one names the questions
    ['Exercise 4.2 q1 to q8', 'Exercise 4.2'],
    ['Maths exercise 4.2 q1 to q8', 'Exercise 4.2 homework'],
  ])('%s ~ %s is left out', (a, b) => {
    expect(['same', 'similar']).toContain(compare(maths(a), maths(b)));
  });
});

describe('different work', () => {
  it.each([
    ['Chapter 5 questions', 'Chapter 6 questions'],
    ['Exercise 4.2', 'Exercise 4.3'],
    ['Exercise 4.2 q1 to q8', 'Exercise 4.2 q9 to q15'], // the same exercise, other questions
    ['Fractions worksheet', 'Geometry worksheet'],
    ['Algebra chapter 4', 'Geometry chapter 3'],
    ['Read chapter 5', 'Write a summary of chapter 5'], // related, but a different task
    ['Essay on my school', 'Poem recitation'],
    ['Worksheet 1', 'Worksheet 2'],
  ])('%s ≠ %s', (a, b) => {
    expect(compare(maths(a), maths(b))).toBe('different');
  });

  it('is different whatever the title when the subjects are', () => {
    expect(compare({ subject: 'Maths', title: 'Fractions worksheet' }, { subject: 'Science', title: 'Fractions worksheet' })).toBe('different');
    expect(compare({ subject: 'maths', title: 'Fractions worksheet' }, { subject: ' Maths ', title: 'Fractions worksheet' })).toBe('same');
  });

  it('does not match a task with no subject to another subject\'s on a different title', () => {
    expect(compare({ subject: null, title: 'Fractions worksheet' }, { subject: 'Maths', title: 'Poem recitation' })).toBe('different');
    // ...but an unknown subject cannot rule a like title out.
    expect(compare({ subject: null, title: 'Fractions worksheet' }, { subject: 'Maths', title: 'Fractions homework' })).toBe('same');
  });

  it('has nothing to compare when only numbers or filler are left, so only an identical title counts', () => {
    expect(compare(maths('Homework 3'), maths('Homework 4'))).toBe('different');
    expect(compare(maths('Homework 3'), maths('homework 3'))).toBe('same');
    expect(compare(maths('???'), maths('!!!'))).toBe('different');
  });
});

describe('what they have done', () => {
  it('finds the first piece of it that a task matches', () => {
    const done = [maths('Decimals chapter 3'), maths('Fractions worksheet')];
    expect(findDone(done, maths('Fractions homework'))?.piece.title).toBe('Fractions worksheet');
    expect(findDone(done, maths('Decimals chapter 4'))).toBeNull();
    expect(findDone([], maths('Anything'))).toBeNull();
  });

  it('keeps numbers apart from words', () => {
    const t = tokens('Exercise 4.2 on the fractions worksheets');
    expect([...t.numbers]).toEqual(['4.2']);
    expect([...t.words].sort()).toEqual(['exercise', 'fraction']);
  });
});
