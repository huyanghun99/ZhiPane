# 外部 AI 作业（笔记摘要 + LLM Wiki 主题）

默认「全局设置 → AI 整理执行方式」= `WorkBuddy / 桌面智能体`（`external`），服务端把 LLM 推理排成外部作业；可在全局设置切回 `internal`。**摘要与主题由你（桌面智能体）生成，不是 mock 引擎。**

## 分工（重要）

| 环节 | 谁做 |
| --- | --- |
| 笔记切块 + embedding 向量化 | **服务端**，用全局设置里配置的 embedding 接口（按既定决策保留；`AI_DRIVER=mock` 时向量是确定性的假向量，只影响语义检索，不产生摘要/主题） |
| 摘要 / 主题候选 / 论断 / 标签 | **你（桌面智能体）** |
| 结果校验、幂等、落库 | **服务端** |
| 主题发布为正式 `wiki_topics` | **仍由用户在 UI 审核提升**（Agent 只产生候选，与 internal 模式语义一致） |

**绝对不要生成 embedding 数组**。聊天模型输出的浮点数不具备语义检索能力，会让知识库检索失效。

### mock 隔离（已修）

- `external.*` 作业**不会**被服务端内部 job-runner 领取/结案，会保持 `pending` 等你 claim。
- `external` 模式下服务端**不写**确定性的 `text.slice(0,240)` 假摘要，也不会把 `model` 标成 `mock`；即使后来切回 internal，已有 `external-agent` 档案也不会被启发式结果覆盖。
- `internal` 模式的确定性档案标为 `heuristic`（不再是 `mock`），便于区分来源。

## 完整流程（推荐：全部走 MCP）

Token 需要 `ai:claim` 与 `ai:submit` 两个 scope。以下 4 个工具是 `tools/list` 中的规范工具；旧名（`ai_get_mode`、`ai_list_jobs`、`ai_get_job_payload`、`ai_submit_result`、`ai_fail_job`、`ai_get_job_result`）仍可调用但不再展示。

1. `ai_jobs_inspect({view:'mode'})` — 确认是 `external`；`internal` 时不会产生作业。
2. `ai_jobs_inspect({view:'list'})` — 查看 `external.*` 的 pending/running 作业（camelCase 字段）。
3. `ai_claim_job` — 领取一个（服务端 `FOR UPDATE SKIP LOCKED`，租约 10 分钟）；返回 `job: null` 表示暂无作业。
4. `ai_jobs_inspect({view:'payload', jobId})` — 返回 `prompt.system` / `prompt.user`（笔记标题+正文）、`outputSchema`、`promptVersion`、`sourceVersion`。页面版本变化时返回 `EXTERNAL_JOB_ERROR`（409 语义），放弃该作业。
5. 用**你自己的模型**按 prompt 生成结构化结果。
6. `ai_submit_job({jobId, outcome:'succeeded', result})` — `result` 形如：

```json
{
  "summary": "笔记摘要，不超过 4000 字",
  "topics": [{"title": "主题名", "summary": "简述", "confidence": 0.8}],
  "claims": ["关键论断 1", "关键论断 2"],
  "tags": ["标签1", "标签2"]
}
```

限制：`topics` ≤ 50（必填，每项 `title` 必填）、`claims` ≤ 100、`tags` ≤ 30。服务端用 Zod 严格校验，失败返回 `VALIDATION_ERROR`，作业状态不变，可修正后重提。

7. 失败时 `ai_submit_job({jobId, outcome:'failed', reason})` 把作业放回 pending。
8. `ai_jobs_inspect({view:'result', jobId})` 可查最近一次提交；`ai_reindex({workspaceId?, limit?})` 为尚无成功结果的笔记补排队。

每个 `(jobId, sourceVersion)` 只保留最后一次结果；作业成功后不可重复提交（409）。

## 结果落到哪里

| 提交字段 | 落库位置 |
| --- | --- |
| `summary` | `page_ai_profiles.summary`（`/api/pages/:id/ai-profile` 与右侧面板读取它），`model='external-agent'`、`prompt_version` |
| `tags` | `page_ai_profiles.tags`，同时派生 `keywords` / `entities` |
| `topics` | `topic_candidates`（`status='candidate'`，`profile.source='external-agent'`）+ `llm_suggestions(type='topic_candidate', risk='medium')`，供用户在 UI 审核提升 |
| `claims` | `agent_job_results.result`（审计）与 suggestion 的 `evidence.claims` |
| 全部结果 | `agent_job_results`（按 jobId + 版本幂等） |

同页同标题的候选是幂等 upsert，重复提交不会产生重复主题/建议。

## REST 等价端点

如果需要 HTTP 直连，REST 与 MCP 调用的是**同一个 service**：`GET /api/agent/jobs`、`POST /api/agent/jobs/claim`、`GET /api/agent/jobs/:id/payload`、`POST /api/agent/jobs/:id/result`、`POST /api/agent/jobs/:id/fail`、`GET /api/agent/jobs/:id/result`、`POST /api/agent/reindex`、`GET /api/agent/mode`。请求带 `Authorization: Bearer <Agent Token>`。

## 约束

- 切回「系统接口」模式后不再产生外部作业，已领取的作业仍可提交。
- 只做文本推理；不要输出任何 embedding 向量。
- 主题是**候选**，不要试图直接创建正式主题。
