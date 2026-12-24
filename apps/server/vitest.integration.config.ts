import { defineConfig } from 'vitest/config';

/**
 * DB-backed server tests. The entry script (`pnpm test:integration`) prepares
 * the isolated test database before vitest starts; do not run this config
 * directly against an unprepared database.
 *
 * Files run serially because they share one test database and truncate it
 * between cases. testTimeout is raised from Vitest's 5s default because the
 * end-to-end wiki cases legitimately take 15-35s on slow disks; assertions
 * are unchanged.
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./src/tests/setup.ts'],
    include: [
      'src/tests/ai-config.test.ts',
      'src/tests/ai-policy.test.ts',
      'src/tests/ai-transform.route.test.ts',
      'src/tests/backup.test.ts',
      'src/tests/concurrency.test.ts',
      'src/tests/external-job-lease.test.ts',
      'src/tests/graph.budget.test.ts',
      'src/tests/job-runner.test.ts',
      'src/tests/mcp.markdown.test.ts',
      'src/tests/mcp.search.test.ts',
      'src/tests/mcp.t12.test.ts',
      'src/tests/metrics-endpoint.test.ts',
      'src/tests/page-save.test.ts',
      'src/tests/phase2.test.ts',
      'src/tests/r2-r5-boundaries.test.ts',
      'src/tests/security.test.ts',
      'src/tests/soft-delete-links.test.ts',
      'src/tests/task-source-share.test.ts',
      'src/tests/task-source.test.ts',
      'src/tests/wiki.p04.claim_evidence.test.ts',
      'src/tests/wiki.p07.regression.test.ts',
      'src/tests/wiki.phase0.test.ts',
      'src/tests/wiki.phase1.test.ts',
      'src/tests/wiki.phase2.candidates.test.ts',
      'src/tests/wiki.phase3.clustering.test.ts',
      'src/tests/wiki.phase4.refresh-merge.test.ts',
      'src/tests/wiki.phase5.activity-lifecycle.test.ts',
      'src/tests/wiki.phase6.closure-promotion.test.ts',
      'src/tests/wiki.phaseB.topic-edit.test.ts',
      'src/tests/wiki.phaseB13.consolidate-async.test.ts',
      'src/tests/wiki.stale.test.ts',
      'src/tests/wiki.wikierror.test.ts',
      'src/tests/workspace-scope.test.ts'
    ],
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 60_000
  }
});
