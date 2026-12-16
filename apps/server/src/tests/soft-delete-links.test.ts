import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { pages, projects, tasks, workspaces } from '@zhipane/db';
import { createApp } from '../app';
import { cleanDb, makeSpace, makeUser, makeWorkspace, sessionCookie } from './test-utils';

describe('soft delete, trash restore and task-page links', () => {
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let user: { id: string };
  let ws: { id: string };
  let sp: { id: string };
  let otherWs: { id: string };
  let otherSp: { id: string };

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    user = await makeUser();
    cookie = await sessionCookie(user);
    ws = await makeWorkspace(user, '知识库 A');
    sp = await makeSpace(ws, user, '空间 A');
    otherWs = await makeWorkspace(user, '知识库 B');
    otherSp = await makeSpace(otherWs, user, '空间 B');
  });

  async function call(path: string, method: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: res.status, body: await res.json() as any };
  }

  async function makePage(workspaceId: string, spaceId: string, title = '笔记') {
    const [page] = await db.insert(pages).values({
      workspaceId, spaceId, title,
      contentJson: { type: 'doc', content: [] },
      textContent: '', ftsTokens: '',
      createdById: user.id, updatedById: user.id
    }).returning();
    return page;
  }

  async function makeTask(workspaceId: string, spaceId: string, title = '任务') {
    const [task] = await db.insert(tasks).values({
      workspaceId, spaceId, title, createdById: user.id
    }).returning();
    return task;
  }

  it('soft-deletes a workspace tree and restores it through /api/trash', async () => {
    const page = await makePage(ws.id, sp.id, '来源笔记');
    const task = await makeTask(ws.id, sp.id, '任务');
    const [project] = await db.insert(projects).values({ workspaceId: ws.id, spaceId: sp.id, name: '项目' }).returning();

    expect((await call(`/api/workspaces/${ws.id}`, 'DELETE')).status).toBe(200);
    expect((await db.select().from(workspaces).where(eq(workspaces.id, ws.id)))[0].deletedAt).toBeTruthy();
    const deletedPage = (await db.select().from(pages).where(eq(pages.id, page.id)))[0];
    expect(deletedPage.deletedAt).toBeTruthy();
    expect(deletedPage.status).toBe('deleted');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0].deletedAt).toBeTruthy();
    expect((await db.select().from(projects).where(eq(projects.id, project.id)))[0].deletedAt).toBeTruthy();

    const trash = await call(`/api/trash?workspaceId=${ws.id}`, 'GET');
    expect(trash.status).toBe(200);
    expect(trash.body.items.map((i: any) => i.entityType)).toEqual(
      expect.arrayContaining(['workspace', 'space', 'page', 'task', 'project'])
    );

    expect((await call('/api/trash/restore', 'POST', { entityType: 'workspace', id: ws.id })).status).toBe(200);
    const restoredPage = (await db.select().from(pages).where(eq(pages.id, page.id)))[0];
    expect(restoredPage.deletedAt).toBeNull();
    expect(restoredPage.status).toBe('normal');
  });

  it('creates, lists and removes typed task-page links with workspace isolation', async () => {
    const page = await makePage(ws.id, sp.id, '来源笔记');
    const task = await makeTask(ws.id, sp.id, '关联任务');
    const otherPage = await makePage(otherWs.id, otherSp.id, '别的知识库');

    const created = await call(`/api/tasks/${task.id}/links?workspaceId=${ws.id}`, 'POST', { pageId: page.id, relationType: 'source' });
    expect(created.status).toBe(201);
    expect(created.body.link.relationType).toBe('source');

    const listed = await call(`/api/tasks/${task.id}/links?workspaceId=${ws.id}`, 'GET');
    expect(listed.status).toBe(200);
    expect(listed.body.links).toHaveLength(1);
    expect(listed.body.links[0].pageId).toBe(page.id);

    const cross = await call(`/api/tasks/${task.id}/links?workspaceId=${ws.id}`, 'POST', { pageId: otherPage.id, relationType: 'reference' });
    expect([400, 403]).toContain(cross.status);

    const byPage = await call(`/api/pages/${page.id}/tasks?workspaceId=${ws.id}`, 'GET');
    expect(byPage.status).toBe(200);
    expect(byPage.body.tasks[0].taskId).toBe(task.id);

    const removed = await call(`/api/tasks/${task.id}/links/${created.body.link.id}?workspaceId=${ws.id}`, 'DELETE');
    expect(removed.status).toBe(200);
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0].pageId).toBeNull();
  });

  it('aggregates project context with its space and output notes', async () => {
    const [project] = await db.insert(projects).values({
      workspaceId: ws.id, spaceId: sp.id, name: '项目'
    }).returning();
    const page = await makePage(ws.id, sp.id, '成果笔记');
    const task = await makeTask(ws.id, sp.id, '交付任务');
    await db.update(tasks).set({ projectId: project.id }).where(eq(tasks.id, task.id));
    expect((await call(`/api/tasks/${task.id}/links?workspaceId=${ws.id}`, 'POST', {
      pageId: page.id, relationType: 'output'
    })).status).toBe(201);

    const context = await call(`/api/tasks/projects/${project.id}/context?workspaceId=${ws.id}`, 'GET');
    expect(context.status).toBe(200);
    expect(context.body.project.id).toBe(project.id);
    expect(context.body.space.id).toBe(sp.id);
    expect(context.body.tasks).toHaveLength(1);
    expect(context.body.outputs).toHaveLength(1);
    expect(context.body.outputs[0].pageId).toBe(page.id);
  });
});
