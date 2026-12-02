import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // DB-backed integration tests share one database; run files serially so
    // the per-test truncation does not race between workers.
    fileParallelism: false,
    // `cleanDb()` truncates every table per test. On slow/overlay disks the
    // WAL fsync alone can exceed Vitest's 10s default, producing false
    // "Hook timed out" failures while the assertions themselves are fine.
    hookTimeout: 30_000,
    include: ['src/**/*.test.ts'],
    setupFiles: ['./src/tests/setup.ts']
  }
});
