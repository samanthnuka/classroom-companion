// The coordinator's "Check language understanding" button: the golden set in
// evals/cases.json, scored against whatever model is configured, a few per request.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/llm/golden';
import { World } from './helpers/harness';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const school = async (overrides = {}) => {
  const w = await new World(overrides).setup();
  await w.join('meera');
  await w.join('anita');
  const [{ id }] = await w.rows<{ id: number }>(`SELECT id FROM schools WHERE name LIKE 'Greenfield%'`);
  const check = (who: 'meera' | 'anita', from: number) => w.api(who, `/coordinator/schools/${id}/language-check`, { from });
  return { w, check };
};

describe('language check', () => {
  it('scores five cases per request and covers the whole golden set', async () => {
    const { w, check } = await school();
    const seen: string[] = [];
    for (let from = 0; from < CASES.length; from += 5) {
      const { status, body } = await check('meera', from);
      expect(status).toBe(200);
      expect(body.total).toBe(CASES.length);
      seen.push(...body.results.map((r: any) => r.id));
    }
    expect(seen).toEqual(CASES.map((c) => c.id));
    expect(w.modelCalls.length).toBeGreaterThanOrEqual(CASES.length);
    expect(Math.max(...w.invocations.map((i) => i.queries))).toBeLessThanOrEqual(50);
  });

  it('passes a right answer and names what is wrong with a bad one', async () => {
    const { w, check } = await school();
    const first = CASES[0]; // "Do exercise 4.2 q1 to q8, bring it day after..."
    w.model = (_system, user) => user.includes(first.message)
      ? { intent: 'create_assignment', confidence: 0.95, title: 'Exercise 4.2', instructions: 'Do questions 1 to 8. Skip q8 if you did the extra sheet.', deadline: { type: 'relative', days: 2 } }
      : { intent: 'other', confidence: 0.2 };
    const { body } = await check('meera', 0);
    expect(body.results[0]).toEqual({ id: first.id, group: 'teacher', wrong: [], unavailable: false });
    expect(body.results[1].wrong[0]).toContain('intent other, wanted change_assignment');
  });

  it('reports a model outage instead of failing the request', async () => {
    const { w, check } = await school();
    w.model = () => ({ httpStatus: 503 });
    const { status, body } = await check('meera', 0);
    expect(status).toBe(200);
    expect(body.results.map((r: any) => r.wrong)).toEqual(Array(5).fill(['model call failed: unavailable']));
    // The page tells "the AI did not answer" from "the AI answered wrongly" by this flag.
    expect(body.results.every((r: any) => r.unavailable === true)).toBe(true);
  });

  it('does not call a wrong answer an outage', async () => {
    const { w, check } = await school();
    w.model = () => ({ intent: 'other', confidence: 0.2 });
    const { body } = await check('meera', 0);
    expect(body.results.some((r: any) => r.wrong.length)).toBe(true);
    expect(body.results.every((r: any) => r.unavailable === false)).toBe(true);
  });

  it('is for coordinators in demo mode only', async () => {
    const { w, check } = await school();
    expect((await check('anita', 0)).status).toBe(404);
    w.env.DEMO_MODE = 'false';
    expect((await check('meera', 0)).status).toBe(404);
    expect(w.modelCalls).toHaveLength(0);
  });
});
