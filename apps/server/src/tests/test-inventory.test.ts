import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testsDir = fileURLToPath(new URL('.', import.meta.url));

function configIncludes(file: string): string[] {
  const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  return [...source.matchAll(/'src\/tests\/([^']+\.test\.ts)'/g)].map((m) => m[1]!);
}

/** Guard against "tests all green" while a new test file is never collected. */
describe('vitest test inventory', () => {
  it('covers every server test exactly once across the unit and integration configs', () => {
    const onDisk = readdirSync(testsDir).filter((f) => f.endsWith('.test.ts')).sort();
    const unit = configIncludes('vitest.unit.config.ts');
    const integration = configIncludes('vitest.integration.config.ts');
    const listed = [...unit, ...integration];

    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.slice().sort()).toEqual(onDisk);
    expect(listed).toContain('test-inventory.test.ts');
  });
});
