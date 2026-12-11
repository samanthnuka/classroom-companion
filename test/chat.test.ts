// Chat behaviour that takes more than one message.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel } from './helpers/fake-model';
import { MONDAY_10AM, PEOPLE, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const text = (sent: { text: string }[]) => sent.map((s) => s.text).join('\n');

describe('classes named together', () => {
  const twoSections = async () => {
    const w = await new World().setup();
    w.add('farah8a', { ...PEOPLE.farah, class: '8A' }); // the same person and phone, second class
    await w.join('farah');
    await w.join('farah8a');
    let className: string | null = null;
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: className, subject: null, title: 'Poem', instructions: 'Learn the poem', deadline: { type: 'relative', days: 2 }, student_names: [], assignment_number: null }
      : fakeModel(system, user));
    const say = (message: string, modelHeard: string | null = null) => { className = modelHeard; return w.say('farah', message); };
    return { w, say };
  };

  it('drafts one task for each class the teacher addresses', async () => {
    const { w, say } = await twoSections();
    const cards = await say('8A and B: learn the poem', '8A and B');
    expect(text(cards)).toMatch(/Draft for 8A[\s\S]*Draft for 8B/);
    expect(await w.rows('SELECT id FROM assignments')).toHaveLength(2);
  });

  it('does not read a textbook exercise as two classes', async () => {
    const { w, say } = await twoSections();
    const reply = await say('Do exercise 8A and 8B from the book');
    expect(reply[0].text).toBe('Which class is this for?');
    expect(reply[0].buttons.map((b) => b.text)).toEqual(['8A', '8B', 'Both']);
    expect(await w.rows('SELECT id FROM assignments')).toHaveLength(0);
  });

  it('asks, rather than refuses, when the classes come at the end', async () => {
    const { w, say } = await twoSections();
    const reply = await say('learn the poem - 8A and 8B', '8A and 8B');
    expect(reply[0].text).toBe('Which class is this for?');
    expect(text(await w.press('farah', 'Both'))).toMatch(/Draft for 8A[\s\S]*Draft for 8B/);
  });
});
