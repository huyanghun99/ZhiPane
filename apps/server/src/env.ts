import { z } from 'zod';

/** z.coerce.boolean() turns the string 'false' into true — parse explicitly. */
export function parseEnvBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Invalid boolean environment value: ${String(value)}`);
}

const envBoolean = (fallback: boolean) =>
  z.preprocess((v) => parseEnvBoolean(v, fallback), z.boolean());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(39280),
  APP_SECRET: z.string().min(16).default('development-secret-change-me-now'),
  PUBLIC_BASE_URL: z.string().default('http://127.0.0.1:39280'),
  WEB_ORIGINS: z.string().optional().default(''),
  ALLOW_SIGNUP: envBoolean(true),
  DATABASE_URL: z.string().default('postgres://zhipane:zhipane@127.0.0.1:5432/zhipane'),
  EMBEDDING_DIMENSION: z.coerce.number().int().positive().default(1536),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  UPLOAD_DIR: z.string().default('./data/uploads'),
  AI_DRIVER: z.enum(['mock', 'openai', 'openai-compatible', 'ollama', 'gemini']).default('mock'),
  /** Explicit simulation switch. Never inferred from NODE_ENV. */
  AI_MOCK_PROVIDER: envBoolean(false),
  AI_COMPLETION_MODEL: z.string().default('mock-chat'),
  AI_EMBEDDING_MODEL: z.string().default('mock-embedding'),
  EMBEDDING_BASE_URL: z.string().optional().default(''),
  EMBEDDING_API_KEY: z.string().optional().default(''),
  OPENAI_API_URL: z.string().default('https://api.openai.com/v1'),
  OPENAI_API_KEY: z.string().optional().default(''),
  RAG_RATE_LIMIT_PER_USER_PER_MINUTE: z.coerce.number().int().positive().default(20),
  RAG_RATE_LIMIT_PER_SPACE_PER_MINUTE: z.coerce.number().int().positive().default(60),
  // Autosave revision cadence: first body change always archives the previous
  // body, then at most one archive per interval. Explicit saves/restores always
  // archive. 0 disables interval-based autosave archiving (first change still).
  REVISION_INTERVAL_MS: z.coerce.number().int().min(0).default(5 * 60_000),
  // Agent / MCP (cloud deployment): scoped Bearer tokens + external AI jobs.
  AGENT_MCP_ENABLED: envBoolean(true),
  /** External AI jobs are enabled by default; set false to pause claim/submit/requeue. */
  AI_EXTERNAL_JOBS_ENABLED: envBoolean(true),
  AGENT_TOKEN_MAX_TTL_DAYS: z.coerce.number().int().positive().default(90),
  CALDAV_ENABLED: envBoolean(true),
  // Independent AI text-transform limits. Model budgets are token based;
  // HTTP limits below are request-protection only (bytes / characters).
  AI_TRANSFORM_MODEL_CONTEXT_TOKENS: z.coerce.number().int().positive().optional(),
  AI_TRANSFORM_MODEL_OUTPUT_TOKENS: z.coerce.number().int().positive().optional(),
  AI_TRANSFORM_DIRECT_TARGET_TOKENS: z.coerce.number().int().positive().default(6000),
  AI_TRANSFORM_SEGMENT_TARGET_TOKENS: z.coerce.number().int().positive().default(3000),
  AI_TRANSFORM_CONTINUE_CONTEXT_TOKENS: z.coerce.number().int().positive().default(2000),
  AI_TRANSFORM_MAX_SEGMENTS: z.coerce.number().int().positive().default(32),
  AI_TRANSFORM_MAX_CALLS: z.coerce.number().int().positive().default(32),
  AI_TRANSFORM_MAX_TOTAL_INPUT_TOKENS: z.coerce.number().int().positive().default(64000),
  AI_TRANSFORM_CONCURRENCY: z.coerce.number().int().positive().default(2),
  AI_TRANSFORM_CONCURRENCY_PER_USER: z.coerce.number().int().positive().default(2),
  AI_TRANSFORM_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  AI_TRANSFORM_SNAPSHOT_TTL_MS: z.coerce.number().int().positive().default(30 * 60_000),
  AI_TRANSFORM_SNAPSHOT_MAX_ENTRIES: z.coerce.number().int().positive().default(256),
  AI_TRANSFORM_SNAPSHOT_MAX_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),
  AI_TRANSFORM_CACHE_TTL_MS: z.coerce.number().int().positive().default(30 * 60_000),
  AI_TRANSFORM_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(512),
  AI_TRANSFORM_CACHE_MAX_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),
  AI_TRANSFORM_MAX_REQUEST_BYTES: z.coerce.number().int().positive().default(4 * 1024 * 1024),
  // When NODE_ENV=test, tests MUST use a separate database (see db/client.ts).
  TEST_DATABASE_URL: z.string().optional()
});

export const env = envSchema.parse(process.env);

if (env.NODE_ENV === 'production') {
  const missing: string[] = [];
  if (env.APP_SECRET === 'development-secret-change-me-now') missing.push('APP_SECRET');
  if (!env.DATABASE_URL || env.DATABASE_URL.startsWith('postgres://zhipane:zhipane@')) missing.push('DATABASE_URL');
  if (!/^https?:\/\//.test(env.PUBLIC_BASE_URL)) missing.push('PUBLIC_BASE_URL');
  if (!env.WEB_ORIGINS.trim()) missing.push('WEB_ORIGINS');
  if (missing.length) {
    throw new Error(`Production configuration is missing or insecure: ${missing.join(', ')}`);
  }
}
