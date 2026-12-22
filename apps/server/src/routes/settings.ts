import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { db } from '../db/client';
import { aiConfigs } from '@zhipane/db';
import { saveAiConfigSchema } from '@zhipane/shared';
import { createAiProviderForContext } from '../services/ai.service';
import { encryptSecret, decryptSecret, maskSecret } from '../utils/crypto';
import { env } from '../env';

export const settingsRoutes = new Hono<AppEnv>();
settingsRoutes.use('*', authMiddleware);

const TEST_TIMEOUT_MS = 15_000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('测试超时（15 秒）')), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Connectivity check for the caller's *saved* AI config. Network failures and
 * timeouts are reported in the payload — this endpoint never leaks a 500.
 */
settingsRoutes.post('/ai-config/test', async (c) => {
  const user = c.get('user');
  const chat: { ok: boolean; latencyMs: number; error?: string } = { ok: false, latencyMs: 0 };
  const embedding: { ok: boolean; dimension?: number; latencyMs: number; error?: string } = { ok: false, latencyMs: 0 };
  let ai: Awaited<ReturnType<typeof createAiProviderForContext>> | undefined;
  try {
    ai = await withTimeout(createAiProviderForContext({ userId: user.id }), TEST_TIMEOUT_MS);
    let started = Date.now();
    try {
      const text = await withTimeout(ai.generateText([{ role: 'user', content: 'Reply OK' }]), TEST_TIMEOUT_MS);
      chat.ok = !!text;
    } catch (e) {
      chat.error = e instanceof Error ? e.message : String(e);
    } finally {
      chat.latencyMs = Date.now() - started;
    }
    started = Date.now();
    try {
      const vector = await withTimeout(ai.embed('ping'), TEST_TIMEOUT_MS);
      embedding.ok = Array.isArray(vector) && vector.length > 0;
      if (embedding.ok) embedding.dimension = vector.length;
    } catch (e) {
      embedding.error = e instanceof Error ? e.message : String(e);
    } finally {
      embedding.latencyMs = Date.now() - started;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    chat.error = message;
    embedding.error = message;
  }
  // A simulated provider never proves real connectivity. Report it distinctly
  // and keep the overall check red until a real service answers.
  const simulated = env.AI_MOCK_PROVIDER || ai?.embeddingModel === 'mock-embedding';
  const message = '模拟服务响应，未验证真实连通性';
  return c.json({
    ok: !simulated && chat.ok && embedding.ok,
    simulated,
    chat: simulated ? { ...chat, ok: false, error: chat.error ?? message } : chat,
    embedding: simulated ? { ...embedding, ok: false, error: embedding.error ?? message } : embedding
  });
});

// Phase G (S1): user-level AI provider override. The client sends the API key
// in plaintext (over HTTPS in prod); the server encrypts it before persisting
// and NEVER returns plaintext or ciphertext — only a masked preview.

// GET: return the caller's personal AI override (API key masked).
settingsRoutes.get('/ai-config', async (c) => {
  const user = c.get('user');
  const [cfg] = await db
    .select()
    .from(aiConfigs)
    .where(and(eq(aiConfigs.scope, 'user'), eq(aiConfigs.userId, user.id)))
    .limit(1);
  if (!cfg) return c.json({ config: null });
  // Decrypt best-effort: legacy plaintext or tampered rows degrade to '' (treated as unset),
  // so a corrupt row never leaks raw bytes and the user is prompted to reconfigure.
  let apiKeyMasked = '';
  if (cfg.encryptedApiKey) {
    try {
      apiKeyMasked = maskSecret(decryptSecret(cfg.encryptedApiKey));
    } catch {
      apiKeyMasked = '';
    }
  }
  let embeddingApiKeyMasked = '';
  if (cfg.embeddingEncryptedApiKey) {
    try {
      embeddingApiKeyMasked = maskSecret(decryptSecret(cfg.embeddingEncryptedApiKey));
    } catch {
      embeddingApiKeyMasked = '';
    }
  }
  return c.json({
    config: {
      driver: cfg.driver,
      // Chat / completion endpoint
      baseUrl: cfg.baseUrl ?? '',
      apiKeyMasked,
      hasApiKey: !!cfg.encryptedApiKey,
      completionModel: cfg.completionModel,
      // Embedding endpoint (independent host + credentials)
      embeddingBaseUrl: cfg.embeddingBaseUrl ?? '',
      embeddingApiKeyMasked,
      embeddingHasApiKey: !!cfg.embeddingEncryptedApiKey,
      embeddingModel: cfg.embeddingModel,
      embeddingDimension: cfg.embeddingDimension,
      personalOverrideEnabled: cfg.personalOverrideEnabled
    }
  });
});

// PUT: upsert the caller's personal AI override. The API key is encrypted
// before persisting. Sending apiKey === '' clears it; omitting apiKey keeps
// the stored value (so other fields can be edited without re-entering the key).
settingsRoutes.put('/ai-config', async (c) => {
  const user = c.get('user');
  let body;
  try {
    body = saveAiConfigSchema.parse(await c.req.json());
  } catch (e) {
    return c.json({ error: 'Invalid input', details: (e as Error).message }, 400);
  }

  // user-scope rows have workspaceId = NULL. Postgres unique indexes do not
  // dedup NULL tuples, so onConflictDoUpdate cannot target (scope, workspaceId,
  // userId). Use select-then-update-or-insert (low-frequency personal setting).
  const [existing] = await db
    .select()
    .from(aiConfigs)
    .where(and(eq(aiConfigs.scope, 'user'), eq(aiConfigs.userId, user.id)))
    .limit(1);

  // Resolve the persisted ciphertext:
  //  - non-empty apiKey -> (re)encrypt
  //  - apiKey === ''    -> clear (null)
  //  - apiKey undefined -> keep existing ciphertext
  let encryptedApiKey: string | null;
  if (body.apiKey && body.apiKey.length > 0) encryptedApiKey = encryptSecret(body.apiKey);
  else if (body.apiKey === '') encryptedApiKey = null;
  else encryptedApiKey = existing?.encryptedApiKey ?? null;

  // Same three-state handling for the embedding key, kept completely separate
  // from the chat key above.
  let embeddingEncryptedApiKey: string | null;
  if (body.embeddingApiKey && body.embeddingApiKey.length > 0) {
    embeddingEncryptedApiKey = encryptSecret(body.embeddingApiKey);
  } else if (body.embeddingApiKey === '') {
    embeddingEncryptedApiKey = null;
  } else {
    embeddingEncryptedApiKey = existing?.embeddingEncryptedApiKey ?? null;
  }

  const values = {
    scope: 'user' as const,
    userId: user.id,
    workspaceId: null,
    driver: body.driver,
    baseUrl: body.baseUrl !== undefined ? (body.baseUrl || null) : (existing?.baseUrl ?? null),
    completionModel: body.completionModel,
    embeddingBaseUrl: body.embeddingBaseUrl !== undefined
      ? (body.embeddingBaseUrl || null) : (existing?.embeddingBaseUrl ?? null),
    embeddingModel: body.embeddingModel,
    embeddingDimension: body.embeddingDimension,
    encryptedApiKey,
    embeddingEncryptedApiKey,
    personalOverrideEnabled: body.personalOverrideEnabled
  };

  if (existing) {
    await db.update(aiConfigs).set({ ...values, updatedAt: new Date() }).where(eq(aiConfigs.id, existing.id));
  } else {
    await db.insert(aiConfigs).values(values);
  }
  return c.json({ ok: true });
});

// Instance-level app settings (e.g. the hour of the nightly auto-organize run).
settingsRoutes.get('/app', async (c) => {
  const res = await db.execute<{ value: { hour?: unknown } | null }>(
    sql`SELECT value FROM app_settings WHERE key = 'auto_organize' LIMIT 1`
  );
  const raw = res.rows[0]?.value;
  const hour = raw && typeof raw === 'object' && 'hour' in raw ? Number((raw as { hour: unknown }).hour) : 3;
  return c.json({ hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 3 });
});

settingsRoutes.put('/app', async (c) => {
  let body: { hour?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }
  const hour = Number(body?.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return c.json({ error: 'hour must be an integer between 0 and 23' }, 400);
  }
  await db.execute(sql`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES ('auto_organize', ${JSON.stringify({ hour })}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify({ hour })}::jsonb, updated_at = now()
  `);
  return c.json({ ok: true, hour });
});
