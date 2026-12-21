import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import { db, pool } from '../db/client';

const BACKUP_DIR = join(process.cwd(), 'data', 'backups');
const BACKUP_VERSION = 1;

interface BackupTable {
  /** Physical table name — also the key used in the backup payload. */
  name: string;
  /** Workspace scope predicate. Never assume a workspace_id column exists. */
  scope: (workspaceId: string) => SQL;
}

/** Tables exported in a workspace backup, ordered to respect FK dependencies. */
export const BACKUP_TABLES: readonly BackupTable[] = [
  { name: 'workspaces', scope: (id) => sql`id = ${id}` },
  { name: 'spaces', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'pages', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'page_revisions', scope: (id) => sql`page_id IN (SELECT id FROM pages WHERE workspace_id = ${id})` },
  { name: 'document_chunks', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'attachments', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'wiki_topics', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'wiki_domains', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'topic_sources', scope: (id) => sql`topic_id IN (SELECT id FROM wiki_topics WHERE workspace_id = ${id})` },
  { name: 'topic_claims', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'knowledge_edges', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'llm_suggestions', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'rag_sessions', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'projects', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'tasks', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'task_page_links', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'nav_groups', scope: (id) => sql`workspace_id = ${id}` },
  { name: 'nav_links', scope: (id) => sql`group_id IN (SELECT id FROM nav_groups WHERE workspace_id = ${id})` },
  { name: 'nav_search_engines', scope: (id) => sql`workspace_id = ${id}` }
];

export interface BackupPayload {
  backupVersion: number;
  createdAt: string;
  appVersion: string;
  tables: Record<string, Record<string, unknown>[]>;
}

const BACKUP_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

/** Business error: wrong workspace is a bad request, never a server fault. */
export class BackupWorkspaceMismatchError extends Error {
  constructor(message = 'Backup workspace does not match the target workspace') {
    super(message);
    this.name = 'BackupWorkspaceMismatchError';
  }
}

/** Only a plain filename is ever persisted / accepted as a storage key. */
export function backupFileName(backupId: string): string {
  const name = `${backupId}.json`;
  if (!BACKUP_FILE_RE.test(name)) throw new Error('Invalid backup id');
  return name;
}

/** Resolve a stored filename to a path inside BACKUP_DIR, rejecting traversal. */
export function backupFilePathFromKey(storageKey: string): string {
  if (basename(storageKey) !== storageKey || !BACKUP_FILE_RE.test(storageKey)) {
    throw new Error('Invalid backup storage key');
  }
  return join(BACKUP_DIR, storageKey);
}

export function backupFilePath(backupId: string): string {
  return join(BACKUP_DIR, backupFileName(backupId));
}

/** Dump workspace tables into a JSON-serializable payload. */
export async function createBackupDump(workspaceId: string): Promise<{ payload: BackupPayload; sizeBytes: number }> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const { name, scope } of BACKUP_TABLES) {
    const rows = await db.execute(
      sql`SELECT * FROM ${sql.identifier(name)} WHERE ${scope(workspaceId)}`
    );
    tables[name] = rows.rows as Record<string, unknown>[];
  }
  const payload: BackupPayload = {
    backupVersion: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: process.env.npm_package_version ?? '0.1.0',
    tables
  };
  const sizeBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  return { payload, sizeBytes };
}

/** Persist a backup payload to disk and return a filename-only storage key. */
export function storeBackupPayload(backupId: string, payload: BackupPayload): string {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const filePath = backupFilePath(backupId);
  writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return backupFileName(backupId);
}

/** Read and validate a backup payload from disk. */
export function readBackupPayload(storageKey: string): BackupPayload {
  const filePath = backupFilePathFromKey(storageKey);
  if (!existsSync(filePath)) throw new Error('Backup file not found');
  const payload = JSON.parse(readFileSync(filePath, 'utf8')) as BackupPayload;
  if (payload.backupVersion !== BACKUP_VERSION) {
    throw new Error(`Unsupported backup version: ${payload.backupVersion}`);
  }
  return payload;
}

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/** Restore workspace tables from a backup payload via upserts. */
export async function restoreBackup(
  storageKey: string, expectedWorkspaceId?: string
): Promise<{ restored: Record<string, number> }> {
  const payload = readBackupPayload(storageKey);
  if (expectedWorkspaceId) {
    const workspaceRows = payload.tables.workspaces ?? [];
    if (workspaceRows.length !== 1 || workspaceRows[0].id !== expectedWorkspaceId) {
      throw new BackupWorkspaceMismatchError();
    }
    for (const [name, rows] of Object.entries(payload.tables)) {
      if (name === 'workspaces') continue;
      for (const row of rows) {
        const rowWorkspaceId = row.workspace_id;
        if (rowWorkspaceId != null && rowWorkspaceId !== expectedWorkspaceId) {
          throw new BackupWorkspaceMismatchError(`Backup table ${name} contains a foreign workspace row`);
        }
      }
    }
  }
  const restored: Record<string, number> = {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const { name } of BACKUP_TABLES) {
      const rows = payload.tables[name] ?? [];
      restored[name] = rows.length;
      for (const row of rows) {
        const cols = Object.keys(row).filter((c) => IDENT_RE.test(c));
        if (cols.length === 0) continue;
        const values = cols.map((c) => row[c]);
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
        const setClause = cols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ');
        await client.query(
          `INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders}) ON CONFLICT (id) DO UPDATE SET ${setClause}`,
          values
        );
      }
    }
    await client.query('COMMIT');
    return { restored };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
