import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db/client';
import {
  navGroups, navLinks, pageRevisions, pages, projects,
  tasks, topicSources, wikiTopics
} from '@zhipane/db';
import {
  BACKUP_TABLES, createBackupDump, backupFilePathFromKey, readBackupPayload, restoreBackup
} from '../services/backup.service';
import { cleanDb, makeSpace, makeUser, makeWorkspace, makeApp, sessionCookie } from './test-utils';

/** Insert the rows that exercise child tables without a workspace_id column. */
async function seedWorkspace(owner: { id: string }, name: string) {
  const ws = await makeWorkspace(owner, name);
  const sp = await makeSpace(ws, owner);
  const [page] = await db.insert(pages).values({
    workspaceId: ws.id, spaceId: sp.id, title: `${name} page`,
    createdById: owner.id, updatedById: owner.id
  }).returning();
  await db.insert(pageRevisions).values({
    pageId: page.id, contentVersion: 2, title: `${name} revision`,
    contentJson: { type: 'doc', content: [] }, textContent: '', createdById: owner.id
  });
  const [topic] = await db.insert(wikiTopics).values({
    workspaceId: ws.id, spaceId: sp.id, title: `${name} topic`
  }).returning();
  await db.insert(topicSources).values({ topicId: topic.id, pageId: page.id });
  const [group] = await db.insert(navGroups).values({ workspaceId: ws.id, title: `${name} group` }).returning();
  await db.insert(navLinks).values({ groupId: group.id, name: `${name} link`, url: 'https://example.com' });
  await db.insert(projects).values({ workspaceId: ws.id, name: `${name} project` });
  await db.insert(tasks).values({ workspaceId: ws.id, title: `${name} task`, createdById: owner.id });
  return ws;
}

describe('createBackupDump', () => {
  beforeEach(async () => { await cleanDb(); });

  it('exports every declared table without SQL errors', async () => {
    const user = await makeUser();
    const ws = await seedWorkspace(user, 'backup');

    const { payload, sizeBytes } = await createBackupDump(ws.id);

    expect(Object.keys(payload.tables).sort()).toEqual(BACKUP_TABLES.map((t) => t.name).sort());
    for (const table of BACKUP_TABLES) {
      expect(Array.isArray(payload.tables[table.name])).toBe(true);
    }
    expect(payload.tables.workspaces).toHaveLength(1);
    expect(payload.tables.pages).toHaveLength(1);
    expect(payload.tables.page_revisions).toHaveLength(1);
    expect(payload.tables.topic_sources).toHaveLength(1);
    expect(payload.tables.nav_links).toHaveLength(1);
    expect(payload.tables.tasks).toHaveLength(1);
    expect(sizeBytes).toBeGreaterThan(0);
  });

  it('scopes child tables through their parent workspace', async () => {
    const user = await makeUser();
    const own = await seedWorkspace(user, 'own');
    await seedWorkspace(user, 'other');

    const { payload } = await createBackupDump(own.id);

    expect(payload.tables.workspaces).toHaveLength(1);
    expect(payload.tables.tasks).toHaveLength(1);
    expect(payload.tables.page_revisions).toHaveLength(1);
    expect(payload.tables.topic_sources).toHaveLength(1);
    expect(payload.tables.nav_links).toHaveLength(1);
    expect(JSON.stringify(payload.tables)).toContain('own task');
    expect(JSON.stringify(payload.tables)).not.toContain('other task');
  });
});

describe('T1-4 backup storage key and restore workspace binding', () => {
  beforeEach(async () => { await cleanDb(); });

  it('stores only a filename and rejects path traversal in storage keys', async () => {
    const app = makeApp();
    const user = await makeUser('backup-key@example.com');
    const ws = await makeWorkspace(user, 'ws');
    const cookie = await sessionCookie(user);
    const created = await app.request('/api/backups?workspaceId=' + ws.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ includeSecrets: false })
    });
    expect(created.status).toBe(200);
    const { backup } = await created.json() as { backup: { storageKey: string } };
    expect(backup.storageKey).toMatch(/^[0-9a-f-]{36}\.json$/i);
    expect(backup.storageKey).not.toContain('/');
    expect(backup.storageKey).not.toContain('..');
    expect(readBackupPayload(backup.storageKey).backupVersion).toBe(1);
    expect(() => backupFilePathFromKey('../../evil.json')).toThrow();

    const listed = await app.request('/api/backups', { headers: { cookie } });
    const { backups } = await listed.json() as { backups: Array<Record<string, unknown>> };
    expect(backups).toHaveLength(1);
    expect(backups[0]).toHaveProperty('createdById', user.id);
    expect(backups[0]).toHaveProperty('storageKey', backup.storageKey);
  });

  it('refuses in-app JSON restore at the service and HTTP layers', async () => {
    const app = makeApp();
    const user = await makeUser('backup-restore@example.com');
    const wsA = await makeWorkspace(user, 'wsA');
    const wsB = await makeWorkspace(user, 'wsB');
    const cookie = await sessionCookie(user);
    const created = await app.request('/api/backups?workspaceId=' + wsA.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ includeSecrets: false })
    });
    const { backup } = await created.json() as { backup: { id: string; storageKey: string } };

    await expect(restoreBackup(backup.storageKey, wsB.id)).rejects.toThrow(/workspace does not match/i);
    const res = await app.request('/api/backups/restore?workspaceId=' + wsB.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ backupId: backup.id })
    });
    expect(res.status).toBe(410);
    const same = await app.request('/api/backups/restore?workspaceId=' + wsA.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ backupId: backup.id })
    });
    expect(same.status).toBe(410);
  });
});
