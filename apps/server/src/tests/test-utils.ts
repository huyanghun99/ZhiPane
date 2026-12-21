import { readdirSync } from 'node:fs';
import { createApp } from '../app';
import { db, pool } from '../db/client';
import { users, workspaces, workspaceMembers, spaces, spaceMembers } from '@zhipane/db';
import { createSession } from '../middleware/auth';
import { hashPassword } from '../utils/password';
import { sql } from 'drizzle-orm';

const TEST_SCHEMA = 'public';

let dbChecked = false;

/**
 * Verify that the isolated test database was prepared by the integration
 * entry point and that every on-disk migration is in the ledger. A stale
 * database (e.g. missing 0037) is a hard error, never a silent skip.
 */
export async function ensureDb(): Promise<void> {
  if (dbChecked) return;
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('ensureDb/cleanDb may only run with NODE_ENV=test');
  }
  let ready = false;
  let migrationIssue = '';
  try {
    const { rows } = await pool.query<{ name: string | null }>(
      'SELECT to_regclass($1)::text AS name',
      [`${TEST_SCHEMA}.schema_migrations`]
    );
    if (rows[0]?.name) {
      const ledger = await pool.query<{ filename: string }>(
        `SELECT filename FROM "${TEST_SCHEMA}"."schema_migrations"`
      );
      const onDisk = readdirSync(new URL('../db/migrations', import.meta.url))
        .filter((f) => f.endsWith('.sql')).sort();
      const applied = new Set(ledger.rows.map((r) => r.filename));
      const missing = onDisk.filter((f) => !applied.has(f));
      const extra = [...applied].filter((f) => !onDisk.includes(f));
      ready = (ledger.rowCount ?? 0) > 0 && missing.length === 0 && extra.length === 0;
      if (missing.length) migrationIssue = `missing migrations: ${missing.join(', ')}`;
      else if (extra.length) migrationIssue = `unknown migrations: ${extra.join(', ')}`;
    }
  } catch {
    ready = false;
  }
  if (!ready) {
    throw new Error(
      `Test database is not prepared${migrationIssue ? ` (${migrationIssue})` : ''}. ` +
      'Run `pnpm --filter @zhipane/server test:integration` ' +
      '(or `node apps/server/scripts/prepare-test-db.mjs`) before integration tests.'
    );
  }
  dbChecked = true;
}

/**
 * Truncate every table (except the migration ledger) in one statement.
 * Table names come from database metadata and are escaped as identifiers, so
 * only objects in the isolated test database's target schema are touched.
 */
export async function cleanDb(): Promise<void> {
  await ensureDb();
  const { rows } = await pool.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_migrations' ORDER BY tablename`,
    [TEST_SCHEMA]
  );
  if (rows.length === 0) return;
  const targets = rows
    .map(({ tablename }) => `"${TEST_SCHEMA}"."${tablename.replace(/"/g, '""')}"`)
    .join(', ');
  await pool.query(`TRUNCATE TABLE ${targets} RESTART IDENTITY CASCADE`);
}

// Argon2 hashing stays real (production algorithm unchanged); the pure test
// fixture hash is computed once per process instead of once per user.
let testPasswordHash: Promise<string> | undefined;
function getTestPasswordHash(): Promise<string> {
  if (!testPasswordHash) testPasswordHash = hashPassword('password123');
  return testPasswordHash;
}

export function makeApp() {
  return createApp();
}

export async function makeUser(email = `u_${Math.random().toString(36).slice(2)}@example.com`, name = 'tester') {
  const passwordHash = await getTestPasswordHash();
  const [u] = await db.insert(users).values({ email, name, passwordHash }).returning();
  return u;
}

export async function makeWorkspace(user: { id: string }, name = 'ws') {
  const [ws] = await db.insert(workspaces).values({ name }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: 'owner' });
  return ws;
}

export async function makeSpace(
  ws: { id: string },
  user: { id: string },
  name = 'sp',
  aiPrivacyPolicy: 'inherit_workspace' | 'cloud_allowed' | 'local_only' | 'disabled' = 'cloud_allowed'
) {
  const [sp] = await db.insert(spaces).values({ workspaceId: ws.id, name, aiPrivacyPolicy }).returning();
  await db.insert(spaceMembers).values({ spaceId: sp.id, userId: user.id, role: 'admin' });
  return sp;
}

export async function sessionCookie(user: { id: string }): Promise<string> {
  const token = await createSession(user.id, 'test-agent', '127.0.0.1');
  return `zhipane_session=${token}`;
}

export function cookieFromResponse(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0];
}

export async function runPendingJob(): Promise<boolean> {
  const { runOneJob } = await import('../services/job-runner');
  return runOneJob();
}

export { db, sql };
