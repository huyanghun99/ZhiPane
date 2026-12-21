import { describe, expect, it } from 'vitest';
import { parseEnvBoolean } from '../env';

describe('environment boolean parsing', () => {
  it('parses false-like values as false (unlike z.coerce.boolean)', () => {
    for (const raw of ['false', '0', 'no', 'off', 'FALSE', ' 0 ']) {
      expect(parseEnvBoolean(raw, true)).toBe(false);
    }
  });

  it('parses true-like values, booleans and missing values', () => {
    for (const raw of ['true', '1', 'yes', 'on', 'TRUE']) {
      expect(parseEnvBoolean(raw, false)).toBe(true);
    }
    expect(parseEnvBoolean(true, false)).toBe(true);
    expect(parseEnvBoolean(undefined, true)).toBe(true);
    expect(parseEnvBoolean('', false)).toBe(false);
  });

  it('rejects unknown values instead of silently enabling a feature', () => {
    expect(() => parseEnvBoolean('maybe', true)).toThrow(/Invalid boolean/);
  });
});
