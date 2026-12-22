import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import {
  EXTERNAL_JOB_LEASE_MINUTES, claimExternalJob, heartbeatExternalJob,
  listExternalJobs, setExternalAiEnabledForTests, type AgentActor
} from '../services/external-ai-jobs.service';
import { cleanDb, db, makeSpace, makeUser, makeWorkspace, sessionCookie, sql } from './test-utils';

/** Acceptance tests for T3-1: atomic claim + lease timeout recovery. */
describe('external AI job lease', () => {
  // These tests exercise the lease protocol itself; the default paused gate is
  // verified separately. Enable it explicitly for this observable test double.
  beforeAll(() => setExternalAiEnabledForTests(true));
  afterAll(() => setExternalAiEnabledForTests(undefined));
  let app: ReturnType<typeof createApp>;
  let user: Awaited<ReturnType<typeof makeUser>>;
  let ws: Awaited<ReturnType<typeof makeWorkspace>>;
  let sp: Awaited<ReturnType<typeof makeSpace>>;
  let cookie: string;

  beforeEach(async () => {
    await cleanDb();
    app = createApp();
    user = await makeUser();
    ws = await makeWorkspace(user, 'lease-ws');
    sp = await makeSpace(ws, user, 'lease-space');
    cookie = await sessionCookie(user);
  });

  const actor = (tokenId: string | null = null): AgentActor => ({
    userId: user.id, tokenId, workspaceId: ws.id
  });

  async function enqueue(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = await db.execute(sql`
        INSERT INTO jobs (workspace_id, space_id, entity_type, entity_id, type, status, priority, run_after)
        VALUES (${ws.id}::uuid, ${sp.id}::uuid, 'page', NULL,
                'external.wiki_extract', 'pending', 100, now())
        RETURNING id
      `);
      ids.push((res.rows[0] as { id: string }).id);
    }
    return ids;
  }

  async function stateOf(id: string) {
    const res = await db.execute(sql`
      SELECT status, locked_by, lease_expires_at, attempts, max_attempts, error_message
      FROM jobs WHERE id = ${id}::uuid LIMIT 1
    `);
    return res.rows[0] as {
      status: string; locked_by: string | null; lease_expires_at: string | null;
      attempts: number; max_attempts: number; error_message: string | null;
    };
  }

  it('hands each concurrently claimed job to exactly one agent (SKIP LOCKED)', async () => {
    const ids = await enqueue(6);
    const claimed = await Promise.all(Array.from({ length: 6 }, () => claimExternalJob(actor())));
    expect(claimed.every((j) => j !== null)).toBe(true);
    expect(new Set(claimed.map((j) => j!.id))).toEqual(new Set(ids));
    expect(new Set(claimed.map((j) => j!.lockedBy)).size).toBe(1);
  });

  it('gives a single job to only one of two racing agents', async () => {
    const [id] = await enqueue(1);
    const a = actor(randomUUID());
    const b = actor(randomUUID());
    const results = await Promise.all([claimExternalJob(a), claimExternalJob(b)]);
    expect(results.filter((j) => j !== null)).toHaveLength(1);
    expect((await stateOf(id)).locked_by).toBe(
      results.find((j) => j !== null)!.lockedBy
    );
  });

  it('sets a lease on claim, renews it on heartbeat, and rejects another owner', async () => {
    const [id] = await enqueue(1);
    const a = actor(randomUUID());
    const claimed = await claimExternalJob(a);
    expect(claimed?.id).toBe(id);
    expect(new Date(claimed!.leaseExpiresAt!).getTime()).toBeGreaterThan(
      Date.now() + (EXTERNAL_JOB_LEASE_MINUTES - 1) * 60_000
    );

    // Simulate a nearly expired lease that a heartbeat must push out again.
    await db.execute(sql`UPDATE jobs SET lease_expires_at = now() + interval '1 second' WHERE id = ${id}::uuid`);
    const renewed = await heartbeatExternalJob(a, id);
    expect(renewed.ok).toBe(true);
    expect(new Date(renewed.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);

    await expect(heartbeatExternalJob(actor(randomUUID()), id))
      .rejects.toThrow(/another agent/);
  });

  it('reclaims an expired un-heartbeated claim on list and re-claims it', async () => {
    const [id] = await enqueue(1);
    const first = await claimExternalJob(actor());
    expect(first?.id).toBe(id);

    await db.execute(sql`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`);
    const listed = await listExternalJobs(actor());
    expect(listed.find((j) => j.id === id)).toMatchObject({
      status: 'pending', lockedBy: null, leaseExpiresAt: null
    });

    const second = await claimExternalJob(actor());
    expect(second?.id).toBe(id);
    expect(second?.attempts).toBe(2);
  });

  it('marks a chronically expired job failed instead of retrying forever', async () => {
    const [id] = await enqueue(1);
    // One claim away from the configured ceiling.
    await db.execute(sql`UPDATE jobs SET attempts = max_attempts - 1 WHERE id = ${id}::uuid`);
    await claimExternalJob(actor());
    await db.execute(sql`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`);

    await listExternalJobs(actor()); // reaper runs here
    const job = await stateOf(id);
    expect(job.status).toBe('failed');
    expect(job.locked_by).toBeNull();
    expect(job.lease_expires_at).toBeNull();
    expect(job.error_message).toContain('max attempts');
    expect(await claimExternalJob(actor())).toBeNull();
  });

  it('exposes heartbeat as POST /api/agent/jobs/:id/heartbeat', async () => {
    const [id] = await enqueue(1);
    const tokenRes = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'heartbeat-test', scopes: ['ai:claim'], workspaceId: ws.id })
    });
    expect(tokenRes.status).toBe(201);
    const { token } = await tokenRes.json() as { token: string };
    const headers = { 'content-type': 'application/json', Authorization: `Bearer ${token}` };

    const claimRes = await app.request('/api/agent/jobs/claim', { method: 'POST', headers });
    expect(claimRes.status).toBe(200);
    expect((await claimRes.json() as { job: { id: string } }).job.id).toBe(id);

    const hb = await app.request(`/api/agent/jobs/${id}/heartbeat`, { method: 'POST', headers });
    expect(hb.status).toBe(200);
    expect(await hb.json()).toMatchObject({ ok: true, jobId: id });

    const other = await makeUser();
    const otherWs = await makeWorkspace(other, 'other-ws');
    const otherToken = await app.request('/api/agent/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: await sessionCookie(other) },
      body: JSON.stringify({ name: 'other', scopes: ['ai:claim'], workspaceId: otherWs.id })
    });
    const { token: foreignToken } = await otherToken.json() as { token: string };
    const forbidden = await app.request(`/api/agent/jobs/${id}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${foreignToken}` }
    });
    expect(forbidden.status).toBe(403);
  });
});
