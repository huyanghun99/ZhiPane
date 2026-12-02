# ZhiPane R4 产品评审任务书（交给执行 AI 的唯一依据）

> 评审方式：产品 / 交互 / 前端架构 / GTD 专家 / 知识管理专家 / 后端架构 六角色联合评审。
> 范围：`apps/web`、`apps/server`、`packages/*`、文档与运维脚本。安全加固本轮**只列清单、不实施**。
> 状态标记：`✅已核实` = 主评审已读代码或实测确认；`✅已复核` = 静态分析发现后已由独立复核 Agent 逐条确认（见 §9）；`⚠️待核实` = 尚未复核，**执行前必须先复现**，复现不了须在提交说明写"未复现，跳过"，不得凭猜测修改。
> 复核已于 2026-12-01 完成，全部 `⚠️` 条目的结论见文末 §9；被判"未复现/理论风险"的条目已从执行范围降级或删除，禁止按旧描述修改代码。
>
> 本文件取代以往各轮任务书作为唯一执行依据。plan.md / plan1.md 留档，不再执行。

---

## 0. 一页纸结论（各角色一句话）

| 角色 | 结论 |
|---|---|
| 产品 | 三模块宣称"一体化"，但任务/导航在后端绑定"最早创建的工作区"、任务无 `page_id`、书签与笔记互不连通，一体化的地基没有打牢。 |
| 交互 | 顶栏、侧栏、弹窗、按钮、状态文案三套体系并存；⌘K 在任务/导航模块几乎是空壳；404 页是死胡同。 |
| 前端架构 | `ShellLayout.tsx` 666 行塞了 15 类职责；路由解析散落三处；两个同名 `RightPanel`；大量死代码与硬编码色值。 |
| GTD 专家 | 循环任务是前端假实现（编辑即删光重建）、"今日"永不滚动、无逾期、无取消态、dueDate 有字段无 UI。 |
| 知识管理专家 | README 承诺的"双向链接/反向链接"全仓库没有实现；删除页面进不了回收站且子页面失踪；保存期间继续打字会丢字。 |
| 后端架构 | Hono 路由顺序遮蔽两个端点；导出接口挂错前缀全 404；软删页面仍可被搜到；备份表清单严重滞后。 |

**最该先修的四件事**：导出全 404 → 自动保存丢字 → 循环任务假实现 → 任务/导航绑定错工作区。

---

## 1. 全局约束（每条任务都必须遵守）

1. **只改任务书"涉及文件"白名单里的文件**。不新增文件/目录/API 模块，除非任务明确要求。禁止"顺手改"设计决策（品牌色、信息架构）。
2. 遵守 `docs/AGENTS.md`：route → service → repository；不使用原生 `alert`/`confirm`；异步操作必须有 Loading/Success/Error/Undo；保存失败保留本地草稿；版本冲突提供恢复界面；新功能必须加测试。
3. 颜色/间距/字号/圆角一律用 `styles/tokens.css` 变量，禁止硬编码色值；新增类优先复用既有类。
4. 不引入新依赖；图标继续用 lucide-react。
5. 每个任务一个 commit，格式 `fix(r4): P0-1 修正导出路径为 /api/io/export`。
6. 提交说明必须**逐条**对照验收标准写验证结果（例：`R4-P0-3 ✅ 看板 7 列均有卡片`），不允许只写"已完成"。无法运行环境时必须写明"未验证"及原因。
7. 每个任务完成后运行 `pnpm --filter @zhipane/web build` 或 `pnpm --filter @zhipane/server test`（按改动范围）；全量在阶段末跑 `pnpm typecheck && pnpm lint && pnpm test && pnpm build`。
8. **开始执行前**：当前工作区有 58 个已修改文件 + 若干未跟踪文件，必须先让用户提交或 stash，避免本轮 diff 与在途改动混淆。
9. **修 bug 与做功能分离**：P0/P1/P2 不引入新 UX；P3 每个 epic 单独评审后再动。
10. 数据库结构变更只允许 P0/P1 里明确列出的（`0032` 起递增迁移号）；不得借机重构核心模型。

---

## 2. P0 — 硬伤 / 逻辑断层

### R4-P0-1【P0·全功能不可用】Markdown 导出全部 404 ✅已核实

**问题**：知识库侧栏与编辑器里的"导出 Markdown"点击后永远失败。
**根因**：前端 `apps/web/src/features/shell/KnowledgeSidebar.tsx:124,187`、`features/notes/PageEditor.tsx:243` 调 `/api/export/page/:id`、`/api/export/space/:id`；后端 `app.ts:101` 只挂 `/api/io`，路由在 `routes/import-export.ts:55,64`；后端测试 `tests/app.test.ts:270-282` 用的也是 `/api/io/export`。
**涉及文件**：`apps/web/src/features/shell/KnowledgeSidebar.tsx`、`apps/web/src/features/notes/PageEditor.tsx`
**修改指引**：三处 URL 前缀改为 `/api/io/export/...`。**不要动后端**。
**验收标准**：
- [ ] 页面编辑器与侧栏两个导出入口均返回 markdown 文件（浏览器下载或 toast 成功）。
- [ ] `grep -rn "/api/export" apps/web/src` 无结果。
**需新增测试**：无（后端已有覆盖）。

---

### R4-P0-2【P0·端点 500】Hono 静态路由被 `/:id` 遮蔽 ✅已核实

**问题**：`GET /api/tasks/focus`、`GET /api/jobs/metrics` 被当作 id 查询，uuid 非法 → 500 / 404。
**根因**：`routes/tasks.ts:119 GET /:id` 注册在 `:211 GET /focus` 之前；`routes/jobs.ts:15 GET /:id` 注册在 `:40 GET /metrics` 之前。已用项目实际 Hono 4.6 验证：`/focus => ID:focus`。
> 纠正：`/projects` 在 `tasks.ts:31` 先于 `/:id` 注册，**正常**，不要改。
**涉及文件**：`apps/server/src/routes/tasks.ts`、`apps/server/src/routes/jobs.ts`、`apps/server/src/tests/app.test.ts`
**修改指引**：把两个静态路由整体移到 `/:id` 之前（参照 `routes/pages.ts:34-36` 的注释）。
**验收标准**：
- [ ] `GET /api/tasks/focus` 返回 `{ sessions: [...] }`（非 500）。
- [ ] `GET /api/jobs/metrics` 返回 `{ metrics: {...} }`（非 404）。
- [ ] `GET /api/tasks/projects` 仍正常（防止误改）。
**需新增测试**：`tests/app.test.ts` 增加三条路由顺序断言。

---

### R4-P0-3【P0·请求放大/历史丢失】循环任务是前端假实现 ✅已核实

**问题**：
- 设置循环后只在编辑时一次性预生成序列；"完成后自动生成下一实例"的提示是假的。
- 改标题会删光并重建所有实例，已完成的实例被复活、历史丢失。
- 每敲一个字触发 1 PATCH + N DELETE + N POST。
- `recurrenceInterval` 被忽略，"每 3 天"实际是"每天"。

**根因**：
`TasksView.tsx:114-147`（删光重建）、`dateUtils.ts:165-169`（固定步长）、`RightPanel.tsx:227,268`（写入 interval、假提示、无防抖 `:185,365`）、`task-write.service.ts:136-164`（后端无派生逻辑）、`schema.ts:774-777`（注释承诺但无实现）。

**涉及文件**：`apps/server/src/services/task-write.service.ts`、`packages/db/src/schema.ts`（仅注释）、`apps/web/src/features/tasks/TasksView.tsx`、`apps/web/src/features/tasks/dateUtils.ts`、`apps/web/src/features/tasks/components/RightPanel.tsx`、`apps/server/src/tests/`

**修改指引**：
1. 后端 `buildTaskUpdate` 在 `status → done && recurrenceUnit` 时，按 `recurrenceInterval`（缺省 1）在事务中派生一条新实例（继承标题/项目/标签/context，`parentTaskId = 原任务 id`，`status = scheduled`，`startDate` 按 unit 前进，`recurrenceEndDate` 为新终点）；无 `recurrenceEndDate` 时滚动生成 1 条。`completedAt` 留在旧实例上。
2. 前端删除 `TasksView.tsx:114-147` 的整套重建分支，统一走 `updateTaskMut.mutate`。
3. `dateUtils.ts` 的 `generateRecurrenceSeries` 按 `recurrenceInterval` 步长；若前端不再调用则保留函数并修正供后端参考，或移到 shared。
4. `RightPanel.tsx` 的标题/备注改为 `onBlur` 提交或 300ms 防抖；提示文案改为"完成当前任务后自动生成下一实例"（与真实行为一致）。
5. `ShellLayout.tsx:375-378` 侧栏勾选完成改走同一个 mutation 入口（若改动超出白名单，单独列为 P0-3b）。

**验收标准**：
- [ ] 建一条"每周、每 2 周"的循环任务，完成后 1 秒内出现下一个实例，间隔 14 天。
- [ ] 编辑循环任务标题：不产生 DELETE/POST 请求，已有实例状态不变。
- [ ] 完成第 1 个实例后再完成第 2 个，两个实例都保留 `completedAt`。
- [ ] 快速捕获创建的循环任务完成时不报错。
**需新增测试**：`task-write.service` 的完成即派生单测（含 interval=2、无 endDate 两场景）。

---

### R4-P0-4【P0·数据丢失】自动保存覆盖保存期间的新输入 ✅已核实

**问题**：保存请求发出后继续打字，中文草稿被服务器旧内容覆盖且 dirty 被清掉，切页即丢失；冲突弹窗两侧显示同一份服务器文本；"稍后处理"后不再保存。
**根因**：`PageEditor.tsx:185-189`（onSuccess 无条件 `saveDraft(res.page)` + `setDirty(false)`）、`:498`（onChange 只写 docRef 不写 doc）、`:203-210`（依赖 dirty 翻转）、`:216-218`（beforeunload 普通 fetch 无 keepalive；`api.ts:16`）、`:506`（myText 用缓存服务器文本）、`:511`（稍后处理只关弹窗）。
**涉及文件**：`apps/web/src/features/notes/PageEditor.tsx`、`apps/web/src/api.ts`
**修改指引**：
1. onSuccess 前比较"当前 docRef 与发出请求时的快照"：若用户在保存期间继续输入，保留 dirty=true 且不覆盖草稿，触发下一轮保存；否则才 clear dirty 并写草稿。
2. onChange 同时更新 doc state（或 ref + state 双写），确保 localStorage 草稿 800ms 镜像在任何输入下都生效。
3. `beforeunload` 的 flush 使用 `keepalive: true`（`api.ts` 增加可选参数，不改变其它调用方）。
4. `ConflictModal` 的 `myText` 传本地未保存文本（`docRef` 转 markdown 或直接展示本地标题+文本）；"稍后处理"把状态回 `idle` 且保留 dirty 让自动保存可重试；保存失败同样允许重试。
**验收标准**：
- [ ] 输入后立即点"立即同步"，同步返回前继续打字；等待保存完成后刷新页面，最后打的字仍在。
- [ ] 制造版本冲突（两个标签页编辑同一页），冲突弹窗左右两侧内容不同。
- [ ] 冲突选"稍后处理"后继续输入，仍能触发下一次自动保存成功。
- [ ] 关闭标签页时正在保存的请求不被浏览器取消（Network 面板观察）。
**需新增测试**：纯前端交互逻辑可抽 `shouldKeepDirty(snapshot, current)` 做单测。

---

### R4-P0-5【P0·数据不可恢复】删除页面无回收站、子页面失踪 ✅部分核实

**问题**：软删页面在树和归档中都消失且无恢复入口；删除父页面后子页面挂在已删父下，从树中彻底消失；软删页面仍可被搜索与 RAG 引用。
**根因**：`page.repository.ts:113-115`（只改单条 status）、`page.service.ts:238-259`（从 root 递归建树）、`routes/pages.ts:36-76`（只有 archived）、`useDeletePage.ts:32-38,52`（乐观整棵剪掉 + 延迟 DELETE）、`search.service.ts:126-162`（不 JOIN pages.status）。
**涉及文件**：`apps/server/src/routes/pages.ts`、`apps/server/src/repositories/page.repository.ts`、`apps/server/src/services/search.service.ts`、`apps/web/src/features/notes/useDeletePage.ts`、`apps/web/src/features/shell/ArchiveCenter.tsx`、`apps/server/src/tests/app.test.ts`
**修改指引**：
1. 后端新增 `GET /api/pages/deleted`（**必须注册在 `GET /:pageId` 前**）、`POST /api/pages/:id/restore`、`POST /api/pages/:id/purge`，均校验 workspace/space 成员；restore 级联恢复后代，purge 级联永久删除并清 chunk。
2. `softDelete` 时把后代一起置 `deleted`（保持父子一致），恢复时一起恢复。
3. `search.service.ts` 查询 JOIN `pages` 并过滤 `status='normal'`（归档/删除均不出现在搜索结果；若产品需要归档可搜，至少排除 `deleted`）。
4. 前端 `ArchiveCenter` 增加第 4 个 tab「回收站」，列表展示 deleted 页 + 恢复/永久删除按钮（应用内确认，不用原生 confirm）。
5. `useDeletePage` 的乐观更新只移除被删节点及其子树，与后端级联语义一致。
**验收标准**：
- [ ] 删除一个含 3 层子页的页面：树中整棵消失，回收站显示 4 条，恢复后整棵回来。
- [ ] 删除的页面在全文搜索和 AI 问答引用中不再出现。
- [ ] 永久删除后回收站与数据库均无该记录。
- [ ] `/api/pages/deleted` 未落入 `/:pageId`（非 500）。
**需新增测试**：`app.test.ts` deleted 列表/restore/purge 的集成测试。

---

### R4-P0-6【P0·一体化地基】任务/导航绑定"最早创建的工作区"，与界面选择无关 ✅已核实

**问题**：多知识库用户在 B 知识库点任务/导航，实际读写的是 A 知识库的数据，界面无任何提示。
**根因**：`routes/nav.ts:13-23` `orderBy(workspaces.createdAt).limit(1)`；`routes/tasks.ts:16-19` 同样调 `getPrimaryWorkspaceId`；前端 `ShellLayout.tsx:412` 传了 `workspace ?? workspaces[0]` 但 `NavView` 的 `listNav()` 不传 workspaceId；tasks api 同理。
**涉及文件**：`apps/server/src/routes/tasks.ts`、`apps/server/src/routes/nav.ts`、`apps/server/src/services/task-write.service.ts`、`apps/web/src/api.ts`、`apps/web/src/features/tasks/api.ts`、`apps/web/src/features/nav/api.ts`、`apps/web/src/features/shell/ShellLayout.tsx`、`apps/web/src/features/shell/TopBar.tsx`、`apps/web/src/features/shell/useShellContext.ts`
**修改指引**：
1. 服务端所有 tasks/nav 端点从 `?workspaceId=`（GET）或 body `workspaceId`（POST/PATCH）取目标工作区，用 `canViewWorkspace` 校验；不再调用 `getPrimaryWorkspaceId`。保留该 helper 供 MCP 等无前端上下文场景使用。
2. `apps/web/src/api.ts` 的任务/导航请求统一注入当前 workspaceId；前端所有相关调用方补参。
3. tasks 模块 TopBar 也渲染知识库选择器（kb 模块已有，`TopBar.tsx:115-150`），切换时同步更新 task queryKey 并使缓存失效。
4. `useShellContext.ts:42,116,124` 新增 `CONTEXTLESS_ROUTES = ['/tasks','/nav','/archive','/settings','/search']`，`parsePath` / `isCtxlessRoute` / `activeRouteFromPath` 共用；`/search` 只需 workspace。
**验收标准**：
- [ ] 建两个工作区 A/B，在 B 下创建任务与书签，切到 A 再看：A 中没有这些新数据；切回 B 仍在。
- [ ] tasks 模块顶栏可切换知识库，切换后任务列表随之变化。
- [ ] 直接访问 `/search` 不再出现"空间不存在或无权访问"。
- [ ] `/nav` 与 `/tasks` 的多工作区行为一致。
**需新增测试**：服务端"传 B 的 workspaceId 却只属于 A 的成员返回 403"的用例。

---

### R4-P0-7【P0·配置失控】搜索引擎越存越多且无法切换 ✅已复核

**复现步骤**：导航页 → 搜索引擎设置 → 连续保存两次 → 弹窗"当前可用"出现两条记录，无法删除或设默认。
**根因**：`NavView.tsx:338` 保存不传 id 且恒 `isDefault:true`；`nav.ts:214-218` 无 id 即 insert，无 DELETE 端点；`engines` 数组除默认项外未使用。
**涉及文件**：`apps/server/src/routes/nav.ts`、`apps/web/src/features/nav/NavView.tsx`、`apps/web/src/features/nav/api.ts`
**修改指引**：后端补 `PATCH /api/nav/search-engines/:id`（改名/URL/默认）、`DELETE /api/nav/search-engines/:id`；设默认时在同一事务里把其它行 `isDefault=false`。前端引擎弹窗列出引擎并支持编辑/删除/设默认，外搜时用当前默认引擎。
**验收标准**：
- [ ] 改默认引擎后，导航页回车外搜使用新引擎。
- [ ] 删除引擎后记录数减少，重进设置不再出现。
- [ ] 重复保存同一引擎不会新增行。
**需新增测试**：后端引擎 CRUD 路由测试。

---

### R4-P0-8【P0·隐私串台】首页"最近问答"跨工作区且点击不恢复会话 ✅已核实

**问题**：在 Space X 首页看到 Space Y（甚至别的知识库）的问答；点击某条问答只跳到空白问答页。
**根因**：`HomeView.tsx:66-69` queryKey `['rag-sessions']`、`rag.ts:97-101` 只按 userId；`HomeView.tsx:187` 只 `onNavigate('ask')`。
**涉及文件**：`apps/server/src/routes/rag.ts`、`apps/web/src/features/home/HomeView.tsx`、`apps/web/src/features/ask/AskView.tsx`、`apps/web/src/api.ts`
**修改指引**：`/api/rag/sessions` 支持 `spaceId` / `workspaceId` 查询参数并校验成员；首页 queryKey 带上作用域，取数带参；点击历史问答时通过 URL query 传 `sessionId`，AskView 读取并调用已有 `/api/rag/sessions/:id` 恢复消息（若后端 session 不存消息则 P3 再补，本轮至少显示会话存在且不空白）。
**验收标准**：
- [ ] Space A 首页只显示 A 的问答；切到 Space B 列表随之变化。
- [ ] 点击历史问答进入的页面显示该会话内容/标题，而非空白新对话。
**需新增测试**：后端 sessions 按 spaceId 过滤的用例。

---

### R4-P0-9【P0·违背用户控制】Wiki 低风险建议被无条件自动采纳 ✅已核实

**问题**：所有 low 风险建议无条件采纳，toast 一律"已自动添加标签"（topic 提案也这么写）；右侧面板的"自动应用低风险标签"开关无效；"批量接受低风险"按钮形同虚设。
**根因**：`WikiView.tsx:259-271`、`:487-489`；`RightPanel.tsx:178-185`。
**涉及文件**：`apps/web/src/features/wiki/WikiView.tsx`、`apps/web/src/features/shell/RightPanel.tsx`
**修改指引**：
1. 自动采纳前读取开关（统一从 `RightPanel` 写入的同一 localStorage key 或 context），关闭时不自动采纳。
2. toast 根据 `s.type` 显示正确文案（topic_proposal → "已采纳新主题"，其余 → "已添加标签"）。
3. 删除或禁用"批量接受低风险"按钮（若已全部自动采纳则按钮无意义）。
4. `WikiView.tsx:432-434` 的"全部标记已处理"改文案或行为：真实标记为 snoozed，不调用 `process-now`。
**验收标准**：
- [ ] 关闭开关后低风险建议仍显示待处理，需手动采纳。
- [ ] topic 提案的 toast 文案正确。
- [ ] 点"全部标记已处理"不发 `/api/wiki/process-now` 请求。
**需新增测试**：无（前端逻辑）。

---

### R4-P0-10【P0·壳层断线】路由上下文与交互的一组小故障 ✅已复核

**问题与根因**（复核结果见 §9；仅保留已复现项）：
1. `ShellLayout.tsx:117-123`：`workspaces` 永远是数组 → 每次刷新都 POST `/api/workspaces/provision-default` ✅已核实。修法：`useShellContext` 暴露 `workspacesLoaded`，未加载时不触发。
2. `App.tsx:26-29`：分享页先判未登录 → 访客被挡在登录页 ✅已核实。修法：先判 `shareMatch` 再判 `me`。
3. `ShellLayout.tsx:506-515` + `TopBar.tsx:80`：位置记忆恢复前不校验 URL；删知识库后回跳到已删 URL ✅已复核。修法：恢复前用 `parsePath` + 当前 spaces 校验，无效则走默认。
4. `ShellLayout.tsx:590,283-288` + `KbToolbar.tsx:143`：在问答/整理/关系图里切换空间被踢回首页 ✅已复核。修法：`navigate(routeToUrl(activeRoute, workspace.id, newSpace.id))`。
5. `ShellLayout.tsx:218` ⌘N 浏览器保留键；`ShortcutsHelp.tsx:29` 说"点击面包屑回到首页"但 `KbToolbar.tsx:135` 点开的是下拉 ✅已复核。修法：改为 ⌘⇧N，并修正帮助文案。
6. ~~`Dialog.tsx` 单一 pending 槽位导致 Promise 永挂~~ **从执行范围删除**：单槽位属实但无嵌套调用链（理论风险），本轮不修。
7. `Onboarding.tsx:24,18` 点遮罩即永久关闭 ✅已复核。修法：遮罩点击不关闭，加 Esc 关闭与焦点陷阱。
8. `ArchiveCenter.tsx:40,153,67-76,230,249` 顶部知识库下拉只影响前两个 tab ✅已复核。修法：统一用 `scopeWsId` 解析各 tab 的 space。
9. `ShellLayout.tsx:602-608` 知识库 RightPanel 未加 `key={pageId}` → 问答跨页残留 ✅已复核。修法：加 key。
10. `ShellLayout.tsx:240-243` document.title 只在 page 路由更新 ✅。修法：按 moduleKey/route 设置。
11. `useShellContext.ts:99-111` 深链按 spaceId 串行请求每个 workspace 的 `/api/spaces` ✅已复核。修法：`Promise.all`。

**涉及文件**：`ShellLayout.tsx`、`TopBar.tsx`、`useShellContext.ts`、`App.tsx`、`ShortcutsHelp.tsx`、`KbToolbar.tsx`、`Onboarding.tsx`、`ArchiveCenter.tsx`。
**验收标准**：逐条对应上述保留项（第 6 条除外），执行 AI 必须逐条写验证结果或"未验证"。
**需新增测试**：无。

---

### R4-P0-11【P0·后端数据一致性】一组已定位的后端硬伤 ✅已复核

复核结论见 §9。**第 2 条已删除（未复现）**；第 1/8/13 条表述已按复核修正：
1. `page.service.ts:143-149` 对比 `:58-64`、`:254-259`：move 分支无同 space / 非自身后代校验（createPage 才有）；形成环的节点会从树中**消失**（不是栈溢出）。补：同 space + 非自身后代校验。
2. ~~`/duplicate` zod default 重置状态~~ **从执行范围删除**：项目 zod 3.24.1 下 `.partial()` 遇 undefined 直接返回 undefined，不注入内层 default；前端也不总传 status。代码里那条"会注入 default"的注释本身才是误导（可在 P2 顺手删注释）。
3. `task-write.service.ts:175-177` 列表 `limit(100)` 且前端当全量 ✅已复核。先在 UI 显示"还有更多未加载"（P3 再做分页）。
4. `TasksView.tsx:256,260,262` 月视图翻页 ±30 天但标签为年月 ✅已复核。改为真实的 addMonths。
5. `KanbanView.tsx:65` 拖出 done 不重置 progress → 甘特仍显示 100% ✅已复核。与 `TasksView.tsx:163-167` 对齐。
6. `CalendarView.tsx:111-118,160-163` 拖拽缩放越过 24:00；像素/比例混算 ✅已复核。补上限并统一坐标。
7. `nav.ts:260` 导入分组 position 从 0 重计 ✅。改为从现有最大 position+1 开始。
8. `ImportModal.tsx:23,38` invalidate 错误 queryKey（真实 key 见 `HomeView.tsx:55`）；占位符提"文件名"但无 file input ✅已复核。修 key；本轮只删误导文案。
9. `GraphView.tsx:202,230,307` 拖拽坐标跳动且松手触发导航 ✅已复核；`:178` 的 6 秒 refetch 只重启动画（坐标存 ref 不归零）**降级为可选**，本轮不强制去掉。
10. `routes/pages.ts:151-153` 用户手工标签被 `job-runner.ts:183-205` 覆盖 ✅已复核。补：heuristic 结果不得覆盖用户显式写入的 tags。
11. `backup.service.ts:10-18` 备份仅 7 张表，缺 tasks/projects/focusSessions/nav 三表/app_settings/wiki_domains/page_ai_profiles/llm_suggestions/agent_tokens/jobs 等 ✅已复核（数据灾难级）。补齐（隔离问题留 P4）。
12. `routes/caldav.ts:192-242`、`:241` 写入绕过 task-write，非 COMPLETED 一律 inbox，DELETE 硬删 ✅已复核（行号已修正）。改为与 REST 共用 service。
13. `external-ai-jobs.service.ts:184-186,163-164,460-470` 409 后 job 卡在 **running**（非 pending）反复 409；failExternalJob 无 attempts 上限→无限循环；claim 的 RETURNING 缺 `locked_by/locked_at/attempts` 而 DTO 会读它们 ✅已复核。修法：409 时按版本冲突标记失败或重置为可重排状态；attempts 封顶（建议 5）并加退避（参照 `job-runner.ts:427-431`）；claim RETURNING 补齐字段。`llm-wiki.ts:702,705,711-718` bulk-accept 先提交 accepted 再吞掉 promote 失败 ✅已复核。修法：事务化或失败时回滚 suggestion 状态，使候选可重试。
14. `SettingsView.tsx:251` 自动整理时间只给 2-5，后端接受 0-23 ✅已复核；改为完整小时下拉。
15. **新增（复核发现）**：`packages/shared/src/schemas.ts:27,98,137,154` 无任务相关 schema，前端 `api.ts` 手写类型与后端 zod 双份定义有漂移风险。本轮不修，登记到 P3-8 一并处理。
16. **核对通过**：schema.ts 与 migrations 0025~0031 在 status 枚举/dueDate/recurrence/nav 三表/app_settings/wiki_domains 上一致，**不要改数据库模型**。

**涉及文件**：上述各文件（逐条白名单同原文）。
**验收标准**：逐条写复现结果 + 修复验证；涉及数据库的必须写清迁移号。
**需新增测试**：各条至少一条回归测试或明确写"无"。

---

## 3. P1 — 体验缺口

### R4-P1-1【P1·⌘K 不是全局入口】统一命令面板与搜索 ✅已核实

**根因**：`CommandPalette.tsx:99-126` 只有 5 条 kb 命令、只搜页面标题/正文；`ShellLayout.tsx:386-390,639-640` 在 tasks/nav 模块下 tree 为空、workspaceId 为空 → 面板几乎空白；"在全部笔记中搜索"跳 `/search` 后 P0-6 修复前会 AccessDenied。
**涉及文件**：`apps/web/src/components/CommandPalette.tsx`、`apps/web/src/features/shell/ShellLayout.tsx`、`apps/web/src/features/search/SearchView.tsx`、`apps/web/src/api.ts`
**修改指引**：
1. 命令补齐：打开任务/导航/归档/设置/关系图/新建任务/新建笔记/切换主题。
2. 搜索结果分组：页面（现有）、任务（`/api/tasks?search=` 或本地过滤已加载列表）、书签（`/api/nav`）、Space；每组最多 5 条。
3. 在 tasks/nav 模块下也能搜：workspaceId 从壳层始终传入，tree 缺省时仍可执行命令。
4. `SearchView.tsx:87` key 改为 `r.id`（片段 id）；topic 片段无 pageId 时渲染为非按钮的纯文本行。
**验收标准**：
- [ ] 在三个模块下 ⌘K 均能看到 8+ 条命令并可执行跳转。
- [ ] 输入任务标题能搜到任务并跳到该任务。
- [ ] 同页多命中片段无 React key 警告；topic 结果不可点击时有明确样式。
**需新增测试**：命令过滤函数的单测。

---

### R4-P1-2【P1·GTD 语义缺失】截止日期、逾期、取消态、今日计数 ✅部分核实

**根因**：schema 有 `dueDate` 但 RightPanel/TaskCard 无 UI；`status='today'` 静态无滚动；无取消态；`TasksSidebar.tsx:92` 今日计数只数 today；RightPanel `:328-338` 只有 time 无 date。
**涉及文件**：`apps/web/src/features/tasks/components/RightPanel.tsx`、`components/TaskCard.tsx`、`components/TasksSidebar.tsx`、`features/tasks/api.ts`、`apps/web/src/features/tasks/TasksView.tsx`、`packages/db/src/schema.ts`、`apps/server/src/db/migrations/0032_*.sql`、`apps/server/src/routes/tasks.ts`
**修改指引**：
1. 新增 `status='cancelled'`（迁移 0032，DB enum + zod + 前端类型 + GTD_COLUMNS 同步；看板不加列，列表/甘特可筛选）。
2. RightPanel 补 `dueDate` 日期输入（与现有时间合并为 datetime-local）、开始日期；TaskCard 显示优先级色点与截止日期，逾期红色。
3. 侧栏"今日"计数 = `today ∪ (scheduled 且 startDate 为今日) ∪ (dueDate < 今日且未完成)`；新增"逾期"过滤器（前端计算，不改 DB）。
4. "今日"跨天滚动：本轮先在前端加载时把 `status=today && startDate < 今日` 的任务标记为逾期并提示（不改数据库）；服务端定时滚动留 P3。
5. 取消任务：RightPanel 增加"取消"按钮（status=cancelled），不再只有删除。
**验收标准**：
- [ ] 能设置截止日期，过期任务在卡片和侧栏显示为逾期。
- [ ] 侧栏今日计数包含今日 scheduled 与逾期任务。
- [ ] 取消的任务不计入完成率，仍在列表中可见可恢复。
**需新增测试**：状态枚举契约测试（沿用 `dateUtils.test.ts:124-129` 模式）。

---

### R4-P1-3【P1·导航不好用】本地书签搜索 + 引擎前缀 + favicon + 常用排序 ✅已核实

**根因**：`NavView.tsx:89-95,211-217` 搜索只外搜；`engines` 除默认项外未用；`:286` 只有首字母；`nav.ts:143-152` openCount 从不展示。
**涉及文件**：`apps/web/src/features/nav/NavView.tsx`、`apps/web/src/features/nav/api.ts`、`apps/server/src/routes/nav.ts`
**修改指引**：
1. 搜索框输入时实时过滤本地书签（标题/URL/描述）；回车时：若命中唯一书签则打开，否则外搜。
2. 识别 `g xxx` / `b xxx` 等前缀临时切换引擎（P0-7 的引擎列表），纯 URL 直接打开。
3. favicon 用 `https://icons.duckduckgo.com/ip3/<host>.ico`，`onError` 回退首字母（不新增依赖）。
4. 分组内提供"按打开次数排序"开关（前端排序即可）。
**验收标准**：
- [ ] 输入书签标题片段能立即看到本地结果；回车打开唯一命中。
- [ ] `g zhipane` 走 Google 外搜；输入 `https://example.com` 直接打开。
- [ ] 多数常见站点显示真实 favicon，失败时显示首字母不破图。
**需新增测试**：无。

---

### R4-P1-4【P1·工作台空壳】HomeView 今日任务卡片 + 收藏真实化 ✅已复核

**根因**：`HomeView.tsx` 无任务聚合；`useFavorites.ts:10,24-31` 收藏只在 localStorage、删页不清理；`HomeView.tsx:59,132-136` 用 `favPages.slice(0,6).length` 当计数；`layout.css:567-568` `.static` 仅改 cursor 仍继承 `.stat-card:hover`。
**涉及文件**：`apps/web/src/features/home/HomeView.tsx`、`apps/web/src/hooks/useFavorites.ts`、`apps/web/src/styles/layout.css`
**修改指引**：
1. 首页加"今日任务 / 逾期"卡片（复用 `/api/tasks` 过滤，展示 5 条 + 计数），点击跳 tasks 并带上对应 filter。
2. 收藏计数用完整数组长度；卡片可点（跳到对应页面），不可点的统计卡去掉 hover 样式。
3. `useFavorites` 增加清理失效 id 的逻辑（对当前空间树做交集过滤后持久化）。
4. 收藏服务端化（新表 + API）**留 P3**；本轮只做本地数据正确性。
**验收标准**：
- [ ] 首页显示今日/逾期任务数，点击卡片跳到正确的任务过滤器。
- [ ] 20 个收藏显示 20 而非 6；删除页面后收藏不再计数。
**需新增测试**：无。

---

### R4-P1-5【P1·死胡同/假入口】EmptyState、引导、侧栏入口、骨架屏 ✅已复核

1. `EmptyState.tsx:1` 加 `action?: ReactNode`；`ShellLayout.tsx:465-480,658-666` 404/AccessDenied 渲染"返回首页"按钮。✅
2. `Onboarding.tsx:4-8,18` 三步加 CTA（最后一步"创建空间"直接调 `onCreateSpace`）；判断账号是否为新而非只看 localStorage；`ShellLayout.tsx:91-93,653` 深链 `/tasks` 时不弹。✅已复核
3. `KnowledgeSidebar.tsx:218-222` "工具"组补"关系图"常驻入口；删除 `ShortcutsHelp.tsx:30` 的假描述。✅
4. `TasksView.tsx:222-228` 加载态换骨架屏；`GanttView.tsx:166-167`、日历空态补引导文案。✅
5. `TopBar.tsx:40,45-54,136-141` **"外点丢内容"未复现**（wsName state 保留，重开仍在）——只保留"提交时 disabled + loading"这个小改进。✅已复核
6. `WorkspaceSettingsModal.tsx:75-79,80-90,46-57` 改名与 AI 策略拆开（AI 策略移到设置页）。✅已复核
7. `RightPanel.tsx:39,84-89,438` tab 顺序与默认一致；`layout.css:666` 图标 tab 显示可见标签；`:438` topic 条目渲染为非按钮。✅已复核
**涉及文件**：上述各文件。
**验收标准**：逐条写验证结果；404 页必须有可点击按钮；新用户三步引导可一步创建空间。

---

## 4. P2 — 设计一致性 + 死代码清理

### R4-P2-1【P2·两套设计系统】弹窗/按钮/状态文案统一 ✅已核实

**根因**：`ConfirmModal.tsx:28-47`、`ProjectModal.tsx:31` 自造 `tm-*` 弹窗；`tasks.css:64-72` `btn-primary/btn-ghost`；`WorkspaceSettingsModal.tsx:69,74-96` 手写 backdrop；`Dialog.tsx:163` `modal-wide/modal-auto` CSS 未定义 → 默认 1100×760；任务状态 4 套文案。
**涉及文件**：`apps/web/src/features/tasks/components/{ConfirmModal,ProjectModal}.tsx`、`apps/web/src/features/shell/WorkspaceSettingsModal.tsx`、`apps/web/src/components/Dialog.tsx`、`apps/web/src/styles/components.css`、`apps/web/src/styles/tasks.css`（实际路径 `features/tasks/tasks.css`）、`apps/web/src/features/tasks/api.ts`、`apps/web/src/features/tasks/components/{KanbanView,TasksSidebar,RightPanel}.tsx`
**修改指引**：
1. tasks 的确认弹窗改用全局 `useDialog().confirm`；项目弹窗改用 `Modal`；按钮统一 `primary/ghost`。
2. `Modal` 增加 `size` prop 或补 `.modal-wide/.modal-auto` 样式；`WorkspaceSettingsModal` 改用 `Modal`。
3. 任务状态文案只保留 `GTD_COLUMNS`（`api.ts:75-83`）一份来源，其余三处引用。
4. `ConfirmModal` warning/info 补样式或删除这两个 type。
**验收标准**：全应用只有一套确认弹窗/按钮样式；同一状态在所有视图文案一致；高风险确认弹窗尺寸正常。

---

### R4-P2-2【P2·主题/token】色值 token 化与深色定义合并 ✅已核实

**根因**：`components.css:133-143` Toast 硬编码；`SettingsView.tsx:226,231,262` 硬编码；`tasks/tasks.css:66,116,164,170`、`tasks/components.css:41,99,133,300,305,317,328`；`layout.css:822,846,858` 阴影、`:831` hover；`dark.css:85-103` 修正只在 `[data-theme="dark"]`，media query 分支拿不到。
**涉及文件**：上述 CSS 与 `SettingsView.tsx`、`styles/themes/dark.css`
**修改指引**：
1. 全部硬编码色值改 token（`--danger`/`--success`/`--on-primary`/`color-mix(...)`/阴影 token）。
2. `dark.css` 两个分支的选择器合并为 `:root[data-theme="dark"], :root:not([data-theme]):where(...)`（或把共享声明抽到一段用 `:is()` 覆盖两处），确保"跟随系统"得到同样修正。
3. `.crumb-pop-item:hover` 改用 `--surface-2`。
**验收标准**：`grep -rnE "#[0-9a-fA-F]{3,8}|rgba?\(" apps/web/src/styles apps/web/src/features/settings | grep -v tokens.css` 无新增命中；浅色/深色/跟随系统三种模式下 Toast、按钮、滚动条颜色均正确。

---

### R4-P2-3【P2·作用域混乱】存储键前缀统一 ✅已核实

**根因**：`zhipane:last-space` / `zp.modulePositions` / `sb.collapsed` / `kb.fullWidth` / `ml.onboarded` / `ml.autoApplyLowRiskTags` / `zhipane.favorites.v1` 混用；退出登录不清理。
**涉及文件**：`useShellContext.ts`、`ShellLayout.tsx`、`Onboarding.tsx`、`RightPanel.tsx`、`hooks/useFavorites.ts`、`features/auth/AuthPanel.tsx`（或退出处理所在文件）
**修改指引**：统一为 `zhipane:*` 命名空间并做一次性迁移（读取旧键 → 写新键 → 删旧键）；登出时清理应用级缓存键（保留 fav/theme 等用户偏好？任务书明确：全部清理）。
**验收标准**：`grep -rnE "(ml\.|zp\.|sb\.|kb\.)" apps/web/src` 无结果（样式类名除外）；退出登录后重新登录无旧用户残留状态。

---

### R4-P2-4【P2·死代码】确认后清理 ✅已核实（引用扫描待 code-explorer 复核）

**候选清单**：
- 文件：`features/shell/AiAssistant.tsx`（无 import）、`features/shell/NavSidebar.tsx`（自述弃用）及 `layout.css:839-911` 的 `.ai-*`。
- CSS：`layout.css:9-16,24-25,28-40,43-47,62-68,291-307` 旧两栏壳层；`:381,448,514-520,545-548,851,930` 无引用类；`tasks/tasks.css:44-50,77-128,137-153,155-167,169-179` 旧看板/列表/番茄钟/弹窗类。
- 代码：`features/tasks/api.ts:160 listFocusSessions`、`:85-90 PRIORITY_META.weight`、`TasksSidebar.tsx:12 'all'` filter、`GTD_COLUMNS.hint`、`CommandPalette.tsx:37,142 open` 死分支、`editorStatus.tsx:24,28 pageId/onSave`、`useFavorites.ts:56 remove`、`nav.ts:59-63 routeToUrl('page')` 兜底分支、`KbToolbar.tsx:11-14` 无效 ROUTE_LABEL。
**执行前置**：用 code-explorer 全仓确认零引用后删除；删除失败则回滚，不得扩大范围。
**验收标准**：`pnpm typecheck && pnpm --filter @zhipane/web build` 通过；页面无视觉回归（截三模块对比）。

---

## 5. P3 — 扩展路线（每个 epic 独立评审后再执行）

> 以下只定义目标与边界，不列逐行修改指引；执行前必须单独出子任务书并提交用户确认。

### R4-P3-1 双向链接 / 反向链接（兑现 README 承诺）
**目标**：`[[` 触发页面标题补全；未创建页面渲染红链并可一键创建；悬停预览；RightPanel 新增"反向链接"tab（与 AI"相关页面"分开）；重命名同步更新引用文本。**涉及**：`editor/slash-command.ts`、`editor/RichEditor.tsx`、`features/notes/PageEditor.tsx`、`features/shell/RightPanel.tsx`、`api.ts`、`packages/shared`。**验收**：创建 A → 在 B 中 `[[A]]` → B 的反向链接面板显示 A → 重命名 A 后 B 中链接文本同步更新。

### R4-P3-2 问答会话历史与 Markdown 渲染
**目标**：AskView 侧栏显示 `/api/rag/sessions`，点击恢复；多轮上下文；AI 回答用 Markdown 渲染（复用编辑器已有渲染能力，不新增依赖）。**涉及**：`features/ask/AskView.tsx`、`features/shell/RightPanel.tsx`、`api.ts`。**验收**：刷新页面后能恢复昨天的对话；回答中的列表/代码块正确渲染。

### R4-P3-3 设置页 AI 配置合并
**目标**：`SettingsView.tsx` 用户级与 `AgentSettings.tsx` 实例级合并为"实例默认 + 个人覆盖"并标注优先级；"测试连通性"按钮；mock 模式醒目提示；自动整理时间 0-23。**验收**：用户能说清当前实际生效的配置来源；点测试连通性有明确成功/失败反馈。

### R4-P3-4 GTD 闭环
**目标**：服务端每日滚动作业（过期 today → 逾期标记）；子任务独立表（拆开 `parentTaskId` 的"分段执行"语义）；`tasks.page_id` 关联笔记并在页面 RightPanel 反向显示；收件箱清零模式；周回顾视图；任务列表分页。**验收**：完整跑通"收件箱 → 下一步 → 今日 → 完成 → 周回顾"流程。

### R4-P3-5 收藏服务端化
**目标**：新增 `favorites` 表（user/page），跨设备同步；删除页面级联清理。**验收**：换浏览器登录后收藏仍在。

### R4-P3-6 导出保真
**目标**：导出 Markdown 保留列表/链接/图片/公式/callout；空间导出为 zip 多文件；Markdown 文件拖入导入。**验收**：导出后再导入，格式与块结构无损往返。

### R4-P3-7 番茄钟可靠性
**目标**：localStorage 按 `endsAt` 恢复（本轮 P0-11 已修 kind 过滤）；切预设保留计时或明确二次确认；任务卡显示累计专注。**验收**：刷新页面计时继续；休息结束不增加任务专注时长。

### R4-P3-8 ShellLayout 拆分
**目标**：`routeTable.ts` 单一路由来源（合并 `nav.ts`/`parsePath`/`activeRouteFromPath`）；`useGlobalShortcuts`/`useModulePositions`/`useProvisionDefault`/`useDocumentTitle` hooks；`ShellLayout.tsx:317-383` 任务状态下沉到 TasksView。**验收**：壳层文件 < 250 行；三模块切换无行为变化（回归测试覆盖）。

---

## 6. P4 — 安全待办（仅清单，本轮不实施）

按用户要求统一延后，以下为待办，不在本轮任何任务范围内。**2026-12-01 收尾复核：清单保持有效，本轮未实施任何安全加固改动。**
- `routes/nav.ts:120-152,171-175` links 端点无 workspace 归属校验。
- `services/search.service.ts:117` + `routes/search.ts:13` 带 spaceId 跳过权限检查。
- `routes/llm-wiki.ts:438-444` lifecycle/evaluate 作用域失控。
- `routes/settings.ts:137-154`、`routes/agent.ts:91-113` 实例级设置无 owner 校验。
- `editor/prosemirror.ts:119-128` escapeHtml 不转义引号 + `ShareView.tsx:53` dangerouslySetInnerHTML；分享页附件需登录。
- `mcp/tools.ts:586-593` kb_move_page 跨空间不改 workspace_id。
- `routes/llm-wiki.ts:700-719` bulk-accept 非原子。
- CalDAV DELETE 硬删；备份无 workspace 隔离。

---

## 7. 执行顺序与依赖图

```
R4-P0-1 (导出)
R4-P0-2 (路由顺序)
R4-P0-3 (循环任务) ─┐
R4-P0-4 (保存丢字)  ├─> R4-P1-* ─> R4-P2-* ─> R4-P3-* ─> P4 清单
R4-P0-5 (回收站)    │
R4-P0-6 (工作区) ───┘
R4-P0-7/8/9/10/11 (可与上述并行，但每个独立 commit)
```
- **P0-6 必须先于 P1-1/P1-3/P1-4**（它们依赖稳定的 workspaceId 注入）。
- ~~P0-3 与 duplicate 修复的依赖~~ **已取消**：duplicate 问题复核后未复现（zod 3.24 的 `.partial()` 不注入 default），P0-3 无前置依赖。
- **P3-8（壳层拆分）必须在所有 P0/P1/P2 完成后**，否则冲突面太大。
- 每完成一个 P 级阶段跑一次全量 `pnpm typecheck && pnpm lint && pnpm test && pnpm build`。

---

## 8. 提交自检模板（每条 commit message 必须包含）

```
fix(r4): P0-N 简述

验证结果（逐条）：
- P0-N 验收1 ✅ / ❌ / 未验证（原因）
- P0-N 验收2 ✅ / ❌ / 未验证（原因）

改动文件：
- ...

测试命令与结果：
- pnpm --filter @zhipane/web build: 通过
- pnpm --filter @zhipane/server test: 通过/跳过（原因）
```

---

## 9. 待核实条目复核结果（2026-12-01，两组独立复核 Agent）

### 9.1 前端

| 条目 | 结论 | 关键证据 |
|---|---|---|
| P0-10-3 位置记忆恢复失效 URL | 已复现 | `ShellLayout.tsx:506-515`、`TopBar.tsx:80` |
| P0-10-4 切空间丢当前视图 | 已复现 | `ShellLayout.tsx:590,283-288`、`KbToolbar.tsx:143` |
| P0-10-5 ⌘N / 面包屑假描述 | 已复现 | `ShellLayout.tsx:218`、`ShortcutsHelp.tsx:29`、`KbToolbar.tsx:135` |
| P0-10-6 Dialog 嵌套弹窗 | **未复现（理论风险）→ 从执行范围删除** | `Dialog.tsx:55,73-87`；唯一连续弹窗链 `EditorToolbar.tsx:97-108` 是串行 await，无未决 Promise |
| P0-10-7 Onboarding 点遮罩关闭 | 已复现 | `Onboarding.tsx:24,18` |
| P0-10-8 ArchiveCenter 双作用域 | 已复现 | `ArchiveCenter.tsx:40,153,67-76,230,249` |
| P0-10-9 RightPanel 跨页残留 | 已复现 | `ShellLayout.tsx:602-608`、`RightPanel.tsx:39,228-229` |
| P0-10-11 深链串行请求 | 已复现 | `useShellContext.ts:99-111` |
| P0-7 搜索引擎重复新增 | 已复现 | `NavView.tsx:338,335`、`nav.ts:200-226,214-218` |
| P0-11-4 月视图 ±30 天 | 已复现 | `TasksView.tsx:256,260,262` |
| P0-11-5 拖出 done 不重置进度 | 已复现 | `KanbanView.tsx:65`、`TasksView.tsx:163-167` |
| P0-11-6 日历拖拽越界/混算 | 已复现 | `CalendarView.tsx:111-118,160-163` |
| P0-11-8 ImportModal 错 key | 已复现 | `ImportModal.tsx:23,38`、`HomeView.tsx:55` |
| P0-11-9 Graph 拖拽 | 已复现；6 秒 refetch 项**降级** | `GraphView.tsx:202,230,307,178`（坐标存 ref，仅重启动画） |
| P1-5-2 Onboarding 无 CTA | 已复现 | `Onboarding.tsx:4-8,18`、`ShellLayout.tsx:91-93,653` |
| P1-5-5 TopBar 外点丢内容 | **未复现 → 删除该主张**，仅保留 loading/disabled | `TopBar.tsx:40,45-54,136-141`（wsName state 保留） |
| P1-5-6 知识库设置混作用域 | 已复现 | `WorkspaceSettingsModal.tsx:75-79,80-90,46-57` |
| P1-4 收藏计数/hover | 已复现 | `useFavorites.ts:10,24-31`、`HomeView.tsx:59,132-136`、`layout.css:567-568` |
| RightPanel tab/topic 按钮 | 已复现 | `RightPanel.tsx:39,84-89,438`、`layout.css:666` |

### 9.2 后端

| 条目 | 结论 | 关键证据 |
|---|---|---|
| P0-5 软删页仍可搜到 | 已复现 | `search.service.ts:126-162`、`page.repository.ts:113-115` |
| P0-11-1 页面移动无校验 | 已复现，**表述修正**：环节点从树中消失而非栈溢出 | `page.service.ts:143-149` 对比 `:58-64`、`:254-259` |
| P0-11-2 duplicate 重置状态 | **未复现 → 从执行范围删除** | zod 3.24.1（`apps/server/package.json:27`）下 `.partial()` 不注入内层 default；`task-write.service.ts:52-56` |
| P0-11-3 列表 limit 100 | 已复现 | `task-write.service.ts:175-177`、`tasks/api.ts:120-135` |
| P0-11-10 手工标签被覆盖 | 已复现 | `routes/pages.ts:151-153`、`job-runner.ts:183-205` |
| P0-11-11 备份缺表 | 已复现（数据灾难级） | `backup.service.ts:10-18` 对比 `schema.ts` |
| P0-11-12 CalDAV 绕过写入 | 已复现，行号修正为 `routes/caldav.ts:192-242` | `:241` 硬删；`caldav.ts:147` 非 COMPLETED → inbox |
| P0-11-13a external job | 已复现，**卡 running 非 pending** | `external-ai-jobs.service.ts:184-186,163-164,460-470` |
| P0-11-13b bulk-accept | 已复现 | `llm-wiki.ts:702,705,711-718` |
| lifecycle/evaluate 全库扫描 + 无入队点 | 已复现 | `llm-wiki.ts:438-443`、`lifecycle.service.ts:108-112`、`job-runner.ts:406-422` |
| groups 路由死胡同 | 已复现 | `routes/groups.ts:13-81`；前端只调 `/api/nav/groups` |
| MCP 跨空间移动 | 已复现（仅登记 P4） | `mcp/tools.ts:586-593` |
| schema / migrations 一致性 | **核对通过，未发现不一致** | `schema.ts:729-737,770-777,835-869` vs `0025-0031` |
| shared 无任务 schema | 已复现（漂移风险，登记 P3-8） | `packages/shared/src/schemas.ts:27,98,137,154` |
| auto_organize 选项 | 已复现 | `routes/settings.ts:144-147`、`SettingsView.tsx:251` |

### 9.3 复核中新发现、已并入任务书

- 备份不可恢复（缺 9+ 张表）→ P0-11-11 升级为数据灾难级。
- external job 可被故障 agent 无限占用（无 attempts 上限、无退避）→ P0-11-13 明确要求封顶与退避。
- bulk-accept 状态先提交导致候选永久丢失 → P0-11-13 要求事务化或失败回滚状态。
- schema 与迁移核对通过 → **P0/P1 禁止改数据库核心模型**，唯一例外是 P1-2 的 `cancelled` 状态迁移 0032。
