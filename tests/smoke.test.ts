import { describe, expect, it } from 'vitest';
import { parseUnixSeconds } from '../src/core/dates.js';

describe('smoke', () => {
  it('resolves .js imports to .ts sources', () => {
    expect(parseUnixSeconds('2026-10-18')).toBe(
      Math.floor(Date.UTC(2026, 9, 18) / 1000),
    );
  });
});
