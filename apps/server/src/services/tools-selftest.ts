import type { PoolClient } from 'pg';
import { pool } from '../db/client';
import { TOOLS, schemas } from '../mcp/tools';
import { buildTaskInsert, buildTaskUpdate, taskCreateSchema } from './task-write.service';

/**
 * Startup / CI smoke test for MCP write tools.
 *
 * `/health` used to be "green" while tasks_create failed 100% of the time,
 * because nothing exercised the write path. Two layers of checks:
 *   1. Every write tool's descriptor + Zod schema must accept a minimal valid
 *      payload (catches broken schemas / missing defaults).
 *   2. The exact SQL the shared task service generates is executed inside a
 *      BEGIN ... ROLLBACK transaction, so enum/text casts, missing columns and
 *      constraint regressions fail loudly with zero persisted rows.
 */

export interface ToolsSelfTest {
  pass: number;
  fail: number;
  lastRun: string;
  failures: Array<{ tool: string; error: string }>;
  /** Tools whose DB probe was skipped (no workspace/user seeded yet). */
  skipped: string[];
}

const U = '00000000-0000-0000-0000-000000000000';

/**
 * Minimal legal payloads for the canonical (advertised) write tools — never
 * executed, only schema-parsed. Keys MUST match `TOOLS[].name`: pre-consolidation
 * aliases are not advertised and would silently skip the layer-1 check.
 */
export const SELFTEST_ARGS: Record<string, Record<string, unknown>> = {
  kb_create_page: { spaceId: U, title: '__selftest__' },
  kb_update_page: { pageId: U, contentVersion: 1 },
  kb_insert_blocks: { pageId: U, blocks: [{ type: 'paragraph', text: '__selftest__' }] },
  kb_upload_asset: { pageId: U, fileName: 'x.png', mimeType: 'image/png', base64: 'AAAA' },
  kb_manage_page: { action: 'archive', pageId: U },
  kb_manage_space: { action: 'create', workspaceId: U, name: '__selftest__' },
  tasks_create: { title: '__selftest__' },
  tasks_update: { id: U },
  tasks_manage: { action: 'complete', taskId: U },
  tasks_submit_output: { taskId: U, title: '__selftest__' },
  wiki_ingest: { pageId: U },
  wiki_writeback: { workspaceId: U, spaceId: U, title: '__selftest__', content: '__selftest__' },
  ai_submit_job: { jobId: U, outcome: 'succeeded', result: { topics: [{ title: '__selftest__' }] } },
  ai_reindex: {}
};

let lastResult: ToolsSelfTest = { pass: 0, fail: 0, lastRun: '', failures: [], skipped: [] };

export function getToolsSelfTest(): ToolsSelfTest { return lastResult; }

/** Layer 1: descriptor + Zod schema integrity for every write-capable tool. */
export function checkToolSchemas(): { pass: number; failures: ToolsSelfTest['failures'] } {
  const failures: ToolsSelfTest['failures'] = [];
  let pass = 0;
  const writeTools = TOOLS.filter((t) => t.scope.endsWith(':write') || t.name in SELFTEST_ARGS);

  for (const tool of writeTools) {
    const label = `schema:${tool.name}`;
    try {
      if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
        throw new Error('inputSchema must be a JSON Schema object');
      }
      if (typeof tool.run !== 'function') throw new Error('missing run()');
      const schema = schemas[tool.name];
      if (!schema) throw new Error('missing Zod schema');
      const args = SELFTEST_ARGS[tool.name];
      if (!args) throw new Error('missing SELFTEST_ARGS entry');
      schema.parse(args);
      pass++;
    } catch (err) {
      failures.push({ tool: label, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { pass, failures };
}

export async function runToolsSelfTest(): Promise<ToolsSelfTest> {
  const { pass: schemaPass, failures } = checkToolSchemas();
  const skipped: string[] = [];
  let pass = schemaPass;

  // --- layer 2: real production SQL, executed then rolled back -----------
  let client: PoolClient | null = null;
  try {
    const ctx = await pool.query<{ workspace_id: string; user_id: string }>(
      `SELECT w.id AS workspace_id, wm.user_id FROM workspaces w
       JOIN workspace_members wm ON wm.workspace_id = w.id
       ORDER BY w.created_at LIMIT 1`
    );
    const scope = ctx.rows[0];
    if (!scope) {
      skipped.push('db-probe (no workspace/user seeded)');
    } else {
      client = await pool.connect();
      await client.query('BEGIN');
      try {
        const insert = buildTaskInsert(
          { userId: scope.user_id, workspaceId: scope.workspace_id },
          taskCreateSchema.parse({ title: '__selftest__' })
        ).toSQL();
        const inserted = await client.query(insert.sql, insert.params as unknown[]);
        const taskId = inserted.rows[0]?.id as string | undefined;
        if (!taskId) throw new Error('INSERT probe returned no id');
        // A second probe for every status value catches enum regressions.
        for (const status of ['today', 'next', 'waiting', 'someday', 'done', 'scheduled'] as const) {
          const upd = buildTaskUpdate(taskId,
            { userId: scope.user_id, workspaceId: scope.workspace_id },
            { status }
          ).toSQL();
          await client.query(upd.sql, upd.params as unknown[]);
        }
        pass += 2; // insert + update paths
      } catch (err) {
        failures.push({
          tool: 'db-probe:tasks_write',
          error: err instanceof Error ? err.message : String(err)
        });
      } finally {
        await client.query('ROLLBACK');
      }
    }
  } catch (err) {
    failures.push({
      tool: 'db-probe:connect',
      error: err instanceof Error ? err.message : String(err)
    });
  } finally {
    client?.release();
  }

  lastResult = {
    pass,
    fail: failures.length,
    lastRun: new Date().toISOString(),
    failures,
    skipped
  };
  return lastResult;
}

