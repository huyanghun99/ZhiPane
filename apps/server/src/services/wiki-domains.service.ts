import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { wikiDomains } from '@zhipane/db';

/**
 * Build the 领域 -> 主题 layer.
 *
 * WorkBuddy already tags every Topic with a group in `ai_summary` ("属于「X」组").
 * We use that as the authoritative seed instead of inventing clusters, and only
 * fall back to a keyword heuristic for untagged Topics. No chat completion is
 * involved: the domain summary is assembled from member Topics' own summaries
 * and key points, so this works in external mode with no LLM API configured.
 */

type Topic = {
  id: string;
  title: string;
  ai_summary: string | null;
  text_content: string | null;
  page_type: string;
};

type Group = { name: string; slug: string; topics: Topic[]; source: string };

const FALLBACK_RULES: Array<{ slug: string; name: string; pattern: RegExp }> = [
  { slug: 'strategy', name: '主体与战略', pattern: /战略|商业|画布|品牌|模式|机会|规划|路线|GasMate|气鸿|标准|授权|合作方向/ },
  { slug: 'commercial', name: '汉威合作', pattern: /汉威|品见|客户|会谈|签约|伙伴|生态|合资/ },
  { slug: 'operations', name: '军团政委', pattern: /政委|军团|复盘|AAR|组织|育人|建制|造势|工作建议|年度计划|战法/ },
  { slug: 'product', name: '产品与技术', pattern: /技术|架构|模组|SDK|平台|数据|模型|Agent|星闪|IoT|接口|工具链/ },
  { slug: '(shi-mao)', name: '石矛', pattern: /石矛|输出规范|胶片|PPT|材料分级/ }
];

function slugify(name: string): string {
  const map: Record<string, string> = {
    '主体与战略': 'strategy', '汉威合作': 'hanwei', '军团政委': 'commissar',
    '石矛': 'shimao', '产品与技术': 'product', '未分组': 'ungrouped'
  };
  return map[name] ?? (name.toLowerCase().replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fff-]/g, '') || 'domain');
}

function groupOf(topic: Topic): { name: string; source: string } {
  const match = (topic.ai_summary ?? '').match(/属于「([^」]+)」组/);
  if (match?.[1]) return { name: match[1].trim(), source: 'agent' };
  const hay = `${topic.title} ${(topic.ai_summary ?? '').slice(0, 200)}`;
  for (const rule of FALLBACK_RULES) {
    if (rule.pattern.test(hay)) return { name: rule.name, source: 'heuristic' };
  }
  return { name: '未分组', source: 'heuristic' };
}

function excerpt(value: string | null | undefined, max = 240): string {
  return (value ?? '').replace(/^[^：]*：/, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function buildSummary(name: string, topics: Topic[]): { summary: string; keyPoints: Array<{ title: string; detail: string; topicId: string }> } {
  const keyPoints = topics.slice(0, 12).map((t) => ({
    title: t.title,
    detail: excerpt(t.ai_summary, 220) || excerpt(t.text_content, 220),
    topicId: t.id
  }));
  const parts: string[] = [];
  if (keyPoints[0]?.detail) parts.push(keyPoints[0].detail);
  const others = [...new Set(keyPoints.slice(1, 10).map((k) => k.title))].slice(0, 6).join('、');
  if (others) parts.push(`本领域涵盖：${others}。`);
  return {
    summary: `「${name}」领域包含 ${topics.length} 个主题。${parts.join(' ')}`.slice(0, 900),
    keyPoints
  };
}

export async function rebuildWikiDomains(spaceId: string): Promise<{ domains: number; topics: number; ungrouped: number }> {
  const r = await db.execute(sql`
    SELECT id::text, title, ai_summary, text_content, page_type
    FROM wiki_topics
    WHERE space_id = ${spaceId}::uuid
      AND lifecycle_status = 'active'
      AND deleted_at IS NULL
    ORDER BY title
  `);
  const topics = r.rows as unknown as Topic[];

  const groups = new Map<string, Group>();
  for (const t of topics) {
    const g = groupOf(t);
    const slug = slugify(g.name);
    if (!groups.has(slug)) groups.set(slug, { name: g.name, slug, topics: [], source: g.source });
    groups.get(slug)!.topics.push(t);
  }

  await db.execute(sql`DELETE FROM wiki_domains WHERE space_id = ${spaceId}::uuid`);

  const [scope] = (await db.execute(sql`
    SELECT workspace_id::text AS ws FROM spaces WHERE id = ${spaceId}::uuid LIMIT 1
  `) as unknown as { rows: { ws: string }[] }).rows;

  for (const group of groups.values()) {
    const { summary, keyPoints } = buildSummary(group.name, group.topics);
    const confidence = group.source === 'agent' ? 95 : 65;
    await db.insert(wikiDomains).values({
      workspaceId: scope.ws,
      spaceId,
      name: group.name,
      slug: group.slug,
      summary,
      keyPoints,
      topicIds: group.topics.map((t) => t.id) as unknown as string[],
      source: group.source,
      status: 'active',
      confidence
    }).onConflictDoUpdate({
      target: [wikiDomains.spaceId, wikiDomains.slug],
      set: { summary, keyPoints, topicIds: group.topics.map((t) => t.id) as unknown as string[], confidence, updatedAt: sql`now()` }
    });
  }

  return {
    domains: groups.size,
    topics: topics.length,
    ungrouped: groups.get('ungrouped')?.topics.length ?? 0
  };
}

export async function listWikiDomains(spaceId: string) {
  const r = await db.execute(sql`
    SELECT id::text AS id, name, slug, summary,
           key_points AS "keyPoints", topic_ids AS "topicIds", source, confidence,
           updated_at::text AS "updatedAt"
    FROM wiki_domains WHERE space_id = ${spaceId}::uuid AND status='active'
    ORDER BY confidence DESC, name
  `);
  return r.rows;
}
