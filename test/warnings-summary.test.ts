import { describe, expect, it } from 'vitest';
import { deduplicateWarnings } from '../src/index.js';

describe('deduplicateWarnings', () => {
  it('deduplicates repeated warnings while preserving first-seen order', () => {
    const input = [
      'repo org/a: skipped PR #1',
      'repo org/b: rate limit near',
      'repo org/a: skipped PR #1',
      'repo org/c: missing closing keyword',
      'repo org/b: rate limit near',
    ];

    expect(deduplicateWarnings(input)).toEqual([
      'repo org/a: skipped PR #1',
      'repo org/b: rate limit near',
      'repo org/c: missing closing keyword',
    ]);
  });

  it('returns an empty array when there are no warnings', () => {
    expect(deduplicateWarnings([])).toEqual([]);
  });
});
