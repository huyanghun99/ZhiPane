-- External AI jobs: a claim is now a time-bound lease. Agents renew it via
-- POST /api/agent/jobs/:id/heartbeat; list/claim reap leases that expired.
-- `attempts` / `max_attempts` already exist and bound the reclaim loop.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_jobs_external_lease
  ON jobs (status, lease_expires_at) WHERE type LIKE 'external.%';
