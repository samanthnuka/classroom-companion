export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;

  // secrets
  TELEGRAM_BOT_TOKEN: string;
  SETUP_SECRET: string;
  LLM_API_KEY?: string;

  // optional settings (see .env.example)
  LLM_PROVIDER?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  STT_MODEL?: string;
  DEMO_MODE?: string;
  /** Only needed behind a local tunnel, where the Worker cannot see its own https address. */
  PUBLIC_URL?: string;
  TELEGRAM_API_BASE?: string;
}

/** Demo tools are on unless explicitly switched off. */
export const demoMode = (env: Env) => (env.DEMO_MODE ?? 'true').toLowerCase() !== 'false';
