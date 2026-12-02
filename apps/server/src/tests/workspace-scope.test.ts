import { beforeEach, describe, expect, it } from 'vitest';
import { cleanDb, makeApp, makeUser, makeWorkspace, sessionCookie } from './test-utils';

describe('workspace-scoped workbench REST', () => {
  beforeEach(async () => { await cleanDb(); });

  it('404/403 for a workspace the caller cannot view, and 200 for their own', async () => {
    const owner = await makeUser();
    const ownWs = await makeWorkspace(owner);
    const stranger = await makeUser();
    const otherWs = await makeWorkspace(stranger);
    const app = makeApp();
    const cookie = await sessionCookie(stranger);

    const forbiddenTasks = await app.request(`/api/tasks?workspaceId=${ownWs.id}`, { headers: { cookie } });
    expect(forbiddenTasks.status).toBe(403);
    const forbiddenNav = await app.request(`/api/nav?workspaceId=${ownWs.id}`, { headers: { cookie } });
    expect(forbiddenNav.status).toBe(403);

    const ownTasks = await app.request(`/api/tasks?workspaceId=${otherWs.id}`, { headers: { cookie } });
    expect(ownTasks.status).toBe(200);
    expect(Array.isArray((await ownTasks.json()).tasks)).toBe(true);
    const ownNav = await app.request(`/api/nav?workspaceId=${otherWs.id}`, { headers: { cookie } });
    expect(ownNav.status).toBe(200);
  });

  it('rejects a request with no workspaceId instead of silently using the first workspace', async () => {
    const user = await makeUser();
    await makeWorkspace(user);
    const app = makeApp();
    const cookie = await sessionCookie(user);
    const res = await app.request('/api/tasks', { headers: { cookie } });
    expect(res.status).toBe(403);
  });
});
