// A small, provider-agnostic model client. Everything that leaves here has been
// parsed and schema-validated; callers only ever see typed data or { ok: false }
// and must have a deterministic fallback for the latter.
//
// With no key at all the app uses Cloudflare's own models through the AI binding.
// Setting LLM_API_KEY switches to an OpenAI-compatible API (Groq by default).

import type { z } from 'zod';
import type { Env } from '../env';
import { record } from '../lib/log';

export type LlmResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: 'not_configured' | 'unavailable' | 'invalid_output' };

const TIMEOUT_MS = 12_000;
const STT_TIMEOUT_MS = 20_000;

function config(env: Env) {
  const provider = (env.LLM_PROVIDER || (!env.LLM_API_KEY && env.AI ? 'workers-ai' : 'openai')).toLowerCase();
  const anthropic = provider === 'anthropic';
  const builtIn = provider === 'workers-ai';
  return {
    provider,
    anthropic,
    builtIn,
    ready: builtIn ? !!env.AI : !!env.LLM_API_KEY,
    base: (env.LLM_BASE_URL || (anthropic ? 'https://api.anthropic.com/v1' : 'https://api.groq.com/openai/v1')).replace(/\/$/, ''),
    model: env.LLM_MODEL || (anthropic ? 'claude-haiku-5-5' : builtIn ? '@cf/openai/gpt-oss-120b' : 'openai/gpt-oss-120b'),
    sttModel: env.STT_MODEL || (builtIn ? '@cf/openai/whisper-large-v3-turbo' : 'whisper-large-v3-turbo'),
  };
}

class HttpError extends Error {
  /** Groq's JSON mode answers 400 when the model's own output was not valid JSON. */
  readonly badOutput: boolean;
  constructor(public status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
    this.badOutput = status === 400 && body.includes('json_validate_failed');
  }
}

/** The AI binding itself failed (capacity, daily allowance, bad input), whatever the model might say. */
class BindingError extends Error {}

async function runBuiltIn(env: Env, model: string, input: Record<string, unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); });
  try {
    return await Promise.race([env.AI!.run(model, input), timeout]);
  } catch (err) {
    throw new BindingError((err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

/** Workers AI models answer in one of three shapes, and the docs do not settle which one this model uses. */
export function replyText(reply: unknown): string {
  const r = (reply ?? {}) as {
    response?: unknown;
    choices?: { message?: { content?: string | null } }[];
    output?: { type?: string; content?: { text?: string }[] }[];
  };
  if (typeof r.response === 'string') return r.response;
  if (r.response && typeof r.response === 'object') return JSON.stringify(r.response);
  if (Array.isArray(r.choices)) return r.choices[0]?.message?.content ?? '';
  if (Array.isArray(r.output)) {
    // Reasoning items are skipped: only the message is the answer.
    return r.output.filter((o) => o.type === 'message').flatMap((o) => o.content ?? []).map((c) => c.text ?? '').join('');
  }
  throw new BindingError(`unrecognised reply, fields: ${Object.keys(r).join(', ') || 'none'}`);
}

const isCloudflare = (base: string) => base.startsWith('https://api.cloudflare.com/');

/**
 * The body of an OpenAI-style /chat/completions call. Cloudflare's own endpoint is sent what the
 * built-in binding is sent, which is what the app runs on: left alone, a reply stops at 256 tokens,
 * and a reasoning model spends part of those thinking, so the JSON comes back cut off.
 */
export function chatRequest(base: string, model: string, system: string, user: string): Record<string, unknown> {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  const reasons = model.includes('gpt-oss');
  if (isCloudflare(base)) {
    return { model, messages, max_tokens: 1500, temperature: 0.1, ...(reasons ? { reasoning_effort: 'low' } : {}) };
  }
  return {
    model,
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages,
    ...(reasons ? { reasoning_effort: 'low', include_reasoning: false } : {}),
  };
}

async function complete(env: Env, system: string, user: string): Promise<string> {
  const { anthropic, builtIn, base, model } = config(env);
  const key = env.LLM_API_KEY!;

  if (builtIn) {
    const reply = await runBuiltIn(env, model, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      // The default is 256, and a reasoning model spends part of it before answering.
      max_tokens: 1500,
      temperature: 0.1,
      ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
    }, TIMEOUT_MS);
    return replyText(reply);
  }

  if (anthropic) {
    const res = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 1500, system, messages: [{ role: 'user', content: user }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new HttpError(res.status, await res.text());
    const data = (await res.json()) as { content?: { type: string; text?: string }[] };
    return data.content?.find((c) => c.type === 'text')?.text ?? '';
  }

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(chatRequest(base, model, system, user)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new HttpError(res.status, await res.text());
  const data = await res.json();
  // Cloudflare's endpoint answers in the shapes its built-in binding does.
  if (isCloudflare(base)) return replyText(data);
  return (data as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? '';
}

/** Tolerates code fences or stray prose around the object. */
export function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in reply');
  return JSON.parse(text.slice(start, end + 1));
}

export async function askJson<S extends z.ZodType>(
  env: Env,
  opts: { purpose: string; system: string; user: string; schema: S; actorUserId?: number; schoolId?: number },
): Promise<LlmResult<z.output<S>>> {
  if (!config(env).ready) return { ok: false, reason: 'not_configured' };

  let problem = ''; // told to the model when it is asked again
  let outage = ''; // only logged
  let reason: 'unavailable' | 'invalid_output' = 'unavailable';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const prompt = problem
        ? `${opts.user}\n\nYour previous reply was rejected (${problem}). Reply with one valid JSON object only.`
        : opts.user;
      const text = await complete(env, opts.system, prompt);
      const parsed = opts.schema.safeParse(extractJson(text));
      if (parsed.success) return { ok: true, data: parsed.data };
      reason = 'invalid_output';
      problem = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    } catch (err) {
      if (err instanceof HttpError && err.badOutput) {
        reason = 'invalid_output';
        problem = 'the reply was not valid JSON';
      } else if (err instanceof HttpError || err instanceof BindingError || (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError' || err instanceof TypeError) {
        reason = 'unavailable';
        outage = (err as Error).message;
        // A bad key or bad request will not get better on a retry.
        if (err instanceof HttpError && err.status < 500 && err.status !== 429) {
          problem = (err as Error).message;
          break;
        }
        problem = '';
      } else {
        reason = 'invalid_output';
        // A JSON parser quotes the text it choked on, which can echo a student's message into the log.
        problem = err instanceof SyntaxError ? 'the reply was not valid JSON' : (err as Error).message;
      }
    }
  }

  await record(env.DB, {
    type: 'model_failure',
    actorUserId: opts.actorUserId,
    schoolId: opts.schoolId,
    detail: `${opts.purpose}: ${reason}${problem || outage ? ` (${(problem || outage).slice(0, 160)})` : ''}`,
  });
  return { ok: false, reason };
}

/** One real round trip, so a broken model setting shows up at setup and not in front of a class. */
export async function probe(env: Env, system: string, user: string, schema: z.ZodType) {
  const { ready, provider, model } = config(env);
  const using = `${provider}, ${model}`;
  if (!ready) return { ok: false, using, error: 'no AI binding and no LLM_API_KEY' };
  try {
    schema.parse(extractJson(await complete(env, system, user)));
    return { ok: true, using };
  } catch (err) {
    return { ok: false, using, error: (err as Error).message.slice(0, 200) };
  }
}

function toBase64(audio: ArrayBuffer) {
  const bytes = new Uint8Array(audio);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Voice notes → text: Whisper through the AI binding, or an OpenAI-compatible transcription endpoint. */
export async function transcribe(env: Env, audio: ArrayBuffer, filename: string, mime: string): Promise<string | null> {
  const { anthropic, builtIn, ready, base, sttModel } = config(env);
  if (!ready || anthropic || sttModel === 'off') return null;
  try {
    if (builtIn) {
      const reply = (await runBuiltIn(env, sttModel, { audio: toBase64(audio) }, STT_TIMEOUT_MS)) as { text?: string };
      return reply.text?.trim() || null;
    }
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mime }), filename);
    form.append('model', sttModel);
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.LLM_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(STT_TIMEOUT_MS),
    });
    if (!res.ok) throw new HttpError(res.status, await res.text());
    const data = (await res.json()) as { text?: string };
    return data.text?.trim() || null;
  } catch (err) {
    await record(env.DB, { type: 'model_failure', detail: `transcribe: ${(err as Error).message.slice(0, 160)}` });
    return null;
  }
}
