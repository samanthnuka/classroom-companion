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

describe('the chapter or topic a teacher names', () => {
  const on = (title: string, topic: string | null) => ({ subject: 'Maths', title, topic });

  it('settles it when both name one and they are not the same: other topic, other work', () => {
    // The titles are alike enough to be left out, but the teachers said they are about different chapters.
    expect(compare(on('Practice sheet 3', 'Fractions'), on('Practice sheet 3', 'Decimals'))).toBe('different');
    expect(compare(on('Fractions worksheet', 'Fractions'), on('Fractions worksheet', 'Geometry'))).toBe('different');
  });

  it('is not case or spacing sensitive, and counts a plural as the same word', () => {
    expect(compare(on('Fractions worksheet', ' Linear  Equations '), on('Fractions worksheet', 'linear equation'))).toBe('same');
  });

  it('makes tasks on the same topic at least alike, when the titles alone would say they are different', () => {
    expect(compare(on('Revision set A', 'Fractions'), on('Class test prep', 'Fractions'))).toBe('similar');
    expect(compare(on('Revision set A', null), on('Class test prep', null))).toBe('different');
  });

  it('still lets the numbers in the titles say they are other pieces of work', () => {
    expect(compare(on('Exercise 4.2', 'Fractions'), on('Exercise 4.3', 'Fractions'))).toBe('different');
    expect(compare(on('Chapter 5 questions', 'Fractions'), on('Chapter 6 questions', 'Fractions'))).toBe('different');
  });

  it('changes nothing when only one of them names a topic', () => {
    expect(compare(on('Fractions worksheet', 'Fractions'), on('Fractions homework', null))).toBe('same');
    expect(compare(on('Chapter 5 questions', 'Fractions'), on('Chapter 6 questions', null))).toBe('different');
  });

  it('never makes another subject the same, whatever the topic', () => {
    expect(compare({ subject: 'Maths', title: 'Revision set A', topic: 'Light' }, { subject: 'Science', title: 'Revision set A', topic: 'Light' })).toBe('different');
  });

  it('is used when looking for what a student has done', () => {
    const done = [on('Revision set A', 'Fractions')];
    expect(findDone(done, on('Class test prep', 'Fractions'))?.piece.title).toBe('Revision set A');
    expect(findDone(done, on('Class test prep', 'Geometry'))).toBeNull();
  });
});

describe('two topics', () => {
  const on = (title: string, topic: string | null) => ({ subject: 'Maths', title, topic });

  it('leaves it to the titles when one topic names more than the other', () => {
    expect(compare(on('Fractions worksheet', 'Fractions'), on('Fractions homework', 'Fractions and decimals'))).toBe('same');
    expect(compare(on('Revision set A', 'Fractions'), on('Class test prep', 'Fractions and decimals'))).toBe('different');
  });

  it('tells chapters apart by their numbers', () => {
    expect(compare(on('Practice sheet 3', 'Chapter 5'), on('Practice sheet 3', 'Chapter 6'))).toBe('different');
    expect(compare(on('Practice sheet 3', 'Chapter 5'), on('Practice sheet 3', 'chapter 5'))).toBe('same');
  });

  it('ignores a topic that is only filler', () => {
    expect(compare(on('Fractions worksheet', 'Practice'), on('Geometry worksheet', 'Homework'))).toBe('different');
    // Only one real topic is named, so it settles nothing: the titles decide, and they are the same piece of work.
    expect(compare(on('Fractions worksheet', 'Practice'), on('Fractions homework', 'Geometry'))).toBe('same');
  });
});
