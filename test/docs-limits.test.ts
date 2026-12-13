import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The assignment asks for an implementation note of up to 500 words. It once grew to nearly twice that, a feature at a time,
// so the limit is checked here. Detail that does not fit belongs in the README.
const words = (file: string) => readFileSync(join(import.meta.dirname, '..', file), 'utf8').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

describe('the documents that are submitted', () => {
  it('keeps the implementation note to 500 words', () => {
    expect(words('docs/IMPLEMENTATION_NOTE.md')).toBeLessThanOrEqual(500);
  });

  it('still covers what the assignment asks the note to cover', () => {
    const note = readFileSync(join(import.meta.dirname, '../docs/IMPLEMENTATION_NOTE.md'), 'utf8');
    for (const heading of ['Assumptions', 'Domain and access model', 'State model', 'Reminder policy', 'Failures handled', 'Next']) {
      expect(note, heading).toContain(`## ${heading}`);
    }
  });

  // The PRD is called one page. About 450 words with two small tables fills a page printed at 10 pt, so 480 is the ceiling:
  // a feature that does not fit goes into the README, or replaces a line here.
  it('keeps the PRD to about one page', () => {
    expect(words('docs/PRD.md')).toBeLessThanOrEqual(480);
  });

  it('still covers what the assignment asks the PRD to cover', () => {
    const prd = readFileSync(join(import.meta.dirname, '../docs/PRD.md'), 'utf8');
    for (const heading of ['Target user', 'Problem', 'Success metrics', 'MVP cut', 'Plan']) {
      expect(prd, heading).toContain(`## ${heading}`);
    }
    for (const part of ['Non-goals', 'Week 1', 'Week 4', 'Week 12', 'Cut, and why']) {
      expect(prd, part).toContain(part);
    }
  });

  // The walkthrough is a map from each flow to the code that does it, about one page printed at 10 pt (about 500 words).
  // A map that points at a file that was renamed or removed is worse than none, so every path in it must exist.
  it('keeps the walkthrough to about one page, pointing only at files that exist', () => {
    expect(words('docs/WALKTHROUGH.md')).toBeLessThanOrEqual(520);
    const text = readFileSync(join(import.meta.dirname, '../docs/WALKTHROUGH.md'), 'utf8');
    const paths = [...text.matchAll(/`((?:src|public|test|evals|docs)\/[\w./-]+)`/g)].map((m) => m[1]!);
    expect(paths.length).toBeGreaterThan(10);
    for (const path of paths) expect(existsSync(join(import.meta.dirname, '..', path)), path).toBe(true);
    // Short names after a comma ("`covers.ts`") sit in the same folder as the file before them, here src/domain.
    for (const name of ['admin.ts', 'covers.ts', 'transfer.ts']) expect(existsSync(join(import.meta.dirname, '../src/domain', name)), name).toBe(true);
  });
});
