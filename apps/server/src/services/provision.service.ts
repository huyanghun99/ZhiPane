import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import {
  workspaces, workspaceMembers, spaces, spaceMembers, pages,
  navGroups, navLinks, navSearchEngines, tasks
} from '@zhipane/db';
import { env } from '../env';
import { enqueueJob } from './job-runner';
import { extractTextFromProseMirrorJson, tokenizeChineseFriendly } from '../utils/text';

export const GITHUB_REPO_URL = 'https://github.com/huyanghun99/ZhiPane';

const STARTER_SEED_VERSION = 1;
const seedingInFlight = new Set<string>();

export const WELCOME_CONTENT = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '欢迎使用 ZhiPane 知行台' }] },
    {
      type: 'paragraph',
      content: [{
        type: 'text',
        text: '知行合一，AI 原生，数据完全属于你。这里把笔记、任务与常用导航收进同一个本地工作台：写下的内容会自动进入 LLM Wiki 沉淀，再通过混合 RAG 与带引用的问答反哺你的下一步行动。'
      }]
    },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '3 分钟上手指南' }] },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '① 配置 AI 接口：打开「全局设置 → AI 接口」，填入 DeepSeek / OpenAI 兼容的 Base URL、API Key 与模型，解锁 AI 整理与带引用问答。' }] }]
        },
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '② 写下第一篇笔记：输入 / 唤起命令菜单，插入标题、表格、代码块、公式或流程图；编辑自动保存，选中文字可浮动加粗、高亮、改色、加链接。' }] }]
        },
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '③ 让知识流转：稍候片刻，切到「智能整理」查看 AI 生成的主题与建议；或在「Ask」里提问，答案带 [n] 引用并可点击跳回原文。' }] }]
        },
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '④ 收拢行动与网址：任务列表已预置 3 条新手引导任务；「导航」页预置了精选分组、多搜索引擎与 ZhiPane 官方入口，可直接拖拽整理。' }] }]
        }
      ]
    },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '知识流转' }] },
    {
      type: 'mermaid',
      attrs: { code: 'graph LR\n  A[写作] --> B[自动切块 / 向量化]\n  B --> C[LLM Wiki]\n  B --> D[语义搜索 / Ask]' }
    },
    {
      type: 'callout',
      attrs: { emoji: '💡', color: 'blue' },
      content: [
        {
          type: 'paragraph',
          content: [{
            type: 'text',
            text: '输入 / 唤起命令菜单，还能插入标注(Callout)、折叠(Toggle)、KaTeX 公式、网页嵌入、Draw.io 流程图与 Excalidraw 白板；直接粘贴或拖拽图片即可上传。行内公式示例：'
          },
          { type: 'mathInline', attrs: { latex: 'E = mc^2' } }]
        }
      ]
    },
    {
      type: 'callout',
      attrs: { emoji: '⭐', color: 'green' },
      content: [
        {
          type: 'paragraph',
          content: [{
            type: 'text',
            text: `喜欢 ZhiPane？去 GitHub 给仓库点个 Star 或提 Issue 许愿功能：${GITHUB_REPO_URL}`
          }]
        }
      ]
    }
  ]
} as const;

/** Pre-seeded navigation groups, ordered bottom-to-top by position. */
export const STARTER_NAV_GROUPS = [
  {
    title: 'AI 与效率',
    links: [
      { name: 'DeepSeek', url: 'https://chat.deepseek.com/', iconChar: 'D' },
      { name: 'ChatGPT', url: 'https://chatgpt.com/', iconChar: 'C' },
      { name: 'Claude', url: 'https://claude.ai/', iconChar: 'C' },
      { name: 'Kimi', url: 'https://kimi.moonshot.cn/', iconChar: 'K' },
      { name: '秘塔 AI 搜索', url: 'https://metaso.cn/', iconChar: '秘' },
      { name: '通义千问', url: 'https://chat.qwen.ai/', iconChar: '通' }
    ]
  },
  {
    title: '开发与灵感',
    links: [
      { name: 'GitHub', url: 'https://github.com/', iconChar: 'G' },
      { name: 'V2EX', url: 'https://www.v2ex.com/', iconChar: 'V' },
      { name: '少数派', url: 'https://sspai.com/', iconChar: '少' },
      { name: 'MDN Web Docs', url: 'https://developer.mozilla.org/zh-CN/', iconChar: 'M' }
    ]
  },
  {
    title: 'ZhiPane 官方',
    links: [
      { name: 'GitHub 主页 ⭐ 点个 Star', url: GITHUB_REPO_URL, iconChar: '⭐' },
      { name: '下载更新 / Releases', url: `${GITHUB_REPO_URL}/releases`, iconChar: '↓' },
      { name: '问题反馈 / 功能许愿', url: `${GITHUB_REPO_URL}/issues`, iconChar: '?' }
    ]
  }
] as const;

export const STARTER_SEARCH_ENGINES = [
  { name: 'Bing', urlTemplate: 'https://cn.bing.com/search?q=%s', isDefault: true },
  { name: 'Google', urlTemplate: 'https://www.google.com/search?q=%s', isDefault: false },
  { name: '百度', urlTemplate: 'https://www.baidu.com/s?wd=%s', isDefault: false },
  { name: 'GitHub 搜索', urlTemplate: 'https://github.com/search?q=%s', isDefault: false }
] as const;

export const STARTER_TASKS = [
  {
    title: '配置 AI 模型接口（全局设置 → AI 接口）',
    notes: '填入 DeepSeek / OpenAI 兼容的 Base URL、API Key 与模型名，即可启用 LLM Wiki 自动整理与带引用的 AI 问答。',
    status: 'today',
    priority: 'high',
    tags: ['新手引导']
  },
  {
    title: '体验拖拽整理导航书签与切换搜索引擎',
    notes: '进入「导航」页，拖动分组与书签自由排序；搜索框支持 Bing / Google / 百度 / GitHub 搜索一键切换。',
    status: 'today',
    priority: 'medium',
    tags: ['新手引导']
  },
  {
    title: '去 GitHub 给 ZhiPane 点个 Star ⭐',
    notes: `${GITHUB_REPO_URL} — 你的支持是 0.1 内测继续迭代的最大动力，也欢迎提 Issue 许愿功能。`,
    status: 'today',
    priority: 'low',
    tags: ['新手引导']
  }
] as const;

/**
 * One-time, idempotent starter data seeding for a workspace. Guarded by a
 * version marker in `workspaces.settings` so users who later delete all groups
 * or tasks are never surprised by their data coming back. Called both when a
 * new workspace is provisioned and on first load of an existing workspace
 * (which may have been created before starter data existed).
 */
export async function ensureStarterDataForWorkspace(workspaceId: string, userId: string): Promise<void> {
  if (seedingInFlight.has(workspaceId)) return;
  seedingInFlight.add(workspaceId);
  try {
    const [ws] = await db.select({ id: workspaces.id, settings: workspaces.settings })
      .from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    if (!ws || ws.settings?.starterSeedVersion === STARTER_SEED_VERSION) return;

    const [groupCount] = await db.select({ count: sql<number>`count(*)::int` })
      .from(navGroups).where(eq(navGroups.workspaceId, workspaceId));
    if ((groupCount?.count ?? 0) === 0) {
      for (let gi = 0; gi < STARTER_NAV_GROUPS.length; gi++) {
        const g = STARTER_NAV_GROUPS[gi];
        const [group] = await db.insert(navGroups)
          .values({ workspaceId, title: g.title, position: gi }).returning();
        for (let li = 0; li < g.links.length; li++) {
          const l = g.links[li];
          await db.insert(navLinks).values({
            groupId: group.id, name: l.name, url: l.url, iconChar: l.iconChar, position: li
          });
        }
      }
    }

    const existingEngines = await db.select().from(navSearchEngines)
      .where(eq(navSearchEngines.workspaceId, workspaceId));
    const existingNames = new Set(existingEngines.map((e) => e.name.toLowerCase()));
    const hasDefault = existingEngines.some((e) => e.isDefault);
    for (const e of STARTER_SEARCH_ENGINES) {
      if (existingNames.has(e.name.toLowerCase())) continue;
      await db.insert(navSearchEngines).values({
        workspaceId, name: e.name, urlTemplate: e.urlTemplate,
        isDefault: e.isDefault && !hasDefault
      });
    }

    const [taskCount] = await db.select({ count: sql<number>`count(*)::int` })
      .from(tasks).where(eq(tasks.workspaceId, workspaceId));
    if ((taskCount?.count ?? 0) === 0) {
      for (let i = 0; i < STARTER_TASKS.length; i++) {
        const t = STARTER_TASKS[i];
        await db.insert(tasks).values({
          workspaceId, createdById: userId, title: t.title, notes: t.notes,
          status: t.status, priority: t.priority, tags: [...t.tags], position: i
        });
      }
    }

    await db.update(workspaces)
      .set({ settings: { ...(ws.settings ?? {}), starterSeedVersion: STARTER_SEED_VERSION }, updatedAt: new Date() })
      .where(eq(workspaces.id, workspaceId));
  } finally {
    seedingInFlight.delete(workspaceId);
  }
}

/**
 * Creates a default workspace + space + welcome page for a user who does not
 * belong to any workspace yet. Idempotent: if the user already has a workspace
 * membership it returns null and does nothing. Used both on registration and
 * on-demand (e.g. an existing account created before auto-provisioning existed).
 */
export async function provisionDefaultWorkspace(userId: string, userName: string): Promise<{ workspace: typeof workspaces.$inferSelect; space: typeof spaces.$inferSelect } | null> {
  const existing = await db.execute<{ workspace_id: string }>(
    sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId} LIMIT 1`
  );
  if (existing.rows.length > 0) return null;

  const [workspace] = await db.insert(workspaces).values({
    name: `${userName} 的知识库`,
    embeddingDimension: env.EMBEDDING_DIMENSION,
    embeddingModel: env.AI_EMBEDDING_MODEL
  }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: workspace.id, userId, role: 'owner' });

  const [space] = await db.insert(spaces).values({
    workspaceId: workspace.id,
    name: '快速开始',
    aiPrivacyPolicy: 'inherit_workspace'
  }).returning();
  await db.insert(spaceMembers).values({ spaceId: space.id, userId, role: 'admin' });

  const welcomeText = extractTextFromProseMirrorJson(WELCOME_CONTENT);
  const [page] = await db.insert(pages).values({
    workspaceId: workspace.id,
    spaceId: space.id,
    title: '欢迎使用 ZhiPane 知行台',
    contentJson: WELCOME_CONTENT,
    textContent: welcomeText,
    ftsTokens: tokenizeChineseFriendly(`欢迎使用 ZhiPane 知行台\n${welcomeText}`),
    createdById: userId,
    updatedById: userId,
    llmProcessStatus: 'pending',
    llmDirtyReason: 'page_created'
  }).returning();
  await enqueueJob({ workspaceId: workspace.id, spaceId: space.id, entityType: 'page', entityId: page.id, type: 'page.process_llm', runAfterSeconds: 30 });

  await ensureStarterDataForWorkspace(workspace.id, userId);

  return { workspace, space };
}
