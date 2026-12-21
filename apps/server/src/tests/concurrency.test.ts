import { describe, expect, it, beforeEach } from 'vitest';
import { cleanDb, makeApp, makeUser, makeWorkspace, makeSpace, sessionCookie, db, sql } from './test-utils';
import { tasks, users } from '@zhipane/db';
import { completeTask } from '../services/task-write.service';

describe('phase1 concurrent page save', () => {
  let app: ReturnType<typeof makeApp>;
  let cookie: string;
  let pageId: string;

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
    const u = await makeUser('conc@example.com');
    const ws = await makeWorkspace(u, 'ws');
    const sp = await makeSpace(ws, u, 'sp');
    cookie = await sessionCookie(u);
    const res = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ spaceId: sp.id, title: 'original' })
    });
    expect(res.status).toBe(201);
    pageId = (await res.json()).page.id;
  });

  it('only one concurrent save succeeds; the other gets 409', async () => {
    const body = JSON.stringify({
      title: 'updated',
      contentJson: { type: 'doc', content: [] },
      textContent: 'updated',
      contentVersion: 1,
      autosave: false
    });
    const headers = { 'Content-Type': 'application/json', cookie };

    // Fire two saves with the same (stale) version concurrently.
    const [r1, r2] = await Promise.all([
      app.request(`/api/pages/${pageId}`, { method: 'PUT', headers, body }),
      app.request(`/api/pages/${pageId}`, { method: 'PUT', headers, body })
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Exactly one new revision was recorded.
    const rev = await app.request(`/api/pages/${pageId}/revisions`, { headers: { cookie } });
    const revisions = (await rev.json()).revisions;
    expect(revisions.length).toBe(1);
  });
});

describe('T1-4 task completion concurrency', () => {
  beforeEach(async () => { await cleanDb(); });

  it('derives only one recurring instance when completion races', async () => {
    const user = await makeUser('task-conc@example.com');
    const ws = await makeWorkspace(user, 'ws');
    const [recurring] = await db.insert(tasks).values({
      workspaceId: ws.id, createdById: user.id, title: 'monthly',
      status: 'today', recurrenceUnit: 'month', recurrenceInterval: 1,
      startDate: new Date('2026-01-31T09:00:00.000Z')
    }).returning();

    const scope = { userId: user.id, workspaceId: ws.id };
    const results = await Promise.all([completeTask(recurring.id, scope), completeTask(recurring.id, scope)]);
    expect(results.filter(Boolean)).toHaveLength(1);

    const all = await db.select().from(tasks);
    expect(all).toHaveLength(2);
    expect(all.filter((t) => t.parentTaskId === recurring.id)).toHaveLength(1);
  });
});

describe('T1-4 tasks list pagination and date window', () => {
  let app: ReturnType<typeof makeApp>;
  let cookie: string;
  let workspaceId: string;

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
    const user = await makeUser('task-page@example.com');
    const ws = await makeWorkspace(user, 'ws');
    workspaceId = ws.id;
    cookie = await sessionCookie(user);
  });

  it('honours limit with a hard cap of 500', async () => {
    const owner = await db.insert(users).values({
      email: 'bulk-owner@example.com', name: 'bulk', passwordHash: 'x'
    }).returning();
    await db.insert(tasks).values(
      Array.from({ length: 501 }, (_, i) => ({
        workspaceId, createdById: owner[0].id, title: `task-${i}`
      }))
    );

    const get = (limit: number) => app.request(`/api/tasks?workspaceId=${workspaceId}&limit=${limit}`, {
      headers: { cookie }
    });
    expect((await (await get(2)).json() as { tasks: unknown[] }).tasks).toHaveLength(2);
    expect((await (await get(999)).json() as { tasks: unknown[] }).tasks).toHaveLength(500);
    expect((await (await get(0)).json() as { tasks: unknown[] }).tasks.length).toBeGreaterThan(0);
  });

  it('filters by from/to dates', async () => {
    const owner = await db.execute<{ id: string }>(sql`SELECT id FROM users LIMIT 1`);
    await db.insert(tasks).values([
      { workspaceId, createdById: owner.rows[0].id, title: 'in-window', startDate: new Date('2026-03-10T10:00:00Z') },
      { workspaceId, createdById: owner.rows[0].id, title: 'out-of-window', startDate: new Date('2026-02-01T10:00:00Z') }
    ]);
    const res = await app.request(
      `/api/tasks?workspaceId=${workspaceId}&from=2026-03-01T00:00:00Z&to=2026-03-31T23:59:59Z`,
      { headers: { cookie } }
    );
    const body = await res.json() as { tasks: Array<{ title: string }> };
    expect(body.tasks.map((t) => t.title)).toEqual(['in-window']);
  });
});
