# MCP 工具参数速查

端点：`POST <base>/mcp`，JSON-RPC 2.0。先 `initialize`，再 `tools/list`，最后 `tools/call`：
```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"kb_browse","arguments":{"target":"spaces","workspaceId":"<uuid>"}}}
```

`tools/list` 只暴露 27 个规范工具。所有写工具支持可选 `idempotencyKey`（字符串，重试时复用）。所有 id 均为 UUID。旧工具名由服务端透明翻译，**不展示但继续可用**。

## 知识库 · 读（`kb:read`）

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `kb_browse` | `target='workspaces'\|'spaces'\|'tree'`，`workspaceId?`（spaces 必填）/ `spaceId?`（tree 必填） | 工作区 / 空间 / 目录树 |
| `kb_get_page` | `pageId`，`view?:'detail'\|'revisions'`（默认 detail），`includeMarkdown?` | 详情或版本列表（revisions 不拉正文） |
| `kb_search` | 见下方“检索参数” | `{mode,results}`（substring 模式返回 `pages`） |
| `kb_rag_ask` | 检索参数 + `extendedThinking?` | `{answer,citations,sessionId}` |

### 检索参数（`kb_search`）

- `query`：必填，1–1000 字；`mode`：`hybrid`（默认，BM25 + 向量 RRF 融合）/ `fulltext`（全文）/ `semantic`（向量）/ `substring`（标题与正文子串，已按可读空间过滤）。
- `workspaceId`：可选；Token 绑定知识库时以 Token 为准，传其他值会报错。
- `spaceId` / `pageId`：可选，限定空间或单篇笔记；必须属于目标知识库且有读权限。
- `limit`：可选，默认 10，最大 50；`intent`：`current`（默认）/ `historical`（提升归档内容权重）。

优先用 `kb_search(mode:'hybrid')`；需要直接回答并带引用时用 `kb_rag_ask`。语义与 RAG 依赖服务端 embedding / 模型配置；空间禁用 AI 时语义分支自动跳过，RAG 返回 `AI_DISABLED`。

## 知识库 · 写（`kb:write`）

| 工具 | 必填 | 可选 | 说明 |
| --- | --- | --- | --- |
| `kb_create_page` | `spaceId`,`title` | `contentJson`,`blocks`,`markdown`,`parentPageId` | 新建笔记；Markdown 自动转 ProseMirror（含 GFM 表格） |
| `kb_update_page` | `pageId`,`contentVersion` | `title`,`contentJson`,`blocks`,`markdown`,`forceOverwrite` | 乐观锁；富块防误覆盖；冲突时重新 `kb_get_page` |
| `kb_insert_blocks` | `pageId`,`blocks` | `position`,`afterBlockId`,`contentVersion` | 插入富媒体块 |
| `kb_upload_asset` | `pageId`,`fileName`,`mimeType`,`base64` | `idempotencyKey` | 上传附件，返回可嵌入 `src` |
| `kb_manage_page` | `action`,`pageId` | `parentPageId`,`spaceId`,`position`,`revisionId` | `action=move\|archive\|unarchive\|delete\|restore_revision` |
| `kb_manage_space` | `action` | `workspaceId`,`spaceId`,`name` | `action=create\|rename\|archive` |

旧工具名（如 `kb_search_hybrid`、`kb_list_revisions`、`tasks_move`）仍可调用，但不在 `tools/list` 中展示。

## 富媒体块（`kb:write`）

除了文本，Agent 可以在笔记里插入图片、Excalidraw 白板、draw.io 流程图、Mermaid、网页嵌入、公式与音视频附件。**不要手写 ProseMirror JSON 节点**：用高层 `blocks` 描述，服务端负责生成正确节点、分配块 `id`、维护 `contentVersion` 乐观锁。

### 三个入口

| 工具 | 用途 |
| --- | --- |
| `kb_create_page(spaceId, title, markdown)` | 把 Markdown 原文交给服务端转换；标题、列表、代码块、引用和 GFM 表格会成为真正的编辑器节点 |
| `kb_create_page(spaceId, title, blocks)` | 一步创建带富媒体块的笔记（`blocks`、`markdown`、`contentJson` 三选一；不要手写表格 JSON） |
| `kb_insert_blocks(pageId, blocks, position?, afterBlockId?, contentVersion?)` | 往已有笔记插入块，默认追加到文末；内部自动处理乐观锁，通常**不需要**传 `contentVersion` |
| `kb_upload_asset(pageId, fileName, mimeType, base64)` | 上传二进制资源，返回 `src`（`/api/attachments/<id>/download`）与 `attachmentId`；图片与媒体块先用它 |

`position` 为 `"end"`（默认）或 `"start"`；`afterBlockId` 可插到 `kb_get_page` 返回的某个 `attrs.id` 之后。单次最多 50 个块。写工具都支持 `idempotencyKey`。MIME 走服务端白名单，base64 上限约 10MB。

### 块类型速查

| `type` | 参数 | 生成节点 |
| --- | --- | --- |
| `paragraph` | `text` | 段落 |
| `heading` | `text`, `level`(1/2/3) | 标题 |
| `bulletList` | `items: string[]` | 无序列表 |
| `codeBlock` | `code`, `language` | 代码块 |
| `table` | `header: string[]`, `rows: string[][]` | 表格（自动生成表头/单元格节点） |
| `image` | `src`, `alt`, `title`, `width`, `align`(left/center/right) | 图片 |
| `excalidraw` | `elements`, `appState`, `files`, `preview`, `width` | Excalidraw 白板 |
| `drawio` | `xml`(mxGraph XML), `preview`, `width` | draw.io 流程图 |
| `mermaid` | `code` | Mermaid 图 |
| `embed` | `url`(http/https), `title` | iframe 网页嵌入 |
| `mathBlock` | `latex` | KaTeX 公式 |
| `media` | `kind`(video/audio/pdf/file), `src`, `attachmentId`, `fileName`, `mimeType`, `size` | 音视频 / PDF / 文件卡片 |

`src` 只接受 `http(s)://` 或 `/api/attachments/<id>/download`（即 `kb_upload_asset` 的返回值）；`embed.url` 只接受 http(s)。`preview` 额外接受图片 data URL（如 `data:image/svg+xml;base64,...`）。

### 关于预览图（`preview`）

白板和 draw.io 在**非编辑态**靠 `preview` 显示缩略图。没有 preview 时块仍完整保存数据（点「编辑」即可在 Excalidraw / draw.io 中打开），但正文只显示占位提示。因此：

- 能生成 SVG 时，把 SVG 作为 `preview` 一起传入，图形会立刻可见。
- 只有 `elements` / `xml` 时**不要伪造 preview**；让用户点开编辑器渲染一次即可生成持久预览。
- `elements` 必须是合法的 Excalidraw 元素数组；不确定时传 `[]`，由用户在白板里绘制。

### 示例：创建一篇带图片和流程图的笔记

1. `kb_create_page(spaceId, title)` 拿到 `page.id`。
2. 上传图片：
```json
{"name":"kb_upload_asset","arguments":{"pageId":"<id>","fileName":"arch.png","mimeType":"image/png","base64":"<base64>"}}
```
3. 插入块：
```json
{"name":"kb_insert_blocks","arguments":{"pageId":"<id>","blocks":[
  {"type":"heading","text":"架构","level":2},
  {"type":"image","src":"/api/attachments/<attachmentId>/download","alt":"架构图","align":"center"},
  {"type":"drawio","xml":"<mxfile>...</mxfile>","preview":"data:image/svg+xml;base64,..."},
  {"type":"mermaid","code":"graph TD\n A-->B"},
  {"type":"excalidraw","elements":[],"preview":""}
]}}
```
返回 `{ inserted, index, contentVersion, blockIds }`；`blockIds` 可用于后续 `afterBlockId` 定位。

## 任务（`tasks:read` / `tasks:write`）

| 工具 | Scope | 必填 | 可选 | 说明 |
| --- | --- | --- | --- | --- |
| `tasks_list` | tasks:read | — | `view:'list'\|'calendar'`,`workspaceId`,`status`,`projectId`,`from`,`to`,`limit` | calendar 视图需 from/to；状态枚举见下 |
| `tasks_get` | tasks:read | `taskId` | `includeContext?` | true 时聚合项目/空间与关联笔记 Markdown |
| `projects_get` | tasks:read | — | `projectId?`,`workspaceId?` | 不传 projectId 返回项目列表 |
| `calendar_get_feed_url` | calendar:read | — | `workspaceId?` | 返回 `{caldavUrl,icsUrl,hint}` |
| `tasks_create` | tasks:write | `title` | 全部 GTD/排期/循环/依赖字段 | 新建任务 |
| `tasks_update` | tasks:write | `id` | 全部任务字段 | 更新与移动合并（含 projectId 跨库校验） |
| `tasks_manage` | tasks:write | `action`,`taskId` | `pageId`,`relationType`,`idempotencyKey` | `action=complete\|delete\|link_page\|unlink_page` |
| `tasks_submit_output` | tasks:write | `taskId`,`title` | `blocks`,`markdown`,`spaceId`,`markDone` | 创建产出笔记并异步触发知识更新 |

时间均为 ISO 8601 字符串。`projectId` 必须属于当前知识库，否则服务端返回错误。

## 错误语义

| 错误文本 | 处理 |
| --- | --- |
| `Version conflict` | 重新 `kb_get_page` 取新 `contentVersion` 再更新 |
| `Token lacks scope xxx` | 让用户在全局设置补权限 |
| `Token is not allowed to access this workspace` | Token 绑定了别的知识库，换 Token |
| `Forbidden` | 当前用户对该对象无权限 |
| `projectId does not belong to this workspace` | 先 `projects_get` 取合法 id |


## 通用约定（所有工具）

### idempotencyKey

- 所有写工具接受可选 `idempotencyKey`（≤120 字符）。
- 服务端**只在工具成功返回后**缓存 `(tokenId, key) → 结果`；**失败 / 参数校验错误不占用 key**，可以修正参数后用同一个 key 重试。
- 相同 key 重试返回**首次结果**（同一个实体 id），不会重复创建。key 作用域是当前 Agent Token，换 Token 不共享。

### 结构化错误

`tools/call` 失败时 `result.isError=true`，`content[0].text` 是 JSON：`{code, message, retryable, hint, traceId}`。

| code | retryable | 处理 |
| --- | --- | --- |
| `VALIDATION_ERROR` | false | 按 `tools/list` 的 `inputSchema` 修正参数，勿重试相同请求 |
| `DB_TYPE_MISMATCH` | false | 服务端 SQL 类型缺陷，勿重试参数，报 traceId 给服务端维护者 |
| `FK_VIOLATION` | false | 引用的对象不存在或不属于当前知识库 |
| `FORBIDDEN` | false | 补齐 Token scope / 换绑定正确知识库的 Token |
| `NOT_FOUND` | false | 确认 id |
| `VERSION_CONFLICT` | true | 重新读取对象取最新 `contentVersion` 后重试 |
| `INTERNAL_ERROR` | true | 可有限重试，附 traceId |

### 服务发现

- `GET /api/routes` 返回全部 REST 路径清单（无需认证）。
- `initialize` 的 `capabilities.experimental.zhipane`、`tools/list` 的 `_meta` 提供 `version` / `toolCount` / `capabilities`。
- **不存在的路径**：`/api/events`、`/api/calendar`、`/api/assets`、`/api/uploads`。日程是「带时间的任务」；日历用 `calendar_get_feed_url` 返回的 `/caldav/...`；附件用 `/api/attachments/...`，MCP 侧请用 `kb_upload_asset`（multipart 上传是浏览器专用）。

### 任务字段（与 REST 共用 service）

`tasks_create` / `tasks_update` 支持全部字段并返回 **camelCase 完整实体**（含 `workspaceId` / `projectId`），与 `POST|PATCH /api/tasks` 行为一致；`tasks_move` 已并入 `tasks_update`。

- `status` 枚举：`inbox`（默认）、`today`、`next`、`waiting`、`someday`、`done`、`scheduled`、`cancelled`（已取消，不计入完成率）
- `priority` 枚举：`none`（默认）、`low`、`medium`、`high`
- `recurrenceUnit` 枚举：`day` / `week` / `month` / `year`
- 时间统一 ISO 8601 UTC，例如 `2026-11-06T09:00:00.000Z`
- 其余字段：`notes`、`spaceId`、`projectId`、`dueDate`、`startDate`、`endDate`、`position`、`recurrenceInterval`、`recurrenceEndDate`、`progress`、`estimatedDuration`、`context`、`tags`、`dependencies`、`isAllDay`、`parentTaskId`、`completedAt`（仅 update）
- 不传 `workspaceId` 时落在 Token 绑定的知识库，否则用户最早加入的知识库；返回的 `workspaceId` 会回显实际落库位置。
- `tasks_update` 只修改传入字段，**不会**重置未传的 `status` / `priority`。


### dryRun（T4）

任何工具都可以加 `dryRun: true`：服务端只做**参数校验**并返回 `{dryRun:true, tool, validated, note}`，**不执行写操作、不产生实体、不占用 idempotencyKey**。适合在批量写入前预检参数。

### 正文大小上限（N2）

`contentJson` 上限 **8 MiB**，REST（`POST /api/pages`、`PUT /api/pages/:id`）与 MCP（`kb_create_page`、`kb_update_page`、`kb_insert_blocks`）共用同一限制。超限返回 `PAYLOAD_TOO_LARGE`（`retryable:false`）/ REST `413`，错误信息含实际上限值。大量表格不要手写 ProseMirror JSON（结构开销极大），优先用 `markdown` 参数或 `table` 块；仍超限才拆分笔记，不要重试相同 payload。

### 版本历史与回滚（N2）

`kb_update_page` 每次成功更新会生成一条 `page_revisions`。用 `kb_get_page(view:'revisions')` 取 `revisionId` 与 `contentVersion`，再用 `kb_manage_page(action:'restore_revision')` 回滚；回滚本身也会留下一条历史版本。


## 外部 AI 作业（ai:claim / ai:submit）

仅 `external` 模式产生作业。完整工作流见 `references/ai-pipeline.md`。4 个规范工具：

| 工具 | scope | 参数与说明 |
| --- | --- | --- |
| `ai_jobs_inspect` | ai:claim | `view=mode\|list\|payload\|result`；后两者需 `jobId`。4 个纯查询合一 |
| `ai_claim_job` | ai:claim | 默认认领一个作业（10 分钟租约，`idempotencyKey`）；`action=heartbeat` + `jobId` 续租 |
| `ai_submit_job` | ai:submit | `jobId` + `outcome=succeeded\|failed`；成功需 `result`，失败可带 `reason` |
| `ai_reindex` | ai:claim | 可选 `workspaceId` / `limit` / `force`，批量补排作业 |

`result` 的 `topics` 必填、≤50，每项 `title` 必填；`claims` ≤100，`tags` ≤30，`summary` ≤4000 字。结构化错误码 `EXTERNAL_JOB_ERROR` 表示作业状态/版本问题（不可重试相同参数）。旧工具名（如 `ai_submit_result`、`ai_get_job_payload`）仍可调用但不展示。

## LLM Wiki 外脑（kb:read / kb:write / ai:submit）

| 工具 | scope | 说明 |
| --- | --- | --- |
| `wiki_search_topics` | kb:read | 渐进式阅读第一跳，含 cursor 与冲突标记 |
| `wiki_read` | kb:read | `target=topic\|evidence`；合并原读取主题与证据工具 |
| `wiki_status` | kb:read | `view=job\|lint`；查整理任务进度或 Wiki 质量问题 |
| `wiki_ingest` | kb:write | 提交页面到整理流水线 |
| `wiki_writeback` | ai:submit | 把结论写回 Wiki |
