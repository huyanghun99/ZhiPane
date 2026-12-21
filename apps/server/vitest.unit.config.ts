import { defineConfig } from 'vitest/config';

/**
 * Pure / fully mocked server tests. No PostgreSQL connection is required.
 * The explicit include list is the unit half of the server test inventory;
 * vitest.integration.config.ts owns the other half. Keep both lists in sync
 * with the files under src/tests/**\/*.test.ts.
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./src/tests/setup.ts'],
    include: [
      'src/tests/ai-transform.test.ts',
      'src/tests/ai.test.ts',
      'src/tests/app.test.ts',
      'src/tests/chunking.test.ts',
      'src/tests/crypto-edge.test.ts',
      'src/tests/crypto.test.ts',
      'src/tests/env.test.ts',
      'src/tests/logger.test.ts',
      'src/tests/markdown.test.ts',
      'src/tests/mcp.wiki-tools.test.ts',
      'src/tests/rag-eval-suite.test.ts',
      'src/tests/rag-eval.test.ts',
      'src/tests/rag.stream.test.ts',
      'src/tests/rrf.test.ts',
      'src/tests/task-item-source.test.ts',
      'src/tests/task-recurrence.test.ts',
      'src/tests/task-source-export.test.ts',
      'src/tests/task-source-projection.test.ts',
      'src/tests/test-inventory.test.ts',
      'src/tests/tools-selftest.test.ts',
      'src/tests/text-extract.test.ts',
      'src/tests/text.test.ts',
      'src/tests/wiki.p05.quality_gate.test.ts',
      'src/tests/wiki.p06.routing.test.ts',
      'src/tests/wiki.plan04a.test.ts',
      'src/tests/wiki.plan04b.test.ts',
      'src/tests/wiki.plan04c.assignment.test.ts',
      'src/tests/wiki.plan04p6.test.ts',
      'src/tests/wiki.plan04p7.test.ts',
      'src/tests/wiki.plan04p8.test.ts',
      'src/tests/wiki.t13t14.prompts.test.ts'
    ],
    // Bounded parallelism: enough to overlap CPU-bound work without an
    // unbounded worker pool. These tests never touch the test database.
    fileParallelism: true,
    minWorkers: 1,
    maxWorkers: 2
  }
});
