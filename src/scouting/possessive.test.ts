import { describe, it, expect } from 'vitest';

import { possessive } from './possessive';

describe('possessive', () => {
  it('adds ’s to a name not ending in s', () => {
    expect(possessive('Test Club')).toBe('Test Club’s');
    expect(possessive('Western Province')).toBe('Western Province’s');
  });

  it('adds only ’ to a name ending in s, either case', () => {
    expect(possessive('Hollywoodbets Dolphins')).toBe('Hollywoodbets Dolphins’');
    expect(possessive('DP World Lions')).toBe('DP World Lions’');
    expect(possessive('titans')).toBe('titans’');
    expect(possessive('LIONS')).toBe('LIONS’');
  });
});
