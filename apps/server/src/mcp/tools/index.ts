import { z } from 'zod';
import { kbSchemas, kbPublicSchemas, kbPublicTools } from './kb';
import { taskSchemas, taskPublicSchemas, taskPublicTools } from './tasks';
import { aiSchemas, aiPublicSchemas, aiPublicTools } from './ai-jobs';
import { wikiSchemas, wikiPublicSchemas, wikiPublicTools } from './wiki';
import { scopeOf, type McpContext, type ToolDef } from './_shared';

export type { McpContext } from './_shared';

const internalSchemas: Record<string, z.ZodTypeAny> = {
  ...kbSchemas, ...taskSchemas, ...aiSchemas, ...wikiSchemas
};
const publicSchemas: Record<string, z.ZodTypeAny> = {
  ...kbPublicSchemas, ...taskPublicSchemas, ...aiPublicSchemas, ...wikiPublicSchemas
};

/** Public schemas win; the old ones stay reachable through LEGACY_ALIASES. */
export const schemas: Record<string, z.ZodTypeAny> = {
  ...internalSchemas, ...publicSchemas
};

/** tools/list advertises exactly these 27 canonical tools. */
export const TOOLS: ToolDef[] = [
  ...kbPublicTools, ...taskPublicTools, ...aiPublicTools, ...wikiPublicTools
];

type Alias = { tool: string; args?: (a: Record<string, unknown>) => Record<string, unknown> };

/**
 * Transparent translation of every pre-consolidation tool name. Old Skill
 * files and in-flight agents keep working while tools/list stays small.
 */
export const LEGACY_ALIASES: Record<string, Alias> = {
  // -------- kb (22)
  kb_list_workspaces: { tool: 'kb_browse', args: () => ({ target: 'workspaces' }) },
  kb_list_spaces: { tool: 'kb_browse', args: (a) => ({ target: 'spaces', workspaceId: a.workspaceId }) },
  kb_get_tree: { tool: 'kb_browse', args: (a) => ({ target: 'tree', spaceId: a.spaceId }) },
  kb_get_page: { tool: 'kb_get_page', args: (a) => ({ ...a, view: 'detail' }) },
  kb_list_revisions: { tool: 'kb_get_page', args: (a) => ({ pageId: a.pageId, view: 'revisions' }) },
  kb_search_pages: { tool: 'kb_search', args: (a) => ({ mode: 'substring', query: a.q, workspaceId: a.workspaceId, limit: a.limit }) },
  kb_search_fulltext: { tool: 'kb_search', args: (a) => ({ ...a, mode: 'fulltext' }) },
  kb_search_semantic: { tool: 'kb_search', args: (a) => ({ ...a, mode: 'semantic' }) },
  kb_search_hybrid: { tool: 'kb_search', args: (a) => ({ ...a, mode: 'hybrid' }) },
  kb_rag_ask: { tool: 'kb_rag_ask' },
  kb_create_page: { tool: 'kb_create_page' },
  kb_update_page: { tool: 'kb_update_page' },
  kb_insert_blocks: { tool: 'kb_insert_blocks' },
  kb_upload_asset: { tool: 'kb_upload_asset' },
  kb_move_page: { tool: 'kb_manage_page', args: (a) => ({ ...a, action: 'move' }) },
  kb_archive_page: { tool: 'kb_manage_page', args: (a) => ({ ...a, action: 'archive' }) },
  kb_unarchive_page: { tool: 'kb_manage_page', args: (a) => ({ ...a, action: 'unarchive' }) },
  kb_delete_page: { tool: 'kb_manage_page', args: (a) => ({ ...a, action: 'delete' }) },
  kb_restore_revision: { tool: 'kb_manage_page', args: (a) => ({ ...a, action: 'restore_revision' }) },
  kb_create_space: { tool: 'kb_manage_space', args: (a) => ({ ...a, action: 'create' }) },
  kb_rename_space: { tool: 'kb_manage_space', args: (a) => ({ ...a, action: 'rename' }) },
  kb_archive_space: { tool: 'kb_manage_space', args: (a) => ({ ...a, action: 'archive' }) },
  // -------- tasks / projects / calendar (15)
  tasks_list: { tool: 'tasks_list', args: (a) => ({ ...a, view: 'list' }) },
  tasks_calendar: { tool: 'tasks_list', args: (a) => ({ view: 'calendar', from: a.from, to: a.to, workspaceId: a.workspaceId }) },
  tasks_get: { tool: 'tasks_get', args: (a) => ({ taskId: a.id, includeContext: false }) },
  tasks_get_context: { tool: 'tasks_get', args: (a) => ({ taskId: a.taskId, includeContext: true }) },
  tasks_list_projects: { tool: 'projects_get', args: (a) => ({ workspaceId: a.workspaceId }) },
  projects_get_context: { tool: 'projects_get', args: (a) => ({ projectId: a.projectId }) },
  calendar_get_feed_url: { tool: 'calendar_get_feed_url' },
  tasks_create: { tool: 'tasks_create' },
  tasks_update: { tool: 'tasks_update' },
  tasks_move: { tool: 'tasks_update' },
  tasks_delete: { tool: 'tasks_manage', args: (a) => ({ action: 'delete', taskId: a.id, idempotencyKey: a.idempotencyKey }) },
  tasks_complete: { tool: 'tasks_manage', args: (a) => ({ action: 'complete', taskId: a.id, idempotencyKey: a.idempotencyKey }) },
  tasks_link_page: { tool: 'tasks_manage', args: (a) => ({ ...a, action: 'link_page' }) },
  tasks_unlink_page: { tool: 'tasks_manage', args: (a) => ({ ...a, action: 'unlink_page' }) },
  tasks_submit_output: { tool: 'tasks_submit_output' },
  // -------- external AI jobs (8 original + heartbeat)
  ai_get_mode: { tool: 'ai_jobs_inspect', args: () => ({ view: 'mode' }) },
  ai_list_jobs: { tool: 'ai_jobs_inspect', args: () => ({ view: 'list' }) },
  ai_get_job_payload: { tool: 'ai_jobs_inspect', args: (a) => ({ view: 'payload', jobId: a.jobId }) },
  ai_get_job_result: { tool: 'ai_jobs_inspect', args: (a) => ({ view: 'result', jobId: a.jobId }) },
  ai_claim_job: { tool: 'ai_claim_job', args: (a) => ({ action: 'claim', idempotencyKey: a.idempotencyKey }) },
  ai_heartbeat_job: { tool: 'ai_claim_job', args: (a) => ({ action: 'heartbeat', jobId: a.jobId }) },
  ai_submit_result: { tool: 'ai_submit_job', args: (a) => ({ jobId: a.jobId, outcome: 'succeeded', result: a.result, idempotencyKey: a.idempotencyKey }) },
  ai_fail_job: { tool: 'ai_submit_job', args: (a) => ({ jobId: a.jobId, outcome: 'failed', reason: a.reason, idempotencyKey: a.idempotencyKey }) },
  ai_reindex: { tool: 'ai_reindex' },
  // -------- wiki (7)
  wiki_search_topics: { tool: 'wiki_search_topics' },
  wiki_read_topic: { tool: 'wiki_read', args: (a) => ({ ...a, target: 'topic' }) },
  wiki_get_evidence: { tool: 'wiki_read', args: (a) => ({ ...a, target: 'evidence' }) },
  wiki_get_job: { tool: 'wiki_status', args: (a) => ({ view: 'job', jobId: a.jobId }) },
  wiki_lint: { tool: 'wiki_status', args: (a) => ({ view: 'lint', spaceId: a.spaceId }) },
  wiki_ingest: { tool: 'wiki_ingest' },
  wiki_writeback: { tool: 'wiki_writeback' }
};

export function toolDescriptors() {
  return TOOLS.map((t) => ({
    name: t.name, description: t.description, inputSchema: t.inputSchema
  }));
}

export async function callTool(c: McpContext, name: string, args: Record<string, unknown>) {
  const alias = !TOOLS.some((t) => t.name === name) ? LEGACY_ALIASES[name] : undefined;
  const canonical = alias?.tool ?? name;
  const tool = TOOLS.find((t) => t.name === canonical);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  // Check dryRun BEFORE alias.args(): legacy mappers build fresh objects and
  // would otherwise drop the flag, turning a preview into a real write/delete.
  const isDryRun = args?.dryRun === true;
  const { dryRun: _dry, ...cleanArgs } = args ?? {};
  const payload = alias?.args ? alias.args(cleanArgs) : cleanArgs;

  // Gate every tool call centrally: a tool that forgot its own scopeOf must
  // not become an unscoped capability of a low-privilege token.
  scopeOf(c, tool.scope);
  if (isDryRun) {
    const validated = publicSchemas[tool.name].parse(payload);
    return {
      dryRun: true, tool: name, validated,
      note: '参数校验通过；未执行写操作，未产生任何实体'
    };
  }
  return tool.run(c, payload);
}
