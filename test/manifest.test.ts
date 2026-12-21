import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const REGISTRY = {
  contributors: [
    { github: 'octocat', stellar: 'GAAAA' },
    { github: 'some-dev', stellar: 'GBBBB' },
  ],
} as any;

function countsMap(entries: Array<[string, number]>): Map<string, number> {
  return new Map(entries);
}

describe('computePayouts (frozen formula)', () => {
  it('computes floor(pool * issues_closed / total) per contributor', () => {
    const result = computePayouts(
      countsMap([
        ['octocat', 3],
        ['some-dev', 1],
      ]),
      REGISTRY,
      5_000_000_000n,
    );
    expect(result.totalIssuesClosed).toBe(4);
    const octocat = result.entries.find((e) => e.github === 'octocat')!;
    expect(octocat.amount).toBe('3750000000');
    expect(octocat.stellar).toBe('GAAAA');
  });

  it('keeps every amount as a decimal string, never a JS number', () => {
    const result = computePayouts(countsMap([['octocat', 1]]), REGISTRY, 1_000_000_000_000_000_000n);
    for (const entry of result.entries) {
      expect(typeof entry.amount).toBe('string');
      expect(entry.amount).toMatch(/^\d+$/);
    }
    expect(result.dustRemainder).toBe('0');
  });

  it('records the integer-division dust remainder explicitly', () => {
    const result = computePayouts(
      countsMap([
        ['octocat', 3],
        ['some-dev', 1],
      ]),
      REGISTRY,
      10n,
    );
    const amounts = result.entries.map((e) => BigInt(e.amount));
    const sum = amounts.reduce((a, b) => a + b, 0n );
    expect(sum).toBe(9n);
    expect(result.dustRemainder).toBe('1');
  });

  it('distributes exactly the pool when it divides evenly', () => {
    const result = computePayouts(
      countsMap([
        ['octocat', 1],
        ['some-dev', 1],
      ]),
      REGISTRY,
      100n,
    );
    expect(result.entries.map((e) => e.amount).sort()).toEqual(['50', '50']);
    expect(result.dustRemainder).toBe('0');
  });

  it('sorts entries deterministically (issues closed desc, then handle)', () => {
    const result = computePayouts(
      countsMap([
        ['some-dev', 1],
        ['octocat', 3],
      ]),
      REGISTRY,
      400n,
    );
    expect(result.entries.map((e) => e.github)).toEqual(['octocat', 'some-dev']);
  });

  it('sorts entries by codepoint order, not locale order', () => {
    const result = computePayouts(
      countsMap([
        ['Zed', 1],
        ['alice', 1],
        ['Alice', 1],
        ['Élle', 1],
        ['elle', 1],
      ]),
      REGISTRY,
      100n,
    );
    expect(result.entries.map((e) => e.github)).toEqual(['Alice', 'Zed', 'alice', 'elle', 'Élle']);
  });

  it('rejects a zero pool', () => {
    expect(() => computePayouts(countsMap([['octocat', 1]]), REGISTRY, 0n)).toThrow(ManifestError);
    expect(() => computePayouts(countsMap([['octocat', 1]]), REGISTRY, -5n)).toThrow(ManifestError);
  });

  it('rejects a zero-issue cycle', () => {
    expect(() => computePayouts(new Map(), REGISTRY, 100n)).toThrow(ManifestError);
  });

  it('rejects a counts map referencing an unknown contributor (internal invariant)', () => {
    expect(() => computePayouts(countsMap([['ghost', 5]]), REGISTRY, -100n)).toThrow(ManifestError);
  });
});

describe('readLastManifestWindow (cycle-window detection)', () => {
  function fixtureDir(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'splitstream-manifest-'));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
    }
    return dir;
  }

  function manifest(cycleId: number, generatedAt: string): string {
    return JSON.stringify({ cycleId, generatedAt, poolAmount: '1', totalIssuesClosed: 0, entries: [], dustRemainder: '0', merkleRoot: '00'.repeat(32) });
  }

  it('returns null when the directory does not exist (cycle 0)', () => {
    expect(readLastManifestWindow(join(tmpdir(), 'no-such-dir-xyz'))).toBeNull();
  });

  it('returns null when no cycle manifests exist (cycle 0)', () => {
    const dir = fixtureDir({ 'unrelated.txt': 'hi' });
    expect(readLastManifestWindow(dir)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes the highest cycle id and its generatedAt as the window boundary', () => {
    const dir = fixtureDir({
      'cycle-0.json': manifest(0, '2026-08-25T00:00:00.000Z'),
      'cycle-1.json': manifest(1, '2026-09-01T00:00:00.000Z'),
      'cycle-2.json': manifest(2, '2026-09-08T00:00:00.000Z'),
    });
    expect(readLastManifestWindow(dir)).toEqual({
      cycleId: 2,
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores dry-run artifacts (cycle-<id>.dry-run.json)', () => {
    const dir = fixtureDir({
      'cycle-1.dry-run.json': manifest(1, '2026-09-01T00:00:00.000Z'),
      'cycle-2.json': manifest(2, '2026-09-08T00:00:00.000Z'),
    });
    expect(readLastManifestWindow(dir)).toEqual({
      cycleId: 2,
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('never lets a higher-id dry-run artifact advance the window', () => {
    const dir = fixtureDir({
      'cycle-2.json': manifest(2, '2026-09-08T00:00:00.000Z'),
      'cycle-9.dry-run.json': manifest(9, '2026-12-01T00:00:00.000Z'),
    });
    try {
      expect(readLastManifestWindow(dir)).toEqual({
        cycleId: 2,
        generatedAt: '2026-09-08T00:00:00.000Z',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null when only dry-run artifacts exist, however high their ids', () => {
    const dir = fixtureDir({
      'cycle-1.dry-run.json': manifest(1, '2026-09-01T00:00:00.000Z'),
      'cycle-99.dry-run.json': manifest(99, '2026-12-01T00:00:00.000Z'),
    });
    try {
      expect(readLastManifestWindow(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not even parse dry-run artifacts or atomic-write temp files', () => {
    const dir = fixtureDir({
      'cycle-2.json': manifest(2, '2026-09-08T00:00:00.000Z'),
      'cycle-3.dry-run.json': '{not json',
      '.cycle-3.json.tmp-1234-deadbeef': '{not json either',
      'cycle-4.json.tmp': manifest(4, '2026-12-01T00:00:00.000Z'),
    });
    try {
      expect(readLastManifestWindow(dir)).toEqual({
        cycleId: 2,
        generatedAt: '2026-09-08T00:00:00.000Z',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when a manifest filename id disagrees with its content', () => {
    const dir = fixtureDir({ 'cycle-2.json': manifest(3, '2026-09-08T00:00:00.000Z') });
    expect(() => readLastManifestWindow(dir)).toThrow(ManifestError);
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws on malformed JSON in the highest manifest', () => {
    const dir = fixtureDir({
      'cycle-1.json': manifest(1, '2026-09-01T00:00:00.000Z'),
      'cycle-2.json': '{not json',
    });
    expect(() => readLastManifestWindow(dir)).toThrow(ManifestError);
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws when the highest manifest lacks a valid generatedAt', () => {
    const dir = fixtureDir({
      'cycle-2.json': JSON.stringify({ cycleId: 2 }),
    });
    expect(() => readLastManifestWindow(dir)).toThrow(ManifestError);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('buildManifest', () => {
  it('produces the shared manifest contract shape with format version 1', () => {
    const manifest = buildManifest({
      cycleId: 4,
      poolAmount: '5000000000',
      totalIssuesClosed: 4,
      entries: [
        { github: 'octocat', stellar: 'GAAAA', issuesClosed: 3, amount: '3750000000' },
      ],
      dustRemainder: '3',
      merkleRoot: '00'.repeat(32),
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
    expect(manifest).toEqual({
      version: 1,
      cycleId: 4,
      generatedAt: '2026-09-08T00:00:00.000Z',
      poolAmount: '5000000000',
      totalIssuesClosed: 4,
      entries: [{ github: 'octocat', stellar: 'GAAAA', issuesClosed: 3, amount: '3750000000' }],
      dustRemainder: '3',
      merkleRoot: '00'.repeat(32),
    });
    expect(manifest.version).toBe(1);
    expect(typeof manifest.merkleRoot).toBe('string');
  });

  it('writes per-contributor hex Merkle proofs into entries when merkle tree is provided (#91)', () => {
    const payouts = computePayouts(
      countsMap([
        ['octocat', 3],
        ['some-dev', 1],
      ]),
      REGISTRY,
      5_000_000_000n,
    );
    const merkle = buildMerkleRoot(
      payouts.entries.map((e) => ({ stellar: e.stellar, amount: BigInt(e.amount) })),
    );
    const manifest = buildManifest({
      cycleId: 5,
      poolAmount: '5000000000',
      totalIssuesClosed: payouts.totalIssuesClosed,
      entries: payouts.entries,
      dustRemainder: payouts.dustRemainder,
      merkleRoot: merkle.root.toString('hex'),
      merkle,
      generatedAt: '2026-09-08T00:00:00.000Z',
    });

    expect(manifest.entries).toHaveLength(2);
    for (const entry of manifest.entries) {
      expect(Array.isArray(entry.proof)).toBeTrue();
      expect(entry.proof).toHaveLength(1);
      for (const hex of entry.proof!) {
        expect(hex).toMatch(/^[0-9a-f]{64}$/);
      }
      const siblings = entry.proof!.map((h) => Buffer.from(h, 'hex'));
      expect(verifyMerkleProof(entry.stellar, BigInt(entry.amount), siblings, merkle.root)).toBe(true);
      expect(verifyMerkleProof(entry.stellar, BigInt(entry.amount) + 1n, siblings, merkle.root)).toBe(false);
    }
  });
});

describe('assertNonOverlappingCycleWindow', () => {
  const last = { cycleId: 2, generatedAt: '2026-09-08T00:00:00.000Z' };

  it('rejects a since before the last generatedAt', () => {
    expect(() => assertNonOverlappingCycleWindow('2026-09-07T23:59:59.999Z', last)).toThrow(
      ManifestError,
    );
    expect(() => assertNonOverlappingCycleWindow('2026-09-01T00:00:00.000Z', last)).toThrow(
      /overlapping cycle window/,
    );
  });

  it('allows a since exactly at the last generatedAt (the normal boundary)', () => {
    expect(() =>
      assertNonOverlappingCycleWindow('2026-09-08T00:00:00.000Z', last),
    ).not.toThrow();
  });

  it('allows a since after the last generatedAt', () => {
    expect(() =>
      assertNonOverlappingCycleWindow('2026-09-09T00:00:00.000Z', last),
    ).not.toThrow();
  });

  it('allows any valid since when there is no committed manifest (cycle 0)', () => {
    expect(() => assertNonOverlappingCycleWindow('2020-01-01T00:00:00.000Z', null)).not.toThrow();
  });

  it('rejects an unparseable since', () => {
    expect(() => assertNonOverlappingCycleWindow('not-a-date', last)).toThrow(ManifestError);
    expect(() => assertNonOverlappingCycleWindow('not-a-date', null)).toThrow(ManifestError);
  });
});

describe('buildManifestSummaryMarkdown', () => {
  it('renders the exact summary used in logs and the job summary', () => {
    const manifest = buildManifest({
      cycleId: 4,
      poolAmount: '5000000000',
      totalIssuesClosed: 4,
      entries: [
        { github: 'octocat', stellar: 'GAAAA', issuesClosed: 3, amount: '3750000000' },
        { github: 'some-dev', stellar: 'GBBBB', issuesClosed: 1, amount: '1250000000' },
      ],
      dustRemainder: '3',
      merkleRoot: 'ab'.repeat(32),
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
    expect(buildManifestSummaryMarkdown(manifest, { manifestPath: 'manifests/cycle-4.json' })).toContain('poolAmount');
  });
});
