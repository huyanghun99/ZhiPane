import { describe, expect, it } from 'vitest';
import { checkToolSchemas, SELFTEST_ARGS } from '../services/tools-selftest';
import { TOOLS } from '../mcp/tools';

describe('MCP startup self-test (layer 1)', () => {
  it('accepts the minimal payload of every write-capable canonical tool', () => {
    const result = checkToolSchemas();
    expect(result.failures).toEqual([]);
    expect(result.pass).toBeGreaterThan(0);
  });

  it('covers all advertised tools that can write or submit', () => {
    expect(TOOLS).toHaveLength(27);
    for (const tool of TOOLS) {
      if (tool.scope.endsWith(':write') || tool.scope === 'ai:submit') {
        expect(SELFTEST_ARGS[tool.name], `${tool.name} missing SELFTEST_ARGS`).toBeDefined();
      }
    }
  });
});
