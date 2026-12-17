import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { pages, tasks, wikiTopics } from '@zhipane/db';
import { db } from '../db/client';
import { createApp } from '../app';
import { cleanDb, makeSpace, makeUser, makeWorkspace, sessionCookie } from './test-utils';
import { createTaskFromBlock } from '../services/task-source.service';

const A = '11111111-1111-4111-8111-111111111111';

describe('page shares use the read-only task projection', () => {
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let userId: string;
  let wsId: string;
  let spaceId: string;
  let pageId: string;

  async function call(path: string, method: string, body?: unknown, withCookie = true) {
    const res = await app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(withCookie ? { cookie } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: res.status, body: await res.json() as any };
  }

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    const user = await makeUser();
    userId = user.id;
    cookie = await sessionCookie(user);
    const ws = await makeWorkspace(user, '工作区');
    wsId = ws.id;
    const space = await makeSpace(ws, user, '空间');
    spaceId = space.id;
    const [page] = await db.insert(pages).values({
      workspaceId: wsId, spaceId, title: '会议笔记',
      contentJson: {
        type: 'doc', content: [{ type: 'taskList', content: [{
          type: 'taskItem', attrs: { checked: false, sourceBlockId: A },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '整理会议纪要' }] }]
        }] }]
      },
      textContent: '整理会议纪要', ftsTokens: '', contentVersion: 1,
      createdById: userId, updatedById: userId
    }).returning();
    pageId = page.id;
    await createTaskFromBlock({ userId, pageId, sourceBlockId: A, contentVersion: 1 });
  });

  async function createShare(mode: 'live' | 'snapshot', workspaceId = wsId) {
    const res = await call('/api/shares', 'POST', {
      workspaceId, targetType: 'page', targetId: pageId, shareMode: mode
    });
    return res;
  }

  function firstTask(body: any): any {
    return body.share.contentJson.content[0].content[0];
  }

  it('live shares follow task state and never expose internal anchors', async () => {
    const share = await createShare('live');
    expect(share.status).toBe(201);
    const before = await call(`/api/public/shares/${share.body.share.shareToken}`, 'GET', undefined, false);
    expect(before.status).toBe(200);
    expect(before.body.share.targetType).toBe('page');
    expect(firstTask(before.body).attrs.checked).toBe(false);
    expect(JSON.stringify(before.body.share.contentJson)).not.toContain(A);
    expect(JSON.stringify(before.body)).not.toContain('taskId');

    await db.update(tasks).set({ status: 'done', progress: 100, completedAt: new Date() });
    const after = await call(`/api/public/shares/${share.body.share.shareToken}`, 'GET', undefined, false);
    expect(firstTask(after.body).attrs.checked).toBe(true);
  });

  it('snapshot shares freeze the projected body at creation time', async () => {
    const share = await createShare('snapshot');
    expect(share.status).toBe(201);
    const atCreation = await call(`/api/public/shares/${share.body.share.shareToken}`, 'GET', undefined, false);
    expect(firstTask(atCreation.body).attrs.checked).toBe(false);
    expect(JSON.stringify(share.body.share.snapshotContentJson)).not.toContain(A);

    await db.update(tasks).set({ status: 'done', progress: 100, completedAt: new Date() });
    const later = await call(`/api/public/shares/${share.body.share.shareToken}`, 'GET', undefined, false);
    expect(firstTask(later.body).attrs.checked).toBe(false);
    expect(JSON.stringify(later.body.share.contentJson)).not.toContain(A);
  });

  it('derives the page workspace from storage rather than the client', async () => {
    const res = await createShare('live', '99999999-9999-4999-8999-999999999999');
    expect(res.status).toBe(403);
  });

  it('does not widen topic shares', async () => {
    const [topic] = await db.insert(wikiTopics).values({
      workspaceId: wsId, spaceId, title: '主题', contentJson: { type: 'doc', content: [] }
    }).returning();
    const res = await call('/api/shares', 'POST', {
      workspaceId: wsId, targetType: 'topic', targetId: topic.id, shareMode: 'live'
    });
    expect(res.status).toBe(201);
    const publicRes = await call(`/api/public/shares/${res.body.share.shareToken}`, 'GET', undefined, false);
    expect(publicRes.body.share.targetType).toBe('topic');
    expect((await db.select().from(pages).where(eq(pages.id, pageId)))[0].status).toBe('normal');
  });
});
