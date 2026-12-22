# 验证命令

## 入口

- 快速验证（改动相称的日常检查）：`pnpm check:quick`
  - 依次执行 `lint`、`typecheck`、所有工作区的无数据库单元测试。
- 全量验证（合并主分支、发布前）：`pnpm check:full`
  - 依次执行 `lint`、`build`、`test`。`build` 已包含 TypeScript 检查，不再重复整轮 `typecheck`。
- 独立类型检查：`pnpm typecheck`（保留，先构建公共包，再逐包 `--noEmit`）。

## 单个测试文件

- 前端：`pnpm --filter @zhipane/web exec vitest run src/nav.test.ts`
- 公共包：`pnpm --filter @zhipane/shared exec vitest run src/domain.test.ts`
- 服务端单元测试（不连接数据库）：
  `pnpm --filter @zhipane/server exec vitest run --config vitest.unit.config.ts src/tests/ai-transform.test.ts`
- 服务端集成测试（自动准备隔离测试库）：
  `pnpm --filter @zhipane/server test:integration src/tests/security.test.ts`

注意：给 `test:integration` 传文件参数时不要加 `--`；pnpm 会把 `--` 原样传给数据库准备脚本之后的命令，导致筛选失效。

## 首次检出准备

1. `pnpm install --frozen-lockfile`
2. 公共包产物：`pnpm build:packages`（`check:quick`/`check:full` 会自动完成，无需手动重复）
3. 测试数据库：`pnpm --filter @zhipane/server test:integration` 会创建 `<DATABASE_URL 库名>_test`
   并幂等应用迁移；也可单独运行 `node apps/server/scripts/prepare-test-db.mjs`。
   集成测试只允许连接该隔离库；未准备时测试会明确报错而不是跳过。

## 分组说明

服务端测试清单在 `apps/server/vitest.unit.config.ts` 与
`apps/server/vitest.integration.config.ts` 中显式列出，两组无重叠、无遗漏。
单元组有界并行且不运行数据库准备；集成组串行，共享一个测试库并在每个用例前批量清理。

## CI 与生产冒烟边界

- CI 只调用 `pnpm check:full`，覆盖 lint / build / 所有工作区测试；`NODE_ENV=test`、
  `TEST_DATABASE_URL` 指向隔离库，`AI_MOCK_PROVIDER=true` 为显式模拟开关，
  `AI_EXTERNAL_JOBS_ENABLED=false`，不访问公网模型。
- 源码测试不能替代发布环境冒烟：镜像干净构建 → 迁移 → 生产启动 → 登录 → 保存 →
  附件 → 关闭入口拒绝 → 备份恢复到隔离环境，需要在发布环境单独执行。
- 备份恢复核对清单见 `docs/BACKUP-RESTORE.md`，V1 不支持项见 `docs/V1-CONTRACT.md`。
