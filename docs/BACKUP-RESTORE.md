# 运维级备份与恢复（V1）

应用内逐表 JSON 备份只能作为历史导出格式参考，**不支持恢复到运行中的库**。V1 的恢复入口已关闭（`POST /api/backups/restore` 返回 410）。正式恢复只走本文件的 PostgreSQL 整库流程。

## 备份（维护窗口）

1. 停止 Web/API 容器、后台 worker 与 Agent 领取端，等待在途写入结束。
2. 保持 PostgreSQL 运行，设置持久化目录：

   ```bash
   export DATABASE_URL='postgres://…/zhipane'
   export BACKUP_DIR='/srv/zhipane-backups'   # 必须持久化，容器重建后仍存在
   export UPLOAD_DIR='/srv/zhipane/uploads'   # 与 docker-compose 挂载一致
   export APP_COMMIT="$(git rev-parse HEAD)"
   export MIGRATION_VERSION="$(ls apps/server/src/db/migrations/*.sql | sed 's#.*/##' | sort | tail -n1)"
   bash scripts/backup-postgres.sh
   ```

3. 脚本生成 `database.dump`、`uploads.tar.gz`、`manifest.txt`、`file-list.txt`、`SHA256SUMS`、`STATUS`。只有全部步骤成功后才写 `STATUS=ok`。
4. 将 `APP_SECRET`、数据库口令、AI API Key、对象存储凭据单独安全保存；**不得**写入归档或日志。
5. 恢复服务写入口。

## 恢复（隔离空库）

```bash
export BACKUP_PATH='/srv/zhipane-backups/zhipane-2026…'
export TARGET_DATABASE_URL='postgres://…/zhipane_restore_test'  # 独立空库
export RESTORE_UPLOAD_DIR='/srv/zhipane/uploads-restored'
export CONFIRM_RESTORE=yes
bash scripts/restore-postgres.sh
```

恢复脚本会校验校验值、拒绝目标等于源库、拒绝非空目标库，并只在该隔离库中执行 `pg_restore`。它不会覆盖开发或生产库。

恢复后按顺序核对：登录/成员权限、正文与历史版本、任务关系与分页、Wiki 证据、附件下载；缺文件、缺秘密配置或任一步失败必须明确报错后才能切换流量。迁移是单独发布步骤：先备份旧环境，再迁移、启动；不可逆迁移需要按迁移文件中的 rollback 说明在备份副本上演练。

## 历史 JSON 功能范围

`GET /api/backups` 与下载接口仅用于导出旧格式，不承诺跨工作区身份映射、依赖顺序或合并语义。工作区迁移导出需另行设计。
