import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { jobs, pageRevisions } from '@zhipane/db';
import { env } from '../env';
import { cleanDb, db, makeApp, makeSpace, makeUser, makeWorkspace, sessionCookie } from './test-utils';

type PageDetail = {
  contentJson: unknown;
  contentVersion: number;
  llmProcessStatus: string;
};

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
});

async function detail(app: ReturnType<typeof makeApp>, cookie: string, pageId: string): Promise<PageDetail> {
  const res = await app.request(`/api/pages/${pageId}`, { headers: { cookie } });
  return (await res.json()).page as PageDetail;
}

describe('page body revisions and versioned restore', () => {
  let app: ReturnType<typeof makeApp>;
  let cookie: string;
  let pageId: string;

  async function makePage(policy: 'cloud_allowed' | 'disabled' = 'cloud_allowed') {
    const user = await makeUser();
    const ws = await makeWorkspace(user);
    const sp = await makeSpace(ws, user, 'sp', policy);
    cookie = await sessionCookie(user);
    const res = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        spaceId: sp.id, title: 'note', contentJson: doc('initial'), textContent: 'initial'
      })
    });
    expect(res.status).toBe(201);
    pageId = (await res.json()).page.id;
  }

  const put = (version: number, text: string, autosave: boolean) => app.request(`/api/pages/${pageId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify({
      title: 'note', contentJson: doc(text), textContent: text, contentVersion: version, autosave
    })
  });

  const revisions = () => db.select().from(pageRevisions).where(eq(pageRevisions.pageId, pageId));

  beforeEach(async () => {
    await cleanDb();
    app = makeApp();
    await makePage();
  });

  it('autosave keeps the first predecessor but not another within the interval', async () => {
    const first = await put(1, 'first', true);
    expect(first.status).toBe(200);
    expect((await first.json()).page.contentVersion).toBe(2);
    expect(await revisions()).toHaveLength(1);

    const second = await put(2, 'second', true);
    expect(second.status).toBe(200);
    expect(await revisions()).toHaveLength(1);
    expect((await revisions())[0].contentVersion).toBe(1);
  });

  it('with interval archiving disabled, the first autosave still archives its predecessor', async () => {
    const original = env.REVISION_INTERVAL_MS;
    env.REVISION_INTERVAL_MS = 0;
    try {
      const first = await put(1, 'first', true);
      expect(first.status).toBe(200);
      expect((await first.json()).page.contentVersion).toBe(2);
      expect((await revisions()).map((r) => r.contentVersion)).toEqual([1]);

      const second = await put(2, 'second', true);
      expect(second.status).toBe(200);
      expect((await revisions()).map((r) => r.contentVersion)).toEqual([1]);
    } finally {
      env.REVISION_INTERVAL_MS = original;
    }
  });

  it('an explicit overwrite always archives the predecessor', async () => {
    expect((await put(1, 'first', true)).status).toBe(200);
    expect((await put(2, 'second', false)).status).toBe(200);
    expect((await revisions()).map((r) => r.contentVersion).sort()).toEqual([1, 2]);
  });

  it('a no-op body update creates neither a revision nor an AI job', async () => {
    const before = await db.select().from(jobs);
    const res = await app.request(`/api/pages/${pageId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'note', contentJson: doc('initial'), textContent: 'initial',
        contentVersion: 1, autosave: true
      })
    });
    expect(res.status).toBe(200);
    expect((await res.json()).page.contentVersion).toBe(1);
    expect(await revisions()).toHaveLength(0);
    expect(await db.select().from(jobs)).toHaveLength(before.length);
  });

  it('rejects a body write without contentVersion', async () => {
    const res = await app.request(`/api/pages/${pageId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ contentJson: doc('overwrite'), textContent: 'overwrite', autosave: false })
    });
    expect(res.status).toBe(400);
    expect((await detail(app, cookie, pageId)).contentJson).toEqual(doc('initial'));
  });

  it('restore with a stale expectedContentVersion returns 409 with no side effects', async () => {
    expect((await put(1, 'first', false)).status).toBe(200);
    expect((await put(2, 'second', false)).status).toBe(200);
    const revs = await revisions();
    // v2 revision archives the body written by the v1→v2 save ("first").
    const old = revs.find((r) => r.contentVersion === 2)!;
    const beforeCount = revs.length;

    const conflict = await app.request(`/api/pages/${pageId}/restore-revision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ revisionId: old.id, expectedContentVersion: 1 })
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).serverVersion).toBe(3);
    expect((await detail(app, cookie, pageId)).contentJson).toEqual(doc('second'));
    expect(await revisions()).toHaveLength(beforeCount);

    const ok = await app.request(`/api/pages/${pageId}/restore-revision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ revisionId: old.id, expectedContentVersion: 3 })
    });
    expect(ok.status).toBe(200);
    const restored = (await ok.json()).page as PageDetail;
    expect(restored.contentJson).toEqual(doc('first'));
    expect(restored.contentVersion).toBe(4);
    expect(await revisions()).toHaveLength(beforeCount + 1);
  });

  it('a disabled-AI space restores without enqueueing AI work', async () => {
    await cleanDb();
    await makePage('disabled');
    expect((await put(1, 'first', false)).status).toBe(200);
    const rev = (await revisions()).find((r) => r.contentVersion === 1)!;
    const before = await db.select().from(jobs);

    const res = await app.request(`/api/pages/${pageId}/restore-revision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ revisionId: rev.id, expectedContentVersion: 2 })
    });
    expect(res.status).toBe(200);
    expect((await detail(app, cookie, pageId)).llmProcessStatus).toBe('ignored');
    expect(await db.select().from(jobs)).toHaveLength(before.length);
  });
});
