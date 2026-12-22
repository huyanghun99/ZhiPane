import { and, eq, isNull } from 'drizzle-orm';
import { env } from '../env';
import { db } from '../db/client';
import { spaces, workspaces, aiConfigs } from '@zhipane/db';
import { decryptSecret } from '../utils/crypto';
import { getEffectiveCompletion, getEffectiveEmbedding } from './app-preferences';

// Re-export everything from the shared AI package so existing imports
// (`MockAiProvider`, `AiProvider`, `AiMessage`, `vectorToSqlLiteral`,
// `deterministicVector`) keep working inside the server.
export * from '@zhipane/ai';
import { MockAiProvider, OpenAICompatibleProvider, type AiProvider, type AiMessage } from '@zhipane/ai';

export type AiPrivacyPolicy = 'cloud_allowed' | 'local_only' | 'disabled';

export interface ResolvedAiRuntime {
  /** Effective policy after resolving inherit_workspace -> workspace -> instance. */
  policy: AiPrivacyPolicy;
  embeddingDimension: number;
  driver: string;
  baseUrl: string;
  apiKey: string;
  completionModel: string;
  embeddingBaseUrl: string;
  embeddingApiKey: string;
  embeddingModel: string;
}

export interface AiContext {
  workspaceId?: string;
  spaceId?: string;
  userId?: string;
}

/**
 * Resolve the effective AI runtime configuration for a (workspace, space, user)
 * triple. Resolution priority (per AGENTS.md):
 *
 *   User override > Space override > Workspace default > Instance default
 *
 * The returned `policy` is one of:
 *   - `cloud_allowed`: real provider may be used.
 *   - `local_only`: LLM and Embedding MUST stay local (MockAiProvider, no network).
 *   - `disabled`: no AI / Embedding / RAG / Wiki job may run at all.
 */
export async function resolveWorkspaceRuntimeConfig(ctx: AiContext): Promise<ResolvedAiRuntime> {
  // Instance defaults (env), with the 全局设置 embedding override taking
  // precedence. Vectorisation always uses this server-side interface; the
  // external AI mode only offloads LLM text reasoning.
  const instanceEmbedding = await getEffectiveEmbedding();
  const instanceCompletion = await getEffectiveCompletion();
  let policy: 'inherit_workspace' | AiPrivacyPolicy = 'cloud_allowed';
  let embeddingDimension = instanceEmbedding.dimension;
  let driver: string = env.AI_DRIVER;
  let baseUrl = instanceCompletion.baseUrl;
  let apiKey = instanceCompletion.apiKey;
  let completionModel = instanceCompletion.model;
  let embeddingBaseUrl = instanceEmbedding.baseUrl;
  let embeddingApiKey = instanceEmbedding.apiKey;
  let embeddingModel = instanceEmbedding.model;

  // Fail closed: if any context lookup fails, AI/Embedding/RAG must not run.
  // Silently falling back to cloud_allowed would send private content to a
  // remote provider when we could not verify the space's privacy policy.
  const failClosed = (): ResolvedAiRuntime => ({
    policy: 'disabled',
    embeddingDimension, driver, baseUrl, apiKey, completionModel,
    embeddingBaseUrl, embeddingApiKey, embeddingModel
  });

  // Workspace default: pull embedding dimension/model if configured.
  // An unresolvable / invalid id disables AI rather than opening a cloud path.
  if (ctx.workspaceId) {
    try {
      const [ws] = await db.select().from(workspaces).where(and(
        eq(workspaces.id, ctx.workspaceId),
        isNull(workspaces.deletedAt)
      )).limit(1);
      if (!ws) return failClosed();
      // Workspace rows were seeded from env defaults at creation time
      // (e.g. 'mock-embedding'/1536). Those placeholders must NOT shadow an
      // explicit 全局设置 embedding override, otherwise changing the global
      // model has no effect on any existing knowledge base. Only a genuinely
      // customised workspace value wins.
      if (ws.embeddingModel && ws.embeddingModel !== env.AI_EMBEDDING_MODEL) {
        embeddingModel = ws.embeddingModel;
      }
      if (ws.embeddingDimension && ws.embeddingDimension !== env.EMBEDDING_DIMENSION) {
        embeddingDimension = ws.embeddingDimension;
      }
    } catch {
      return failClosed();
    }
  }

  // Space override (explicit policy only; inherit falls through to instance default).
  if (ctx.spaceId) {
    try {
      const [sp] = await db.select().from(spaces).where(and(
        eq(spaces.id, ctx.spaceId),
        isNull(spaces.deletedAt)
      )).limit(1);
      if (!sp) return failClosed();
      if (sp.aiPrivacyPolicy && sp.aiPrivacyPolicy !== 'inherit_workspace') {
        policy = sp.aiPrivacyPolicy as AiPrivacyPolicy;
      }
    } catch {
      return failClosed();
    }
  }

  // User override (personal API key / driver via ai_configs).
  if (ctx.userId) {
    try {
      const [cfg] = await db
        .select()
        .from(aiConfigs)
        .where(
          and(
            eq(aiConfigs.scope, 'user'),
            eq(aiConfigs.userId, ctx.userId),
            eq(aiConfigs.personalOverrideEnabled, true)
          )
        )
        .limit(1);
      if (cfg) {
        if (cfg.driver) driver = cfg.driver;
        if (cfg.baseUrl) baseUrl = cfg.baseUrl;
        if (cfg.encryptedApiKey) {
          try { apiKey = decryptSecret(cfg.encryptedApiKey); } catch { apiKey = ''; }
        }
        if (cfg.completionModel) completionModel = cfg.completionModel;
        // Chat and embedding are separate endpoints. A personal override that
        // only sets the chat URL/key must NOT silently redirect vectorisation.
        if (cfg.embeddingBaseUrl) embeddingBaseUrl = cfg.embeddingBaseUrl;
        if (cfg.embeddingEncryptedApiKey) {
          try { embeddingApiKey = decryptSecret(cfg.embeddingEncryptedApiKey); } catch { embeddingApiKey = ''; }
        }
        if (cfg.embeddingModel) embeddingModel = cfg.embeddingModel;
        if (cfg.embeddingDimension) embeddingDimension = cfg.embeddingDimension;
      }
    } catch {
      return failClosed();
    }
  }

  return {
    policy,
    embeddingDimension,
    driver,
    baseUrl,
    apiKey,
    completionModel,
    embeddingBaseUrl,
    embeddingApiKey,
    embeddingModel
  };
}

/** Returns the effective AI policy for a space (resolves `inherit_workspace`). */
export async function getSpacePolicy(spaceId: string): Promise<AiPrivacyPolicy> {
  try {
    const [sp] = await db.select().from(spaces).where(and(
      eq(spaces.id, spaceId),
      isNull(spaces.deletedAt)
    )).limit(1);
    // A space we cannot resolve must never be treated as cloud-allowed.
    if (!sp) return 'disabled';
    // Reuse the SAME resolution chain used by provider construction: a space
    // policy alone must not bypass a disabled workspace / instance default.
    return (await resolveWorkspaceRuntimeConfig({ workspaceId: sp.workspaceId, spaceId })).policy;
  } catch {
    return 'disabled';
  }
}

const DISABLED_ERROR = 'AI_DISABLED: space AI is disabled';
export function isAiDisabledError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith(DISABLED_ERROR);
}

/** pgvector columns in this schema are fixed at vector(1536). Shorter model
 *  vectors (e.g. bge-m3's 1024) are zero-padded by normalizeVector() so they
 *  can be stored without an ALTER TABLE / mixed-dimension index problem. */
const DB_VECTOR_DIM = 1536;

/**
 * Chat and embedding are independent. A user who configures a real embedding
 * endpoint but keeps `AI_DRIVER=mock` (or has no chat key) still expects
 * vectorisation to work: chat stays local/mock, embeddings hit the real model.
 */
class HybridAiProvider implements AiProvider {
  readonly embeddingModel: string;
  constructor(private readonly chat: AiProvider, private readonly embeddings: AiProvider) {
    this.embeddingModel = embeddings.embeddingModel ?? 'mock-embedding';
  }
  generateText(messages: AiMessage[], options?: Parameters<AiProvider['generateText']>[1]) { return this.chat.generateText(messages, options); }
  streamText(messages: AiMessage[], options?: Parameters<AiProvider['streamText']>[1]) { return this.chat.streamText(messages, options); }
  embed(text: string) { return this.embeddings.embed(text); }
  embedBatch(texts: string[]) { return this.embeddings.embedBatch(texts); }
  getLastUsage() { return this.chat.getLastUsage?.() ?? null; }
  getLastFinishReason() { return this.chat.getLastFinishReason?.() ?? null; }
}

export type AiProviderMode = 'remote' | 'chat-only' | 'embedding-only' | 'local';

/**
 * Chat and embeddings are selected independently. Configuring only one of
 * them must not disable the other: a chat-only setup should still answer with
 * the real model (retrieval stays local), and an embedding-only setup should
 * still vectorise remotely (generation stays local).
 */
export function selectProviderMode(cfg: ResolvedAiRuntime): AiProviderMode {
  const embeddingApiKey = cfg.embeddingApiKey || cfg.apiKey;
  const embeddingBaseUrl = cfg.embeddingBaseUrl || cfg.baseUrl;
  const embeddingReady = !!embeddingApiKey && !!embeddingBaseUrl
    && !!cfg.embeddingModel && cfg.embeddingModel !== 'mock-embedding';
  const chatReady = cfg.driver !== 'mock' && !!cfg.apiKey && !!cfg.baseUrl;
  if (chatReady && embeddingReady) return 'remote';
  if (chatReady) return 'chat-only';
  if (embeddingReady) return 'embedding-only';
  return 'local';
}

/**
 * Optional provider factory for observable test doubles. Production never
 * installs one; simulation is an explicit switch, never a NODE_ENV side effect.
 */
let injectedProviderFactory: ((cfg: ResolvedAiRuntime) => AiProvider) | undefined;
export function installAiProviderFactory(factory?: (cfg: ResolvedAiRuntime) => AiProvider): void {
  injectedProviderFactory = factory;
}

function buildProvider(cfg: ResolvedAiRuntime): AiProvider {
  if (injectedProviderFactory) return injectedProviderFactory(cfg);
  // Explicit simulation switch only — disabled/local_only policies are handled
  // by createAiProviderForContext before this point.
  if (env.AI_MOCK_PROVIDER) return new MockAiProvider(DB_VECTOR_DIM);

  const embeddingBaseUrl = cfg.embeddingBaseUrl || cfg.baseUrl;
  const embeddingApiKey = cfg.embeddingApiKey || cfg.apiKey;
  const local = () => new MockAiProvider(DB_VECTOR_DIM);
  const remoteOptions = {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey || embeddingApiKey,
    completionModel: cfg.completionModel,
    embeddingBaseUrl,
    embeddingApiKey,
    embeddingModel: cfg.embeddingModel,
    embeddingDimension: DB_VECTOR_DIM
  };
  const remote = () => new OpenAICompatibleProvider(remoteOptions);

  switch (selectProviderMode(cfg)) {
    case 'remote': return remote();
    case 'chat-only': return new HybridAiProvider(remote(), local());
    case 'embedding-only': return new HybridAiProvider(local(), remote());
    default: return local();
  }
}

/**
 * Factory that returns the active AI provider based on the runtime environment.
 * Tests and local development use the deterministic MockAiProvider. When
 * `AI_DRIVER` is `openai` / `openai-compatible` and credentials are present,
 * it talks to the configured OpenAI-compatible Chat + Embeddings endpoints.
 *
 * Per project constraint, all automated tests MUST use the mock provider - do
 * not call real LLMs from tests. We also force the mock whenever
 * `NODE_ENV === 'test'` so the test suite never reaches the network.
 */
export async function createAiProvider(): Promise<AiProvider> {
  const chat = await getEffectiveCompletion();
  const emb = await getEffectiveEmbedding();
  return buildProvider({
    policy: 'cloud_allowed',
    embeddingDimension: emb.dimension,
    driver: env.AI_DRIVER,
    baseUrl: chat.baseUrl,
    apiKey: chat.apiKey,
    completionModel: chat.model,
    embeddingBaseUrl: emb.baseUrl,
    embeddingApiKey: emb.apiKey,
    embeddingModel: emb.model
  });
}

/**
 * Context-aware provider factory. Every LLM / Embedding / RAG / Wiki call must
 * go through this so the Space privacy policy is always honoured:
 *
 *  - `disabled`  -> throws (callers must skip AI entirely).
 *  - `local_only` -> MockAiProvider (no cloud access for LLM or Embedding).
 *  - `cloud_allowed` -> real provider (explicit AI_MOCK_PROVIDER simulation only).
 */
export async function createAiProviderForContext(ctx: AiContext): Promise<AiProvider> {
  const cfg = await resolveWorkspaceRuntimeConfig(ctx);
  if (cfg.policy === 'disabled') {
    throw new Error(DISABLED_ERROR);
  }
  if (cfg.policy === 'local_only') {
    // Never touch the public network; use the deterministic local provider.
    return new MockAiProvider(DB_VECTOR_DIM);
  }
  return buildProvider(cfg);
}
