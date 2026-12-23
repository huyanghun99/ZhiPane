import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { getAiExecutionMode } from './app-preferences';
import { createAiProviderForContext, vectorToSqlLiteral } from './ai.service';
import { isBoilerplateTitle } from '../utils/text';
import { env } from '../env';
import { addTopicSourceEvidence } from './topic-source.service';

/**
 * Single source of truth for "external AI" jobs: the desktop Agent does the
 * LLM reasoning, the server only validates / persists. Both the REST routes
 * (/api/agent/jobs*) and the MCP tools call these functions.
 *
 * Fixes three defects in the original pipeline:
 *  1. external jobs were being marked `succeeded` by the internal job runner,
 *     so the Agent could never claim them (see job-runner.ts filter).
 *  2. a heuristic `page_ai_profiles.summary` (text.slice(0,240), model='mock')
 *     was written first and never replaced -> the UI showed a fake summary.
 *  3. the submitted summary/topics/claims were only stored as JSONB in
 *     agent_job_results, with no downstream consumer.
 */

export const PROMPT_VERSION = 'topic-extraction-v3';
/** A claimed external job is reclaimed if the Agent stops heartbeating. */
export const EXTERNAL_JOB_LEASE_MINUTES = 10;
export const SYSTEM_PROMPT =
  '你是知识库整理助手。根据给定笔记内容提取结构化知识：摘要、主题、关键论断、标签。只输出 JSON，不要解释。' +
  '【主题的定义】主题是可以跨笔记复用的知识概念、方法、结论或机制，不是文档的章节标题、小节名、目录项或文件格式名。' +
  '【一个概念一页】每个主题页只讲一个稳定概念，目标 400~1200 字；概念变大时用子主题拆分，不要把所有内容塞进一页。' +
  '【优先更新】优先把新内容归并到已有主题（通过 existingTopics 给出），只有确实没有归属时才建新主题。' +
  '【数量】每篇笔记只提炼 1~3 个主题，最多 5 个；若全文只围绕一件事，就只给 1 个主题。' +
  '不要按章节逐一拆分成「大纲规范」「标题标准」「Word规范」「PPT规范」这类琐碎条目，' +
  '把它们作为该主题下的关键论断（claims）写进来。' +
  '【summary】必须是含结论、条件或适用边界的完整知识陈述（至少 30 字），' +
  '不能只写「适合：…」「差：…」「至少包含：」这类残缺标签或章节首行。' +
  '【忽略】页面导航、面包屑、目录、重复样板、来源说明、URL 等不属于正文的内容。' +
  '【claims】提炼 3~8 条可独立成立的关键论断，每条是完整句子。';

/** JSON Schema handed to the desktop agent; the server validates with Zod. */
export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '笔记摘要，不超过 4000 字；会写入笔记的 AI 档案' },
    topics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          confidence: { type: 'number' }
        },
        required: ['title']
      },
      maxItems: 5,
      description: '可跨笔记复用的知识主题，每篇 1~3 条、最多 5 条；不要输出章节标题/目录项。会写入 LLM Wiki 候选与待审建议'
    },
    claims: { type: 'array', items: { type: 'string' }, description: '关键论断，3~8 条完整句子，最多 100 条' },
    tags: { type: 'array', items: { type: 'string' }, description: '标签，最多 30 个；会写入笔记 AI 档案' }
  },
  required: ['topics']
};

export const wikiResult = z.object({
  summary: z.string().max(4000).optional(),
  topics: z.array(z.object({
    title: z.string().min(1).max(200),
    summary: z.string().max(2000).optional(),
    confidence: z.number().min(0).max(1).optional()
  })).max(50).default([]),
  claims: z.array(z.string().max(1000)).max(100).default([]),
  tags: z.array(z.string().max(50)).max(30).default([])
});
export type WikiResult = z.infer<typeof wikiResult>;

export interface AgentActor {
  userId: string;
  tokenId: string | null;
  /** Workspace the token is bound to (null = unrestricted). */
  workspaceId: string | null;
}

export interface JobRow {
  id: string;
  type: string;
  entity_id: string | null;
  workspace_id: string | null;
  space_id: string | null;
  payload: unknown;
  source_version: number | null;
  status: string;
  locked_by: string | null;
  locked_at: string | null;
  lease_expires_at?: string | null;
  attempts?: number;
}

export interface ExternalJobDto {
  id: string;
  type: string;
  pageId: string | null;
  workspaceId: string | null;
  spaceId: string | null;
  payload: unknown;
  sourceVersion: number | null;
  status: string;
  lockedBy: string | null;
  lockedAt: string | null;
  leaseExpiresAt: string | null;
  attempts?: number;
}

/** One field-naming convention for both REST and MCP (no snake_case leakage). */
export function toExternalJobDto(r: JobRow): ExternalJobDto {
  return {
    id: r.id, type: r.type, pageId: r.entity_id,
    workspaceId: r.workspace_id, spaceId: r.space_id,
    payload: r.payload, sourceVersion: r.source_version,
    status: r.status, lockedBy: r.locked_by, lockedAt: r.locked_at,
    leaseExpiresAt: r.lease_expires_at ?? null,
    attempts: r.attempts
  };
}

export class ExternalJobError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ExternalJobError';
  }
}

/**
 * External AI execution is enabled by default and can be paused by setting
 * AI_EXTERNAL_JOBS_ENABLED=false. Every intake point (REST, MCP and internal
 * handlers) uses this gate; reading historical results remains allowed with
 * normal authorization.
 */
let externalAiOverride: boolean | undefined;
/** Test-only override for the protocol tests; production never calls this. */
export function setExternalAiEnabledForTests(value?: boolean): void {
  externalAiOverride = value;
}

export function isExternalAiEnabled(): boolean {
  return externalAiOverride ?? env.AI_EXTERNAL_JOBS_ENABLED;
}

function assertExternalAiEnabled(): void {
  if (!isExternalAiEnabled()) {
    throw new ExternalJobError('External AI jobs are paused by configuration', 403);
  }
}

async function rows<T = Record<string, unknown>>(q: ReturnType<typeof sql>): Promise<T[]> {
  const r = await db.execute(q) as unknown as { rows: T[] };
  return r.rows ?? [];
}

function actorId(actor: AgentActor): string {
  return actor.tokenId ?? `user:${actor.userId}`;
}

/**
 * An unbound token must never scan the whole jobs table: restrict it to the
 * workspaces its user actually belongs to.
 */
async function actorWorkspaceIds(actor: AgentActor): Promise<string[]> {
  if (actor.workspaceId) return [actor.workspaceId];
  const found = await rows<{ workspace_id: string }>(sql`
    SELECT wm.workspace_id::text FROM workspace_members wm
    JOIN workspaces w ON w.id = wm.workspace_id
    WHERE wm.user_id = ${actor.userId}::uuid AND w.deleted_at IS NULL
  `);
  return found.map((r) => r.workspace_id);
}

function inWorkspaces(ids: string[], alias?: string) {
  if (!ids.length) return sql`AND 1 = 0`;
  const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  return alias
    ? sql`AND ${sql.raw(alias)}.workspace_id = ANY(ARRAY[${list}])`
    : sql`AND workspace_id = ANY(ARRAY[${list}])`;
}

async function assertJobWorkspace(actor: AgentActor, job: { workspace_id: string | null }) {
  const allowed = await actorWorkspaceIds(actor);
  if (!job.workspace_id || !allowed.includes(job.workspace_id)) {
    throw new ExternalJobError('Forbidden', 403);
  }
}

// ------------------------------------------------------------------ queries
/**
 * Reap claims whose lease expired. `attempts`/`max_attempts` already exist on
 * `jobs`: once the limit is reached the job fails instead of being retried
 * forever. SKIP LOCKED keeps concurrent list/claim calls from reaping the
 * same row; a bound token only touches its own workspace.
 */
async function reclaimExpiredExternalJobs(actor: AgentActor): Promise<void> {
  const scope = inWorkspaces(await actorWorkspaceIds(actor));
  await db.execute(sql`
    WITH expired AS (
      SELECT id FROM jobs
      WHERE type LIKE 'external.%'
        AND status = 'running'
        AND locked_at IS NOT NULL
        AND COALESCE(lease_expires_at, locked_at + interval '10 minutes') < now()
        ${scope}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE jobs j SET
      status = CASE WHEN j.attempts >= j.max_attempts
                    THEN 'failed'::job_status ELSE 'pending'::job_status END,
      locked_by = NULL, locked_at = NULL, lease_expires_at = NULL,
      error_message = CASE WHEN j.attempts >= j.max_attempts
                    THEN 'Lease expired and max attempts reached' ELSE j.error_message END,
      updated_at = now()
    FROM expired e WHERE j.id = e.id
  `);
}

export async function listExternalJobs(actor: AgentActor): Promise<ExternalJobDto[]> {
  if (!isExternalAiEnabled()) return [];
  await reclaimExpiredExternalJobs(actor);
  const scope = inWorkspaces(await actorWorkspaceIds(actor));
  const found = await rows<JobRow>(sql`
    SELECT id, type, entity_id, workspace_id, space_id, payload, source_version,
           status, locked_by, locked_at, lease_expires_at, attempts
    FROM jobs
    WHERE type LIKE 'external.%' AND status IN ('pending','running')
      ${scope}
    ORDER BY priority DESC, run_after ASC LIMIT 50
  `);
  return found.map(toExternalJobDto);
}

export async function claimExternalJob(actor: AgentActor): Promise<ExternalJobDto | null> {
  assertExternalAiEnabled();
  await reclaimExpiredExternalJobs(actor);
  const scope = inWorkspaces(await actorWorkspaceIds(actor));
  const claimed = await rows<JobRow>(sql`
    WITH candidate AS (
      SELECT id FROM jobs
      WHERE type LIKE 'external.%'
        AND status IN ('pending','running')
        AND run_after <= now()
        AND (locked_at IS NULL
             OR COALESCE(lease_expires_at, locked_at + interval '10 minutes') < now())
        ${scope}
      ORDER BY priority DESC, run_after ASC
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE jobs j SET status='running', locked_by=${actorId(actor)}, locked_at=now(),
                      lease_expires_at=now() + make_interval(mins => ${EXTERNAL_JOB_LEASE_MINUTES}::int),
                      attempts = j.attempts + 1, error_message = NULL, updated_at=now()
    FROM candidate cd WHERE j.id = cd.id
    RETURNING j.id, j.type, j.entity_id, j.workspace_id, j.space_id, j.payload,
              j.source_version, j.status, j.locked_by, j.locked_at,
              j.lease_expires_at, j.attempts
  `);
  return claimed[0] ? toExternalJobDto(claimed[0]) : null;
}

/** Renew the lease of a job this actor is currently holding. */
export async function heartbeatExternalJob(actor: AgentActor, jobId: string) {
  assertExternalAiEnabled();
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new ExternalJobError('Invalid job id', 400);
  const current = await rows<{
    workspace_id: string | null; type: string; status: string; locked_by: string | null;
  }>(sql`
    SELECT workspace_id, type, status, locked_by FROM jobs WHERE id=${jobId}::uuid LIMIT 1
  `);
  const job = current[0];
  if (!job) throw new ExternalJobError('Job not found', 404);
  if (!job.type.startsWith('external.')) throw new ExternalJobError('Not an external AI job', 400);
  await assertJobWorkspace(actor, job);
  if (job.status !== 'running' || !job.locked_by) {
    throw new ExternalJobError('Job is not claimed', 409);
  }
  const owner = actorId(actor);
  if (job.locked_by !== owner) {
    throw new ExternalJobError('Job is locked by another agent', 409);
  }
  // The guarded UPDATE is authoritative: a concurrent reclaim may have
  // cleared the lock between the read above and this write.
  const renewed = await rows<{ lease_expires_at: string }>(sql`
    UPDATE jobs SET
      lease_expires_at = now() + make_interval(mins => ${EXTERNAL_JOB_LEASE_MINUTES}::int),
      updated_at = now()
    WHERE id=${jobId}::uuid AND status='running' AND locked_by=${owner}
    RETURNING lease_expires_at
  `);
  if (!renewed[0]) throw new ExternalJobError('Job is no longer claimed by this agent', 409);
  return { ok: true, jobId, leaseExpiresAt: renewed[0].lease_expires_at };
}

export async function getExternalJobPayload(actor: AgentActor, jobId: string) {
  assertExternalAiEnabled();
  const r = await rows<JobRow>(sql`
    SELECT id, type, entity_id, workspace_id, space_id, payload, source_version, status, locked_by
    FROM jobs WHERE id=${jobId}::uuid LIMIT 1
  `);
  const job = r[0];
  if (!job) throw new ExternalJobError('Job not found', 404);
  await assertJobWorkspace(actor, job);
  const page = job.entity_id
    ? (await rows<{ title: string; text_content: string; content_version: number }>(sql`
        SELECT title, text_content, content_version FROM pages WHERE id=${job.entity_id}::uuid LIMIT 1
      `))[0]
    : null;
  if (page && job.source_version != null && page.content_version !== job.source_version) {
    throw new ExternalJobError('Source version changed; this job is stale', 409);
  }
  // Existing Topics are part of the contract: the Agent must prefer updating
  // one of these over creating yet another fragment.
  const existing = job.entity_id && job.space_id
    ? await rows<{ id: string; title: string; summary: string }>(sql`
        SELECT t.id::text, t.title, left(coalesce(t.ai_summary,''), 240) AS summary
        FROM wiki_topics t
        JOIN topic_sources ts ON ts.topic_id = t.id
        WHERE ts.page_id = ${job.entity_id}::uuid AND t.lifecycle_status='active'
        LIMIT 20`)
    : [];
  return {
    jobId: job.id, type: job.type, pageId: job.entity_id,
    sourceVersion: job.source_version, promptVersion: PROMPT_VERSION,
    prompt: {
      system: SYSTEM_PROMPT,
      user: `请分析以下笔记并输出结构化知识：\n\n${page?.title ?? ''}\n\n${page?.text_content ?? ''}`
    },
    existingTopics: existing,
    outputSchema: OUTPUT_SCHEMA,
    hint: '只做文本推理；不要生成 embedding 数组，向量化由服务端负责。'
  };
}

export async function getExternalJobResult(actor: AgentActor, jobId: string) {
  const job = (await rows<{ workspace_id: string | null }>(sql`
    SELECT workspace_id FROM jobs WHERE id=${jobId}::uuid LIMIT 1
  `))[0];
  if (!job) throw new ExternalJobError('Job not found', 404);
  await assertJobWorkspace(actor, job);
  const r = await rows<{ result: unknown }>(sql`
    SELECT result FROM agent_job_results WHERE job_id=${jobId}::uuid ORDER BY created_at DESC LIMIT 1
  `);
  return r[0]?.result ?? null;
}

export async function reindexExternalJobs(actor: AgentActor, workspaceId: string | undefined, limit: number, force = false) {
  assertExternalAiEnabled();
  const allowed = await actorWorkspaceIds(actor);
  if (workspaceId && !allowed.includes(workspaceId)) throw new ExternalJobError('Forbidden', 403);
  const bound = actor.workspaceId ?? workspaceId ?? null;
  const scope = inWorkspaces(allowed, 'p');
  // `force` re-queues pages whose only result came from an older prompt
  // version, so a refined extraction spec (e.g. v2 topic granularity) can be
  // applied to an existing corpus. The partial unique index only covers
  // pending/running jobs, so a new job may reuse the same dedupe_key.
  const activeStates = force
    ? sql`j.status IN ('pending','running')`
    : sql`j.status IN ('pending','running','succeeded')`;
  const queued = await rows<{ id: string }>(sql`
    INSERT INTO jobs (workspace_id, space_id, entity_type, entity_id, type, status, priority,
                      source_version, dedupe_key, payload)
    SELECT p.workspace_id, p.space_id, 'page', p.id, 'external.wiki_extract', 'pending', 100,
           p.content_version, 'external:wiki:' || p.id::text, '{}'::jsonb
    FROM pages p
    WHERE p.status='normal'
      ${scope}
      ${bound ? sql`AND p.workspace_id = ${bound}::uuid` : sql``}
      AND NOT EXISTS (
        SELECT 1 FROM jobs j WHERE j.dedupe_key = 'external:wiki:' || p.id::text
          AND ${activeStates}
      )
    LIMIT ${limit}
    ON CONFLICT DO NOTHING
    RETURNING id
  `);
  return queued.length;
}

// ------------------------------------------------------------------ submit
/**
 * Persist the Agent's structured result into the SAME tables the internal
 * pipeline writes, so the UI / LLM Wiki sees it:
 *   summary + tags -> page_ai_profiles (model = 'external-agent')
 *   topics         -> topic_candidates + llm_suggestions (candidates, never
 *                     published wiki_topics — matches internal semantics)
 *   claims         -> agent_job_results (audit) + suggestion evidence
 */
async function applyExternalWikiResult(job: JobRow, result: WikiResult) {
  if (!job.entity_id) return { summary: false, topics: 0, tags: 0, claims: 0 };
  const page = (await rows<{ workspace_id: string; space_id: string }>(sql`
    SELECT workspace_id, space_id FROM pages WHERE id=${job.entity_id}::uuid LIMIT 1
  `))[0];
  if (!page) throw new ExternalJobError('Page not found', 404);

  const tags = result.tags;
  const keywords = [...new Set(tags)].slice(0, 12);
  const entities = result.topics.map((t) => t.title).slice(0, 10);
  const summary = result.summary ?? '';

  await db.execute(sql`
    INSERT INTO page_ai_profiles
      (page_id, workspace_id, space_id, summary, tags, keywords, entities, model, prompt_version)
    SELECT id, workspace_id, space_id, ${summary}, ${JSON.stringify(tags)}::jsonb,
           ${JSON.stringify(keywords)}::jsonb, ${JSON.stringify(entities)}::jsonb,
           'external-agent', ${PROMPT_VERSION}
    FROM pages WHERE id=${job.entity_id}::uuid
    ON CONFLICT (page_id) DO UPDATE SET
      summary = EXCLUDED.summary, tags = EXCLUDED.tags, keywords = EXCLUDED.keywords,
      entities = EXCLUDED.entities, model = EXCLUDED.model,
      prompt_version = EXCLUDED.prompt_version, updated_at = now()
  `);

  // Bind each Agent topic to a real evidence chunk and a title vector.
  // Without these, `consolidateCandidates` cannot cluster the candidates and
  // `getSupportChunks` returns nothing, so the Topics end up with no evidence.
  // Vectorisation is the only server-side AI step in external mode; there is
  // no chat completion here.
  const chunkRows = await rows<{ id: string; embedding: string | null; content: string; metadata: Record<string, unknown> | null }>(sql`
    SELECT dc.id::text, dc.embedding::text AS embedding, dc.content AS content, dc.metadata AS metadata
    FROM document_chunks dc
    JOIN pages p ON p.id = dc.page_id
    WHERE dc.page_id=${job.entity_id}::uuid
      AND COALESCE(dc.metadata->>'generation', 'legacy') = COALESCE(p.current_chunk_generation, 'legacy')
    ORDER BY dc.chunk_index
  `);
  const chunkVectors: (number[] | null)[] = chunkRows.map((c) => {
    try { return c.embedding ? JSON.parse(c.embedding) as number[] : null; } catch { return null; }
  });
  // Reject navigation/index chrome and label-only fragments. A Topic is a
  // reusable knowledge concept, not a heading or a directory entry.
  const topicList = result.topics
    .map((t) => ({ ...t, title: t.title.trim(), summary: (t.summary ?? '').trim() }))
    .filter((t) => t.title && !isBoilerplateTitle(t.title))
    .filter((t) => t.summary.length >= 4)
    .slice(0, 8);
  let seedVectors: number[][] = [];
  if (topicList.length > 0) {
    try {
      const ai = await createAiProviderForContext({
        workspaceId: page.workspace_id, spaceId: page.space_id, userId: ''
      });
      seedVectors = await ai.embedBatch(topicList.map((t) => `${t.title} ${t.summary ?? ''}`.trim() || t.title));
    } catch {
      // Embedding is best-effort: a failure must not reject the Agent's result.
      seedVectors = [];
    }
  }

  const cosine = (a: number[], b: number[]) => {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
  };
  const bestChunk = (seed: number[] | undefined): typeof chunkRows[number] | null => {
    if (chunkRows.length === 0) return null;
    if (!seed) return chunkRows[0];
    let best = 0, bestScore = -Infinity, found = false;
    chunkVectors.forEach((v, i) => {
      if (!v) return;
      const score = cosine(seed, v);
      if (score > bestScore) { bestScore = score; best = i; found = true; }
    });
    return found ? chunkRows[best] : chunkRows[0];
  };

  let topicCount = 0;
  for (let ti = 0; ti < topicList.length; ti++) {
    const topic = topicList[ti];
    const title = topic.title;
    const seedVec = seedVectors[ti];
    const evidence = bestChunk(seedVec);
    const chunkId = evidence?.id ?? null;
    const evidenceVersion = (evidence?.metadata?.sourceContentVersion as number | null) ?? null;
    const titleVector = seedVec ? vectorToSqlLiteral(seedVec) : null;
    if (!title) continue;

    // v3: prefer updating an existing Topic over creating yet another
    // candidate. Exact title / alias match, or a very close title vector,
    // means "same concept" — append this page as new evidence instead.
    const dupTopic = await rows<{ id: string }>(sql`
      SELECT id::text FROM wiki_topics
      WHERE space_id=${page.space_id}::uuid AND lifecycle_status='active'
        AND (title=${title} OR ${title} = ANY(aliases) OR normalized_title=${title})
      LIMIT 1
    `);
    let mergedInto: string | null = null;
    if (dupTopic[0]?.id) {
      mergedInto = dupTopic[0].id;
    } else if (titleVector) {
      const near = await rows<{ id: string; sim: number }>(sql`
        SELECT id::text, 1 - (title_embedding <=> ${titleVector}::vector) AS sim
        FROM wiki_topics
        WHERE space_id=${page.space_id}::uuid AND lifecycle_status='active'
          AND title_embedding IS NOT NULL
        ORDER BY title_embedding <=> ${titleVector}::vector LIMIT 1
      `);
      if (near[0] && near[0].sim >= 0.94) mergedInto = near[0].id;
    }
    if (mergedInto) {
      await addTopicSourceEvidence({
        topicId: mergedInto,
        pageId: job.entity_id,
        chunkId,
        sourceContentVersion: evidenceVersion,
        excerpt: evidence?.content.slice(0, 400) ?? '',
        addedBy: 'ai',
        contributionType: 'additional_evidence'
      });
      await db.execute(sql`
        UPDATE wiki_topics
        SET freshness_status='stale', updated_at=now()
        WHERE id=${mergedInto}::uuid
      `);
      continue;
    }

    const existing = await rows<{ id: string }>(sql`
      SELECT id FROM topic_candidates
      WHERE page_id=${job.entity_id}::uuid AND title=${title} LIMIT 1
    `);
    let candidateId = existing[0]?.id as string | undefined;
    const profile = {
      summary: topic.summary || summary, tags, keywords, entities,
      source: 'external-agent', promptVersion: PROMPT_VERSION,
      confidence: topic.confidence ?? null
    };
    if (candidateId) {
      await db.execute(sql`
        UPDATE topic_candidates SET summary=${topic.summary ?? ''},
          profile=${JSON.stringify(profile)}::jsonb,
          chunk_id=COALESCE(chunk_id, ${chunkId}::uuid),
          title_embedding=COALESCE(title_embedding, ${titleVector}::vector),
          updated_at=now()
        WHERE id=${candidateId}::uuid
      `);
    } else {
      const inserted = await rows<{ id: string }>(sql`
        INSERT INTO topic_candidates (workspace_id, space_id, page_id, title, summary, profile, status, chunk_id, title_embedding)
        VALUES (${page.workspace_id}::uuid, ${page.space_id}::uuid, ${job.entity_id}::uuid,
                ${title}, ${topic.summary ?? ''}, ${JSON.stringify(profile)}::jsonb, 'candidate',
                ${chunkId}::uuid, ${titleVector}::vector)
        RETURNING id
      `);
      candidateId = inserted[0]?.id;
    }
    if (!candidateId) continue;
    topicCount++;
    // Idempotent suggestion: one pending topic_candidate per candidate id.
    await db.execute(sql`
      INSERT INTO llm_suggestions (workspace_id, space_id, page_id, type, risk, status, payload, evidence)
      SELECT ${page.workspace_id}::uuid, ${page.space_id}::uuid, ${job.entity_id}::uuid,
             'topic_candidate', 'medium', 'pending',
             ${JSON.stringify({ candidateId, candidateTitle: title, candidateSummary: topic.summary ?? '', source: 'external-agent' })}::jsonb,
             ${JSON.stringify({ claims: result.claims.slice(0, 5), confidence: topic.confidence ?? null })}::jsonb
      WHERE NOT EXISTS (
        SELECT 1 FROM llm_suggestions
        WHERE type='topic_candidate' AND status='pending'
          AND payload->>'candidateId' = ${candidateId}
      )
    `);
  }

  return {
    summary: !!summary,
    topics: topicCount,
    tags: tags.length,
    claims: result.claims.length
  };
}

export async function submitExternalResult(actor: AgentActor, jobId: string, body: unknown) {
  assertExternalAiEnabled();
  const parsed = wikiResult.safeParse(body);
  if (!parsed.success) throw new ExternalJobError(`Result schema invalid: ${parsed.error.message}`, 400);
  const r = await rows<JobRow>(sql`
    SELECT id, type, entity_id, workspace_id, source_version, locked_by, status
    FROM jobs WHERE id=${jobId}::uuid LIMIT 1
  `);
  const job = r[0];
  if (!job) throw new ExternalJobError('Job not found', 404);
  if (!job.type.startsWith('external.')) throw new ExternalJobError('Not an external AI job', 400);
  if (job.status !== 'running' && job.status !== 'pending') throw new ExternalJobError('Job is not claimable', 409);
  await assertJobWorkspace(actor, job);
  if (job.locked_by && job.locked_by !== actorId(actor)) {
    throw new ExternalJobError('Job is locked by another agent', 409);
  }

  const version = job.source_version ?? 0;
  await db.execute(sql`
    INSERT INTO agent_job_results (job_id, source_version, prompt_version, result, submitted_by)
    VALUES (${jobId}::uuid, ${version}, ${PROMPT_VERSION}, ${JSON.stringify(parsed.data)}::jsonb,
            ${actor.tokenId ?? null}::uuid)
    ON CONFLICT (job_id, source_version) DO UPDATE SET
      result = EXCLUDED.result, created_at = now()
  `);
  const applied = await applyExternalWikiResult(job, parsed.data);
  await db.execute(sql`
    UPDATE jobs SET status='succeeded', locked_by=NULL, locked_at=NULL, lease_expires_at=NULL,
      progress = '{"done":1,"total":1,"stage":"external-agent"}'::jsonb,
      updated_at=now() WHERE id=${jobId}::uuid
  `);
  return { ok: true, jobId, promptVersion: PROMPT_VERSION, applied };
}

export async function failExternalJob(actor: AgentActor, jobId: string, reason: string) {
  assertExternalAiEnabled();
  const job = (await rows<{ workspace_id: string | null }>(sql`
    SELECT workspace_id FROM jobs WHERE id=${jobId}::uuid LIMIT 1
  `))[0];
  if (!job) throw new ExternalJobError('Job not found', 404);
  await assertJobWorkspace(actor, job);
  await db.execute(sql`
    UPDATE jobs SET status='pending', locked_by=NULL, locked_at=NULL, lease_expires_at=NULL,
      error_message=${reason}, updated_at=now() WHERE id=${jobId}::uuid
  `);
  return { ok: true };
}

export async function getExternalMode() {
  return {
    mode: await getAiExecutionMode(),
    enabled: isExternalAiEnabled(),
    paused: !isExternalAiEnabled(),
    reason: isExternalAiEnabled() ? null : '外部 AI 作业已通过配置暂停（AI_EXTERNAL_JOBS_ENABLED=false）'
  };
}
