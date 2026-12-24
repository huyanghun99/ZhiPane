import { sql } from 'drizzle-orm';
import { db } from '../db/client';

export interface GraphNode {
  id: string;
  type: string;
  label: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  relationType: string;
  confidence: number;
  status: string;
  evidence: unknown;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** True when the server capped the result set — never claim a complete graph. */
  truncated?: boolean;
  nodeBudget?: number;
  edgeBudget?: number;
  centerId?: string | null;
}

export const DEFAULT_EDGE_BUDGET = 100;
export const DEFAULT_NODE_BUDGET = 60;
export const MAX_EDGE_BUDGET = 500;

interface EdgeRow {
  id: string;
  source_type: string;
  source_id: string;
  target_type: string;
  target_id: string;
  relation_type: string;
  confidence: number;
  status: string;
  evidence: unknown;
  [key: string]: unknown;
}

/**
 * Only edges whose endpoints still resolve to a live entity may appear in the
 * graph. Archived / merged Topics and archived Pages used to linger forever
 * because the queries filtered on `status <> 'deleted'` alone.
 */
const LIVE_ENDPOINTS = sql`
  AND (e.source_type <> 'topic' OR EXISTS (
        SELECT 1 FROM wiki_topics t WHERE t.id = e.source_id AND t.lifecycle_status = 'active'))
  AND (e.target_type <> 'topic' OR EXISTS (
        SELECT 1 FROM wiki_topics t WHERE t.id = e.target_id AND t.lifecycle_status = 'active'))
  AND (e.source_type <> 'page' OR EXISTS (
        SELECT 1 FROM pages p WHERE p.id = e.source_id AND p.status = 'normal' AND p.deleted_at IS NULL))
  AND (e.target_type <> 'page' OR EXISTS (
        SELECT 1 FROM pages p WHERE p.id = e.target_id AND p.status = 'normal' AND p.deleted_at IS NULL))
`;

async function resolveNodeLabels(nodeRefs: Set<string>): Promise<GraphNode[]> {
  const pageIds: string[] = [];
  const topicIds: string[] = [];
  const entityIds: string[] = [];
  for (const ref of nodeRefs) {
    const [type, id] = ref.split(':');
    if (type === 'page') pageIds.push(id);
    else if (type === 'topic') topicIds.push(id);
    else if (type === 'entity') entityIds.push(id);
  }
  const nodes: GraphNode[] = [];
  if (pageIds.length > 0) {
    const list = sql.join(pageIds.map((id) => sql`${id}::uuid`), sql`, `);
    const rows = await db.execute<{ id: string; title: string }>(sql`SELECT id, title FROM pages WHERE id IN (${list}) AND status = 'normal' AND deleted_at IS NULL`);
    for (const r of rows.rows) nodes.push({ id: r.id, type: 'page', label: r.title });
  }
  if (topicIds.length > 0) {
    const list = sql.join(topicIds.map((id) => sql`${id}::uuid`), sql`, `);
    const rows = await db.execute<{ id: string; title: string }>(sql`SELECT id, title FROM wiki_topics WHERE id IN (${list}) AND lifecycle_status = 'active'`);
    for (const r of rows.rows) nodes.push({ id: r.id, type: 'topic', label: r.title });
  }
  if (entityIds.length > 0) {
    const list = sql.join(entityIds.map((id) => sql`${id}::uuid`), sql`, `);
    const rows = await db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM entities WHERE id IN (${list})`);
    for (const r of rows.rows) nodes.push({ id: r.id, type: 'entity', label: r.name });
  }
  return nodes;
}

async function buildFullGraph(edgeRows: EdgeRow[]): Promise<Graph> {
  const nodeRefs = new Set<string>();
  const edges: GraphEdge[] = edgeRows.map((r) => {
    nodeRefs.add(`${r.source_type}:${r.source_id}`);
    nodeRefs.add(`${r.target_type}:${r.target_id}`);
    return { id: r.id, source: r.source_id, target: r.target_id, relationType: r.relation_type, confidence: r.confidence, status: r.status, evidence: r.evidence };
  });
  const nodes = await resolveNodeLabels(nodeRefs);
  return { nodes, edges };
}

/**
 * Apply a bounded interaction budget to a graph. `buildFullGraph` resolves the
 * labels of all edges first; we then keep at most `edgeLimit` edges and
 * `nodeLimit` nodes (keeping the center node if requested) and report whether
 * anything was cut. Edges whose endpoints are dropped are removed too so the
 * result is always internally consistent.
 */
function applyBudget(
  graph: Graph,
  edgeLimit: number,
  nodeLimit: number,
  centerId?: string
): Graph {
  const keptNodes = graph.nodes.slice(0, nodeLimit);
  if (centerId && !keptNodes.some((n) => n.id === centerId)) {
    const center = graph.nodes.find((n) => n.id === centerId);
    if (center) { keptNodes.pop(); keptNodes.push(center); }
  }
  const ids = new Set(keptNodes.map((n) => n.id));
  const keptEdges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target)).slice(0, edgeLimit);
  const truncated = graph.edges.length > edgeLimit || graph.nodes.length > nodeLimit;
  return {
    nodes: keptNodes,
    edges: keptEdges,
    truncated,
    edgeBudget: edgeLimit,
    nodeBudget: nodeLimit,
    centerId: centerId ?? null
  };
}

export async function getGraphAroundEntity(params: { workspaceId: string; spaceId: string; sourceType: string; sourceId: string }): Promise<Graph> {
  const result = await db.execute<EdgeRow>(sql`
    SELECT e.id, e.source_type, e.source_id, e.target_type, e.target_id, e.relation_type, e.confidence, e.status, e.evidence
    FROM knowledge_edges e
    WHERE e.workspace_id = ${params.workspaceId} AND e.space_id = ${params.spaceId} AND e.status <> 'deleted'
      AND ((e.source_type = ${params.sourceType} AND e.source_id = ${params.sourceId})
        OR (e.target_type = ${params.sourceType} AND e.target_id = ${params.sourceId}))
      ${LIVE_ENDPOINTS}
    ORDER BY e.confidence DESC, e.updated_at DESC LIMIT ${MAX_EDGE_BUDGET}
  `);
  const graph = await buildFullGraph(result.rows);
  const centerRef = `${params.sourceType}:${params.sourceId}`;
  if (!graph.nodes.some((n) => n.id === params.sourceId)) {
    const [center] = await resolveNodeLabels(new Set([centerRef]));
    if (center) graph.nodes.unshift(center);
  }
  return applyBudget(graph, DEFAULT_EDGE_BUDGET, DEFAULT_NODE_BUDGET, params.sourceId);
}

export async function getSpaceGraph(workspaceId: string, spaceId: string, edgeLimit = DEFAULT_EDGE_BUDGET): Promise<Graph> {
  const capped = Math.min(MAX_EDGE_BUDGET, Math.max(20, Math.floor(edgeLimit)));
  const result = await db.execute<EdgeRow>(sql`
    SELECT e.id, e.source_type, e.source_id, e.target_type, e.target_id, e.relation_type, e.confidence, e.status, e.evidence
    FROM knowledge_edges e
    WHERE e.workspace_id = ${workspaceId} AND e.space_id = ${spaceId} AND e.status <> 'deleted'
      ${LIVE_ENDPOINTS}
    ORDER BY e.confidence DESC, e.updated_at DESC LIMIT ${capped + 1}
  `);
  // +1 row tells us whether more edges exist without scanning the whole table.
  const rows = result.rows.length > capped ? result.rows.slice(0, capped) : result.rows;
  const nodeBudget = Math.min(120, Math.max(DEFAULT_NODE_BUDGET, Math.round(capped * 0.6)));
  const graph = await buildFullGraph(rows);
  graph.truncated = result.rows.length > capped;
  return applyBudget(graph, capped, nodeBudget);
}

export async function getEvidenceCard(edgeId: string): Promise<{ space_id: string; [key: string]: unknown } | null> {
  const result = await db.execute<{ space_id: string; [key: string]: unknown }>(sql`SELECT * FROM knowledge_edges WHERE id = ${edgeId} LIMIT 1`);
  return result.rows[0] ?? null;
}

export async function acceptEdge(edgeId: string, userId: string) {
  const result = await db.execute(sql`UPDATE knowledge_edges SET status = 'confirmed', user_confirmed_by_id = ${userId}, confirmed_at = now(), updated_at = now() WHERE id = ${edgeId} RETURNING *`);
  return result.rows[0] ?? null;
}

export async function rejectEdge(edgeId: string) {
  const result = await db.execute(sql`UPDATE knowledge_edges SET status = 'deleted', updated_at = now() WHERE id = ${edgeId} RETURNING *`);
  return result.rows[0] ?? null;
}

export async function patchEdge(edgeId: string, patch: { relationType?: string; confidence?: number; status?: string }) {
  const clauses: ReturnType<typeof sql>[] = [sql`updated_at = now()`];
  if (patch.relationType !== undefined) clauses.push(sql`relation_type = ${patch.relationType}`);
  if (patch.confidence !== undefined) clauses.push(sql`confidence = ${patch.confidence}`);
  if (patch.status !== undefined) clauses.push(sql`status = ${patch.status}`);
  const result = await db.execute(sql`UPDATE knowledge_edges SET ${sql.join(clauses, sql`, `)} WHERE id = ${edgeId} RETURNING *`);
  return result.rows[0] ?? null;
}

export async function getGraphForEntity(params: { workspaceId: string; spaceId: string; sourceType: string; sourceId: string }) {
  const result = await db.execute(sql`
    SELECT e.* FROM knowledge_edges e
    WHERE e.workspace_id = ${params.workspaceId}
      AND e.space_id = ${params.spaceId}
      AND e.status <> 'deleted'
      AND ((e.source_type = ${params.sourceType} AND e.source_id = ${params.sourceId})
        OR (e.target_type = ${params.sourceType} AND e.target_id = ${params.sourceId}))
      ${LIVE_ENDPOINTS}
    ORDER BY e.confidence DESC, e.updated_at DESC
    LIMIT 100
  `);
  return result.rows;
}

/**
 * M6 — when a Wiki suggestion is accepted, promote the knowledge edge(s) it
 * implies to 'confirmed' so the graph reflects the user's decisions.
 */
export async function confirmEdgesForSuggestion(s: { type: string; payload: Record<string, unknown> }): Promise<void> {
  if (s.type === 'cross_link') {
    const p = s.payload as { sourcePageId?: string; targetPageId?: string };
    if (p.sourcePageId && p.targetPageId) {
      await db.execute(sql`
        UPDATE knowledge_edges SET status = 'confirmed', updated_at = now()
        WHERE source_type = 'page' AND source_id = ${p.sourcePageId}
          AND target_type = 'page' AND target_id = ${p.targetPageId}
          AND relation_type = 'related' AND status <> 'deleted'
      `);
    }
  } else if (s.type === 'topic_proposal') {
    const p = s.payload as { topicId?: string };
    if (p.topicId) {
      await db.execute(sql`
        UPDATE knowledge_edges SET status = 'confirmed', updated_at = now()
        WHERE source_type = 'topic' AND source_id = ${p.topicId}
          AND relation_type = 'covers' AND status <> 'deleted'
      `);
    }
  }
}


/**
 * Rebuild every AI-generated Topic edge from the CURRENT set of active Topics.
 *
 * Old `covers` edges were produced by the retired fragment pipeline and point
 * at archived Topics (their evidence even names deleted candidates). User
 * decisions — page<->page `related` edges, especially `confirmed` ones — are
 * preserved. Only `covers` and topic<->topic `related` edges are regenerated.
 */
export async function rebuildTopicGraphEdges(spaceId?: string) {
  const scope = spaceId ? sql`AND space_id = ${spaceId}::uuid` : sql``;
  const topicScope = spaceId ? sql`AND t.space_id = ${spaceId}::uuid` : sql``;

  const removed = await db.execute(sql`
    DELETE FROM knowledge_edges
    WHERE (relation_type = 'covers'
           OR (source_type = 'topic' AND target_type = 'topic' AND relation_type = 'related'))
      ${scope}
    RETURNING id
  `);

  const result = await db.execute(sql`
    SELECT t.id::text AS id, t.title, t.workspace_id::text AS workspace_id,
           t.space_id::text AS space_id, t.content_json
    FROM wiki_topics t
    WHERE t.lifecycle_status = 'active' ${topicScope}
  `);
  type TopicRow = {
    id: string; title: string; workspace_id: string; space_id: string;
    content_json: { keyPoints?: Array<{ citations?: Array<{ pageId?: string }> }> } | null;
  };
  const topics = result.rows as unknown as TopicRow[];

  const livePages = await db.execute(sql`
    SELECT id::text AS id, space_id::text AS space_id FROM pages WHERE status = 'normal' AND deleted_at IS NULL
  `);
  const pageSpace = new Map<string, string>();
  for (const r of (livePages as unknown as { rows: { id: string; space_id: string }[] }).rows) {
    pageSpace.set(r.id, r.space_id);
  }

  const topicPages = new Map<string, string[]>();
  let covers = 0;
  for (const t of topics) {
    const ids = new Set<string>();
    for (const kp of t.content_json?.keyPoints ?? []) {
      for (const c of kp.citations ?? []) {
        if (c.pageId && pageSpace.has(c.pageId)) ids.add(c.pageId);
      }
    }
    const pagesForTopic = [...ids];
    topicPages.set(t.id, pagesForTopic);
    const citationCount = (t.content_json?.keyPoints ?? []).reduce(
      (n, kp) => n + (kp.citations?.length ?? 0), 0);
    for (const pageId of pagesForTopic) {
      await db.execute(sql`
        INSERT INTO knowledge_edges(
          workspace_id, space_id, source_type, source_id, target_type, target_id,
          relation_type, confidence, evidence, status, created_by
        ) VALUES (
          ${t.workspace_id}::uuid, ${t.space_id}::uuid, 'topic', ${t.id}::uuid,
          'page', ${pageId}::uuid, 'covers',
          ${Math.min(95, 60 + citationCount * 5)},
          ${JSON.stringify({
            source: 'topic-synthesis-v2', topicTitle: t.title,
            citedPages: pagesForTopic.length, citationCount
          })}::jsonb, 'suggested', 'graph-rebuild'
        )
        ON CONFLICT (workspace_id, space_id, source_type, source_id, target_type, target_id, relation_type)
          WHERE status <> 'deleted'
        DO UPDATE SET updated_at = now(), confidence = EXCLUDED.confidence, evidence = EXCLUDED.evidence
      `);
      covers++;
    }
  }

  // Topics citing the same page are related; keep the pairs bounded and
  // deterministic so the graph stays readable.
  const byPage = new Map<string, Array<{ id: string; workspaceId: string; spaceId: string }>>();
  const meta = new Map(topics.map((t) => [t.id, t]));
  for (const [topicId, pids] of topicPages) {
    const t = meta.get(topicId)!;
    for (const pid of pids) {
      if (!byPage.has(pid)) byPage.set(pid, []);
      byPage.get(pid)!.push({ id: topicId, workspaceId: t.workspace_id, spaceId: t.space_id });
    }
  }
  const pairSeen = new Set<string>();
  let related = 0;
  for (const [pageId, group] of byPage) {
    if (group.length < 2 || group.length > 8) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        if (a.spaceId !== b.spaceId) continue;
        const key = [a.id, b.id].sort().join('|');
        if (pairSeen.has(key)) continue;
        pairSeen.add(key);
        await db.execute(sql`
          INSERT INTO knowledge_edges(
            workspace_id, space_id, source_type, source_id, target_type, target_id,
            relation_type, confidence, evidence, status, created_by
          ) VALUES (
            ${a.workspaceId}::uuid, ${a.spaceId}::uuid, 'topic', ${a.id}::uuid,
            'topic', ${b.id}::uuid, 'related', 70,
            ${JSON.stringify({ source: 'shared-evidence', sharedPages: [pageId] })}::jsonb,
            'suggested', 'graph-rebuild'
          )
          ON CONFLICT (workspace_id, space_id, source_type, source_id, target_type, target_id, relation_type)
            WHERE status <> 'deleted'
          DO NOTHING
        `);
        related++;
      }
    }
  }
  return { removed: removed.rows?.length ?? 0, topics: topics.length, covers, related };
}
