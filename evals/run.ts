// Measures how well the configured model reads the golden set in cases.json, using the
// same prompts and schemas as production. Usage:
//   LLM_API_KEY=... npm run eval                 (or put the key in .dev.vars)
//   npm run eval -- --only brief --min 0.9
//   npm run eval -- --only hi-aaj-shaam,no-homework --repeat 10 --min 0   (a message that sometimes misses, measured)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../src/schema';
import type { Env } from '../src/env';
import { CASES, chosen, reading, runCase } from '../src/llm/golden';
import { createD1 } from '../test/helpers/d1';

for (const line of existsSync('.dev.vars') ? readFileSync('.dev.vars', 'utf8').split('\n') : []) {
  const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
if (!process.env.LLM_API_KEY) {
  console.error('Set LLM_API_KEY (environment or .dev.vars). The tests use a fake model; this script calls the real one.');
  process.exit(2);
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const minimum = Number(arg('min') ?? 0.85);
const only = (arg('only') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const repeat = Math.min(50, Math.max(1, Math.floor(Number(arg('repeat') ?? 1)) || 1));
// Groq's free tier allows a limited number of tokens per minute, so calls are spaced out.
const delay = Number(process.env.EVAL_DELAY_MS ?? (process.env.LLM_BASE_URL || process.env.LLM_PROVIDER ? 0 : 7000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, DB: createD1() } as unknown as Env;
await applySchema(env.DB);

const results: Awaited<ReturnType<typeof runCase>>[] = [];
for (const c of CASES) {
  if (!chosen(c, only)) continue;
  for (let i = 0; i < repeat; i++) {
    let r = await runCase(env, c, { actorUserId: 0 });
    if (r.unavailable) {
      await sleep(delay ? 30_000 : 2000);
      r = await runCase(env, c, { actorUserId: 0 });
    }
    results.push(r);
    // A miss says what the model said, so it can be told apart from a case that expects too much.
    const said = r.wrong.length && r.got ? `  | read as ${reading(r.got)}` : '';
    console.log(`${r.wrong.length ? '✘' : '✔'} ${r.group.padEnd(7)} ${r.id}${r.wrong.length ? `  — ${r.wrong.join('; ')}` : ''}${said}`);
    await sleep(delay);
  }
}

const passed = (list: typeof results) => list.filter((r) => !r.wrong.length).length;
const rate = (list: typeof results) => (list.length ? passed(list) / list.length : 0);
const summary = (label: string, list: typeof results) => console.log(`${label.padEnd(8)} ${passed(list)}/${list.length}  (${Math.round(100 * rate(list))}%)`);
console.log('');
if (repeat > 1) {
  for (const id of [...new Set(results.map((r) => r.id))]) {
    const mine = results.filter((r) => r.id === id);
    console.log(`tally   ${id.padEnd(28)} ${passed(mine)}/${mine.length}`);
  }
  console.log('');
}
summary('teacher', results.filter((r) => r.group === 'teacher'));
summary('student', results.filter((r) => r.group === 'student'));
summary('total', results);

const failures = (await env.DB.prepare(`SELECT detail FROM events WHERE type = 'model_failure' LIMIT 3`).all<{ detail: string }>()).results;
for (const f of failures) console.log(`model failure: ${f.detail}`);

writeFileSync(join(import.meta.dirname, 'last-run.json'), JSON.stringify({ model: env.LLM_MODEL ?? 'default', at: new Date().toISOString(), passRate: rate(results), results }, null, 2));
console.log('Full outputs written to evals/last-run.json');
process.exit(rate(results) >= minimum ? 0 : 1);
