<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.1.0--beta-10b981?style=flat-square)](https://github.com/huyanghun99/ZhiPane/releases)
[![Windows](https://img.shields.io/badge/Windows-一键安装包-2563eb?style=flat-square)](https://github.com/huyanghun99/ZhiPane/releases)
[![Stars](https://img.shields.io/github/stars/huyanghun99/ZhiPane?style=flat-square&logo=github)](https://github.com/huyanghun99/ZhiPane)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-10b981?style=flat-square)](https://github.com/huyanghun99/ZhiPane/issues)

# ZhiPane 知行台

### 知行合一，AI 原生，数据完全属于你

**把散落在 Notion 的笔记、Todo 的待办、浏览器书签里的常用网站，收进同一个本地工作台。**
写下的知识经由 LLM Wiki 自动沉淀，再通过混合 RAG 与 MCP 反哺行动——让知识真正变成下一步。

[⬇️ 下载 Windows 一键安装包](https://github.com/huyanghun99/ZhiPane/releases) · [📖 3 分钟上手](#极简上手) · [🗺️ Roadmap](#roadmap) · [⭐ 点个 Star](https://github.com/huyanghun99/ZhiPane)

</div>

---

## 一图胜千言

| 暗色主界面 · 知识库 + 写作 | 浅色主界面 · 清爽专注 |
| :---: | :---: |
| ![ZhiPane 暗色主界面](docs/screenshots/01-home-dark.png) | ![ZhiPane 浅色主界面](docs/screenshots/02-home-light.png) |

| 带引用的 AI 问答 · 每个答案都能跳回原文 | 导航首页 · 霓虹绿玻璃拟态 + 多引擎搜索 |
| :---: | :---: |
| ![带引用的 AI 问答](docs/screenshots/03-ask-citations.png) | ![导航页与搜索引擎](docs/screenshots/04-nav.png) |

| GTD 任务看板 · 今日 / 看板 / 日历 |
| :---: |
| ![GTD 任务看板](docs/screenshots/05-tasks-kanban.png) |

---

## 为什么是 ZhiPane？

**🧠 知行合一，知识反哺行动**
笔记、任务、导航不再是三个孤岛。笔记自动进入 **LLM Wiki** 队列生成主题、标签与知识图谱；**混合 RAG（中文分词 + pgvector 向量 + RRF）** 提供**严格带引用**的问答，每个 `[n]` 都能点回原文；任务还可关联笔记，并通过 **MCP** 暴露给 AI Agent 调用。

**🔒 数据完全属于你**
本地私有化优先。所有笔记、任务、书签与向量都保存在你自己的 PostgreSQL 中，账号与工作区权限在服务端逐层校验，不绑定任何云厂商，也不把你的知识库交给第三方托管。

**🪟 Windows 双击即装，零门槛**
安装包内置 **PostgreSQL 16 + pgvector**，首次启动自动初始化数据库、执行迁移并打开浏览器——**不需要 Docker，不需要命令行，不需要先装数据库**。卸载保留 `data` 目录，重装无缝续用。

---

## 极简上手

### 普通用户（推荐）

1. 前往 [Releases](https://github.com/huyanghun99/ZhiPane/releases) 下载 **`ZhiPane-Setup-0.1.0.exe`**；
2. 双击安装，等待首次数据库初始化完成，浏览器自动打开；
3. 注册账号（首位用户为管理员），进入「全局设置 → AI 接口」填入你的模型 Key 即可开始体验 AI 整理与问答。

> 无需配置数据库 / Docker / 命令行，数据全部留在本地磁盘。

### 开发者 / 自部署

```bash
cp .env.example .env
docker compose up -d db      # Postgres 16 + pgvector
pnpm install
pnpm --filter @zhipane/server db:migrate
bash start-dev.sh            # 后端 39280 + 前端 5173
```

- Web: http://127.0.0.1:5173
- API: http://127.0.0.1:39280
- 生产镜像：`docker build -t zhipane .`，参见 [Docker Compose](./docker-compose.yml) 与 [备份恢复](./docs/BACKUP-RESTORE.md)。

首次进入会预置精选导航分组、常用搜索引擎与 3 条新手引导任务，打开即可上手，无需从空白页开始。

---

## 主要功能

- **知识笔记**：富文本编辑器（`/` 命令菜单、表格、代码块、Mermaid、KaTeX、Draw.io、Excalidraw、网页嵌入）、双向链接、版本历史、Markdown 导入导出、公开分享与打印 PDF
- **AI 原生**：LLM Wiki（收件箱 / 建议 / 主题中心）、知识图谱、语义与关键词混合检索、严格引用 RAG 问答、悬浮 AI 助手、MCP 工具集
- **GTD 任务**：今日计划 / 下一步 / 等待 /  someday、看板 / 日历 / 甘特图、项目、循环任务、番茄钟与周回顾
- **常用导航**：分组与书签、HTML5 拖拽排序、多搜索引擎（Bing / Google / 百度 / GitHub 搜索，支持自定义）、打开统计、JSON 备份导入导出
- **本地私有化**：Windows 一键安装包、工作区与空间权限隔离、运维级 PostgreSQL 备份恢复

---

## Roadmap

### 0.1（已实现，内测中）

- [x] 知识库 / 空间 / 笔记与富文本编辑器
- [x] LLM Wiki、知识图谱、混合 RAG 与带引用问答
- [x] GTD 任务（列表 / 看板 / 日历 / 甘特）、项目与循环任务
- [x] 导航分组、拖拽排序、多搜索引擎与 JSON 导入导出
- [x] MCP 工具、CalDAV、公开分享
- [x] **Windows 一键安装包**（内置 PostgreSQL + pgvector）
- [x] 开箱即用的预置导航、搜索引擎与新手引导任务

### 0.2（规划中）

- [ ] 本地模型一键接入与离线问答体验
- [ ] 多端同步与更完善的移动端适配
- [ ] 更丰富的模板市场与知识库导入器
- [ ] 面向团队的协作与权限增强

> 有想要的功能？欢迎去 [Issues](https://github.com/huyanghun99/ZhiPane/issues) 许愿，或直接在讨论区聊聊你的使用场景。

---

## 给个 Star 吧 ⭐

如果「知行合一 + 本地私有化」这个方向打动了你，请点一下右上角的 **⭐ Star**——这是内测阶段最直接的支持，也能让更多人看到它。
使用中遇到任何问题或有功能想法，随时 [提一个 Issue](https://github.com/huyanghun99/ZhiPane/issues)，我会认真看每一条反馈。

---

## 开发者文档

实现细节、行为契约与验证方式已下沉到 `docs/`，保持首页清爽：

- [功能特性说明](./docs/FEATURES.md) · [里程碑](./docs/MILESTONES.md) · [V1 行为契约](./docs/V1-CONTRACT.md)
- [验证命令](./docs/VALIDATION.md) · [备份与恢复](./docs/BACKUP-RESTORE.md)
- [Windows 打包脚本](./scripts/windows-bundle/build-windows.sh) · [历史计划 plan02~plan06](./docs/plan02.md)（仅作历史背景参考）

## License

[MIT](./LICENSE) · 开源免费，可自由使用与二次开发。
