import { z } from 'zod';
import { wikiResult } from '../../services/external-ai-jobs.service';
import {
  listExternalJobs, claimExternalJob, heartbeatExternalJob, getExternalJobPayload,
  getExternalJobResult, reindexExternalJobs, submitExternalResult, failExternalJob, getExternalMode
} from '../../services/external-ai-jobs.service';
import { delegate, obj, str, num, idem, S, type ToolDef, aiActor, scopeOf } from './_shared';

export const aiSchemas = {
  ai_get_mode: z.object({}),
  ai_list_jobs: z.object({}),
  ai_claim_job: z.object({ idempotencyKey: S.idempotency }),
  ai_get_job_payload: z.object({ jobId: S.id }),
  ai_get_job_result: z.object({ jobId: S.id }),
  ai_submit_result: z.object({ jobId: S.id, result: wikiResult, idempotencyKey: S.idempotency }),
  ai_fail_job: z.object({ jobId: S.id, reason: z.string().max(500).optional(), idempotencyKey: S.idempotency }),
  ai_reindex: z.object({ workspaceId: S.id.optional(), limit: z.number().int().min(1).max(500).optional(), force: z.boolean().optional(), idempotencyKey: S.idempotency }),
  ai_heartbeat_job: z.object({ jobId: S.id }),
};

const schemas = aiSchemas as Record<string, z.ZodTypeAny>;
export const aiTools: ToolDef[] = [
  {
    name: 'ai_get_mode', description: '查看 AI 整理执行方式：internal（服务端接口）/ external（桌面智能体）', scope: 'ai:claim',
    inputSchema: obj({}),
    run: async (c) => {
      scopeOf(c, 'ai:claim');
      return { ...(await getExternalMode()), hint: '仅 external 模式会产生 ai 作业' };
    }
  },
  {
    name: 'ai_list_jobs', description: '列出待处理的外部 AI 作业（external.*，pending/running）', scope: 'ai:claim',
    inputSchema: obj({}),
    run: async (c) => {
      scopeOf(c, 'ai:claim');
      schemas.ai_list_jobs.parse({});
      return { jobs: await listExternalJobs(aiActor(c)) };
    }
  },
  {
    name: 'ai_claim_job', description: '领取一个外部 AI 作业（10 分钟租约，无作业返回 null）', scope: 'ai:claim',
    inputSchema: obj({ ...idem }),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      schemas.ai_claim_job.parse(a);
      return { job: await claimExternalJob(aiActor(c)) };
    }
  },
  {
    name: 'ai_get_job_payload', description: '取作业原文与提示词、outputSchema；页面版本变化返回 409 语义错误', scope: 'ai:claim',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_get_job_payload.parse(a);
      return await getExternalJobPayload(aiActor(c), v.jobId);
    }
  },
  {
    name: 'ai_get_job_result', description: '读取该作业最近一次提交的结构化结果', scope: 'ai:claim',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_get_job_result.parse(a);
      return { result: await getExternalJobResult(aiActor(c), v.jobId) };
    }
  },
  {
    name: 'ai_submit_result', description: '提交摘要/主题候选/论断/标签；服务端校验后写入笔记 AI 档案与 LLM Wiki 候选', scope: 'ai:submit',
    inputSchema: obj({
      jobId: str('job uuid'),
      result: {
        type: 'object',
        description: '结构化结果：summary(≤4000字), topics[{title,summary,confidence}], claims[], tags[]；topics 必填',
        properties: {
          summary: str('笔记摘要'),
          topics: { type: 'array', items: { type: 'object', properties: { title: str('主题名'), summary: str('简述'), confidence: num('0-1') }, required: ['title'] } },
          claims: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['topics']
      },
      ...idem
    }, ['jobId', 'result']),
    run: async (c, a) => {
      scopeOf(c, 'ai:submit');
      const v = schemas.ai_submit_result.parse(a);
      return await submitExternalResult(aiActor(c), v.jobId, v.result);
    }
  },
  {
    name: 'ai_fail_job', description: '标记作业失败并放回 pending 供重试', scope: 'ai:submit',
    inputSchema: obj({ jobId: str('job uuid'), reason: str('失败原因'), ...idem }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:submit');
      const v = schemas.ai_fail_job.parse(a);
      return await failExternalJob(aiActor(c), v.jobId, v.reason ?? 'agent failed');
    }
  },
  {
    name: 'ai_reindex', description: '补排外部 AI 作业；force=true 可用新版提示词重新整理已完成的笔记', scope: 'ai:claim',
    inputSchema: obj({ workspaceId: str('可选，限定知识库'), limit: num('最多排队数，默认 100'), force: { type: 'boolean', description: '为 true 时重新排队已有成功结果的笔记（用于应用新版提取规则）' }, ...idem }),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_reindex.parse(a);
      return { queued: await reindexExternalJobs(aiActor(c), v.workspaceId, v.limit ?? 100, v.force ?? false) };
    }
  },
  {
    name: 'ai_heartbeat_job', description: '续租已领取的作业（10 分钟租约）；被回收后返回结构化错误', scope: 'ai:claim',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_heartbeat_job.parse(a);
      return await heartbeatExternalJob(aiActor(c), v.jobId);
    }
  },
];

// ---------------------------------------------------------- canonical surface (4 tools)
export const aiPublicSchemas = {
  ai_jobs_inspect: z.object({
    view: z.enum(['mode', 'list', 'payload', 'result']),
    jobId: S.optionalId
  }).refine((v) => !['payload', 'result'].includes(v.view) || !!v.jobId, {
    message: 'view=payload/result requires jobId'
  }),
  ai_claim_job: z.object({
    action: z.enum(['claim', 'heartbeat']).default('claim'),
    jobId: S.optionalId, idempotencyKey: S.idempotency
  }).refine((v) => v.action !== 'heartbeat' || !!v.jobId, {
    message: 'action=heartbeat requires jobId'
  }),
  ai_submit_job: z.object({
    jobId: S.id,
    outcome: z.enum(['succeeded', 'failed']).default('succeeded'),
    result: wikiResult.optional(), reason: z.string().max(500).optional(),
    idempotencyKey: S.idempotency
  }).refine((v) => v.outcome !== 'succeeded' || !!v.result, {
    message: 'outcome=succeeded requires result'
  }),
  ai_reindex: aiSchemas.ai_reindex
};

export const aiPublicTools: ToolDef[] = [
  {
    name: 'ai_jobs_inspect', scope: 'ai:claim',
    description: '只读作业查询：view=mode/list/payload/result（后两者需 jobId）',
    inputSchema: obj({
      view: { type: 'string', enum: ['mode', 'list', 'payload', 'result'] },
      jobId: str('view=payload/result 时必填')
    }, ['view']),
    run: async (c, a) => {
      const v = aiPublicSchemas.ai_jobs_inspect.parse(a);
      const names = {
        mode: 'ai_get_mode', list: 'ai_list_jobs',
        payload: 'ai_get_job_payload', result: 'ai_get_job_result'
      } as const;
      return delegate(aiTools, names[v.view]).run(c, { jobId: v.jobId });
    }
  },
  {
    name: 'ai_claim_job', scope: 'ai:claim',
    description: '领取外部 AI 作业（10 分钟租约）；action=heartbeat 续租已领取作业',
    inputSchema: obj({
      action: { type: 'string', enum: ['claim', 'heartbeat'], description: '默认 claim' },
      jobId: str('action=heartbeat 时必填'), ...idem
    }),
    run: async (c, a) => {
      const v = aiPublicSchemas.ai_claim_job.parse(a);
      return v.action === 'heartbeat'
        ? delegate(aiTools, 'ai_heartbeat_job').run(c, { jobId: v.jobId })
        : delegate(aiTools, 'ai_claim_job').run(c, { idempotencyKey: v.idempotencyKey });
    }
  },
  {
    name: 'ai_submit_job', scope: 'ai:submit',
    description: '提交作业结果或失败：outcome=succeeded(默认,需 result)/failed(可带 reason)',
    inputSchema: obj({
      jobId: str('job uuid'),
      outcome: { type: 'string', enum: ['succeeded', 'failed'], description: '默认 succeeded' },
      result: { type: 'object', description: '成功时的结构化结果 {summary,topics,claims,tags}' },
      reason: str('失败原因'), ...idem
    }, ['jobId']),
    run: async (c, a) => {
      const v = aiPublicSchemas.ai_submit_job.parse(a);
      return v.outcome === 'failed'
        ? delegate(aiTools, 'ai_fail_job').run(c, { jobId: v.jobId, reason: v.reason, idempotencyKey: v.idempotencyKey })
        : delegate(aiTools, 'ai_submit_result').run(c, { jobId: v.jobId, result: v.result, idempotencyKey: v.idempotencyKey });
    }
  },
  delegate(aiTools, 'ai_reindex')
];
