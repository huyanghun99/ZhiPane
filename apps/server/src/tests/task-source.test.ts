import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { pages, spaceMembers, taskPageLinks, tasks } from '@zhipane/db';
import { db } from '../db/client';
import { cleanDb, makeSpace, makeUser, makeWorkspace, sessionCookie } from './test-utils';
import { createApp } from '../app';
import { TaskSourceError, createTaskFromBlock } from '../services/task-source.service';
import * as taskSourceRepo from '../repositories/task-source.repository';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function docWithTodos() {
  const item = (text: string, id: string, checked = false) => ({
    type: 'taskItem',
    attrs: { checked, sourceBlockId: id },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
  });
  return {
    type: 'doc',
    content: [{ type: 'taskList', content: [item('整理会议纪要', A), item('已完成的待办', B, true)] }]
  };
}

async function createPage(workspaceId: string, spaceId: string, userId: string) {
  const [page] = await db.insert(pages).values({
    workspaceId, spaceId, title: '会议笔记',
    contentJson: docWithTodos(), textContent: '整理会议纪要', ftsTokens: '',
    contentVersion: 1, createdById: userId, updatedById: userId
  }).returning();
  return page;
}

async function expectStatus(fn: () => Promise<unknown>, status: number) {
  try {
    await fn();
    throw new Error('expected rejection');
  } catch (err) {
    expect(err).toBeInstanceOf(TaskSourceError);
    expect((err as TaskSourceError).status).toBe(status);
  }
}

describe('createTaskFromBlock (idempotent source conversion)', () => {
  let user: { id: string };
  let ws: { id: string };
  let sp: { id: string };
  let page: Awaited<ReturnType<typeof createPage>>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    await cleanDb();
    user = await makeUser();
    ws = await makeWorkspace(user, '来源工作区');
    sp = await makeSpace(ws, user, '空间');
    page = await createPage(ws.id, sp.id, user.id);
  });

  const input = (sourceBlockId = A, contentVersion = 1, pageId = page.id, userId = user.id) => ({
    userId, pageId, sourceBlockId, contentVersion
  });

  it('creates from the unchecked todo (inbox) and reuses the same task', async () => {
    const first = await createTaskFromBlock(input());
    expect(first.reused).toBe(false);
    expect(first.task.title).toBe('整理会议纪要');
    expect(first.task.status).toBe('inbox');
    expect(first.task.spaceId).toBe(sp.id);
    expect(first.source).toEqual({ pageId: page.id, sourceBlockId: A });

    const second = await createTaskFromBlock(input(A, 99));
    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(await db.select().from(tasks)).toHaveLength(1);
    const [link] = await db.select().from(taskPageLinks);
    expect(link.sourceBlockId).toBe(A);
    expect(link.relationType).toBe('source');
  });

  it('creates a checked todo as done with progress and completedAt', async () => {
    const created = await createTaskFromBlock(input(B));
    expect(created.task.status).toBe('done');
    expect(created.task.progress).toBe(100);
    expect(created.task.completedAt).toBeTruthy();
  });

  it('concurrent conversions share one task and one link', async () => {
    const [a, b, c] = await Promise.all([
      createTaskFromBlock(input()),
      createTaskFromBlock(input()),
      createTaskFromBlock(input())
    ]);
    expect(new Set([a.task.id, b.task.id, c.task.id]).size).toBe(1);
    expect([a.reused, b.reused, c.reused].filter(Boolean)).toHaveLength(2);
    expect(await db.select().from(tasks)).toHaveLength(1);
  });

  it('treats identical titles with different anchors as different tasks', async () => {
    const [same] = await db.insert(pages).values({
      workspaceId: ws.id, spaceId: sp.id, title: '另一篇笔记',
      contentJson: {
        type: 'doc', content: [{ type: 'taskList', content: [
          { type: 'taskItem', attrs: { checked: false, sourceBlockId: A }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '整理会议纪要' }] }] },
          { type: 'taskItem', attrs: { checked: false, sourceBlockId: B }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '整理会议纪要' }] }] }
        ] }]
      },
      textContent: '', ftsTokens: '', contentVersion: 1, createdById: user.id, updatedById: user.id
    }).returning();
    const a = await createTaskFromBlock(input(A, 1, same.id));
    const b = await createTaskFromBlock(input(B, 1, same.id));
    expect(a.task.id).not.toBe(b.task.id);
    expect(await db.select().from(tasks)).toHaveLength(2);
  });

  it('rejects a stale version when no mapping exists and leaves no task', async () => {
    await expectStatus(() => createTaskFromBlock(input(A, 2)), 409);
    expect(await db.select().from(tasks)).toHaveLength(0);
  });

  it('derives workspace and space strictly from the saved page', async () => {
    const other = await makeWorkspace(user, '外部工作区');
    const otherSpace = await makeSpace(other, user, '外部空间');
    const foreignPage = await createPage(other.id, otherSpace.id, user.id);
    const created = await createTaskFromBlock(input(A, 1, foreignPage.id));
    expect(created.task.workspaceId).toBe(other.id);
    expect(created.task.spaceId).toBe(otherSpace.id);
  });

  it('requires edit permission on the page space', async () => {
    const reader = await makeUser();
    await db.insert(spaceMembers).values({ spaceId: sp.id, userId: reader.id, role: 'reader' });
    await expectStatus(() => createTaskFromBlock(input(A, 1, page.id, reader.id)), 403);
  });

  it('rejects a missing source and a duplicate anchor', async () => {
    await expectStatus(() => createTaskFromBlock(input('33333333-3333-4333-8333-333333333333')), 400);
    await db.update(pages).set({
      contentJson: {
        type: 'doc', content: [{ type: 'taskList', content: [
          { type: 'taskItem', attrs: { checked: false, sourceBlockId: A }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '原文' }] }] },
          { type: 'taskItem', attrs: { checked: false, sourceBlockId: A }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '副本' }] }] }
        ] }]
      }
    }).where(eq(pages.id, page.id));
    await expectStatus(() => createTaskFromBlock(input()), 400);
  });

  it('returns 410 for a soft-deleted original task instead of recreating it', async () => {
    const created = await createTaskFromBlock(input());
    await db.update(tasks).set({ deletedAt: new Date() }).where(eq(tasks.id, created.task.id));
    await expectStatus(() => createTaskFromBlock(input()), 410);
    expect(await db.select().from(tasks)).toHaveLength(1);
  });

  it('rolls back the task when the link insert fails', async () => {
    const spy = vi.spyOn(taskSourceRepo, 'insertSourceLink').mockRejectedValueOnce(new Error('link failed'));
    await expect(createTaskFromBlock(input())).rejects.toThrow('link failed');
    expect(spy).toHaveBeenCalled();
    const rows = await db.select().from(tasks).where(and(eq(tasks.workspaceId, ws.id)));
    expect(rows).toHaveLength(0);
  });
});

describe('POST /api/pages/:pageId/tasks/from-block', () => {
  let user: { id: string };
  let ws: { id: string };
  let sp: { id: string };
  let page: Awaited<ReturnType<typeof createPage>>;
  let cookie: string;
  let app: ReturnType<typeof createApp>;

  async function call(path: string, method: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: res.status, body: await res.json() as any };
  }

  beforeEach(async () => {
    await cleanDb();
    user = await makeUser();
    cookie = await sessionCookie(user);
    app = createApp();
    ws = await makeWorkspace(user, '工作区');
    sp = await makeSpace(ws, user, '空间');
    page = await createPage(ws.id, sp.id, user.id);
  });

  it('returns 201 then 200 for a repeated conversion and ignores client-supplied scope', async () => {
    const body = {
      sourceBlockId: A, contentVersion: 1,
      workspaceId: '99999999-9999-4999-8999-999999999999',
      spaceId: '88888888-8888-4888-8888-888888888888', title: '伪造标题'
    };
    const first = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', body);
    expect(first.status).toBe(201);
    expect(first.body.reused).toBe(false);
    expect(first.body.task.title).toBe('整理会议纪要');
    expect(first.body.task.workspaceId).toBe(ws.id);
    expect(first.body.source).toEqual({ pageId: page.id, sourceBlockId: A });

    const second = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', body);
    expect(second.status).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.task.id).toBe(first.body.task.id);
  });

  it('validates the body and maps stale/deleted errors to 409/410', async () => {
    const bad = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: 'x', contentVersion: 1 });
    expect(bad.status).toBe(400);

    const stale = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: A, contentVersion: 7 });
    expect(stale.status).toBe(409);

    const created = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: A, contentVersion: 1 });
    await db.update(tasks).set({ deletedAt: new Date() }).where(eq(tasks.id, created.body.task.id));
    const deleted = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: A, contentVersion: 1 });
    expect(deleted.status).toBe(410);
  });

  it('lists the source anchor and a tombstone row on the note side', async () => {
    const created = await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: A, contentVersion: 1 });
    let listed = await call(`/api/pages/${page.id}/tasks?workspaceId=${ws.id}`, 'GET');
    expect(listed.status).toBe(200);
    expect(listed.body.tasks[0].sourceBlockId).toBe(A);
    expect(listed.body.tasks[0].taskDeleted).toBe(false);

    await db.update(tasks).set({ deletedAt: new Date() }).where(eq(tasks.id, created.body.task.id));
    listed = await call(`/api/pages/${page.id}/tasks?workspaceId=${ws.id}`, 'GET');
    expect(listed.body.tasks).toHaveLength(1);
    expect(listed.body.tasks[0].taskDeleted).toBe(true);
  });

  it('requires page edit permission for the legacy page-level creation route', async () => {
    const reader = await makeUser();
    await db.insert(spaceMembers).values({ spaceId: sp.id, userId: reader.id, role: 'reader' });
    cookie = await sessionCookie(reader);
    expect((await call(`/api/pages/${page.id}/tasks`, 'POST', { title: 'x' })).status).toBe(403);
    expect((await call(`/api/pages/${page.id}/tasks?workspaceId=${ws.id}`, 'GET')).status).toBe(200);
    expect((await call(`/api/pages/${page.id}/tasks/from-block`, 'POST', { sourceBlockId: A, contentVersion: 1 })).status).toBe(403);
  });
});
