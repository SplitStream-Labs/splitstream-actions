import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import {
  assertNonOverlappingCycleWindow,
  buildManifest,
  buildManifestSummaryMarkdown,
  computePayouts,
  MANIFEST_FORMAT_VERSION,
  manifestFileName,
  ManifestError,
  readLastManifestWindow,
  validateManifest,
  writeManifestAtomically,
  writeManifestFile,
} from '../src/manifest.js';
import { buildMerkleRoot, verifyMerkleProof } from '../src/merkle.js';
import { loadRegistry, type SplitstreamConfig } from '../src/registry.js';

const REGISTRY = loadRegistry(join(import.meta.dirname, 'fixtures', 'splitstream.valid.yml'));

function countsMap(entries: Array<[string, number]>): Map<string, number> {
  return new Map(entries);
}

function registryWithContributors(
  contributors: SplitstreamConfig['contributors'],
): SplitstreamConfig {
  return { ...REGISTRY, contributors };
}

describe('computePayouts (frozen formula)', () => {
  it('computes floor(pool * issues_closed / total) per contributor', () => {
    // Pool 5_000_000_000, octocat closes 3 of 4 issues -> floor(5e9*3/4)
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
    expect(octocat.amount).toBe('3750000000'); // 5_000_000_000 * 3 / 4 floored
    expect(octocat.stellar).toBe(REGISTRY.contributors[0]!.stellar);
  });

  it('keeps every amount as a decimal string, never a JS number', () => {
    const result = computePayouts(countsMap([['octocat', 1]]), REGISTRY, 1_000_000_000_000_000_000n);
    for (const entry of result.entries) {
      expect(typeof entry.amount).toBe('string');
      expect(entry.amount).toMatch(/^\d+$/);
    }
    expect(result.dustRemainder).toBe('0');
  });

  it.each([
    ['below Number.MAX_SAFE_INTEGER', BigInt(Number.MAX_SAFE_INTEGER) - 1n],
    ['at Number.MAX_SAFE_INTEGER', BigInt(Number.MAX_SAFE_INTEGER)],
    ['above Number.MAX_SAFE_INTEGER', BigInt(Number.MAX_SAFE_INTEGER) + 1n],
  ])('preserves exact payout amounts %s', (_label, poolAmount) => {
    const result = computePayouts(countsMap([['octocat', 1]]), REGISTRY, poolAmount);

    expect(result.entries[0]!.amount).toBe(poolAmount.toString());
    expect(result.totalDistributed).toBe(poolAmount.toString());
    expect(result.dustRemainder).toBe('0');
  });

  it('uses exact BigInt division for boundary-sized payouts', () => {
    const poolAmount = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    const result = computePayouts(
      countsMap([
        ['octocat', 2],
        ['some-dev', 1],
      ]),
      REGISTRY,
      poolAmount,
    );

    expect(result.entries.map((entry) => [entry.github, entry.amount])).toEqual([
      ['octocat', '6004799503160661'],
      ['some-dev', '3002399751580330'],
    ]);
    expect(result.totalDistributed).toBe('9007199254740991');
    expect(result.dustRemainder).toBe('1');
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
    const sum = amounts.reduce((a, b) => a + b, 0n);
    expect(sum).toBe(9n);
    expect(result.dustRemainder).toBe('1'); // 10 - 9, never silently dropped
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

  it('sorts equal-count handles by locale-independent code-unit order', () => {
    const registry = registryWithContributors([
      { github: 'Zed', stellar: REGISTRY.contributors[0]!.stellar },
      { github: 'alpha', stellar: REGISTRY.contributors[1]!.stellar },
    ]);

    const result = computePayouts(
      countsMap([
        ['alpha', 1],
        ['Zed', 1],
      ]),
      registry,
      100n,
    );

    // UTF-16/code-unit ordering is stable across host locales: uppercase Z
    // sorts before lowercase a. localeCompare would commonly reverse these.
    expect(result.entries.map((entry) => entry.github)).toEqual(['Zed', 'alpha']);
  });

  it('rejects a zero pool', () => {
    expect(() => computePayouts(countsMap([['octocat', 1]]), REGISTRY, 0n)).toThrow(ManifestError);
    expect(() => computePayouts(countsMap([['octocat', 1]]), REGISTRY, -5n)).toThrow(ManifestError);
  });

  it('rejects a zero-issue cycle', () => {
    expect(() => computePayouts(new Map(), REGISTRY, 100n)).toThrow(ManifestError);
  });

  it('rejects a counts map referencing an unknown contributor (internal invariant)', () => {
    expect(() => computePayouts(countsMap([['ghost', 5]]), REGISTRY, 100n)).toThrow(ManifestError);
  });
});

describe('duplicate Stellar addresses in payout entries (#108)', () => {
  const shared = REGISTRY.contributors[0]!.stellar;

  it('rejects two contributors paid to the same address, naming both handles', () => {
    const registry = registryWithContributors([
      { github: 'octocat', stellar: shared },
      { github: 'some-dev', stellar: shared },
    ]);

    expect(() =>
      computePayouts(countsMap([['octocat', 2], ['some-dev', 1]]), registry, 100n),
    ).toThrow(ManifestError);
    expect(() =>
      computePayouts(countsMap([['octocat', 2], ['some-dev', 1]]), registry, 100n),
    ).toThrow(/duplicate stellar address/);

    try {
      computePayouts(countsMap([['octocat', 2], ['some-dev', 1]]), registry, 100n);
      expect.unreachable('duplicate addresses must be rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as Error).message).toContain('octocat');
      expect((err as Error).message).toContain('some-dev');
      expect((err as Error).message).toContain(shared);
    }
  });

  it('treats a case-only difference as the same address', () => {
    const registry = registryWithContributors([
      { github: 'octocat', stellar: shared },
      { github: 'some-dev', stellar: shared.toLowerCase() },
    ]);
    expect(() =>
      computePayouts(countsMap([['octocat', 1], ['some-dev', 1]]), registry, 100n),
    ).toThrow(/duplicate stellar address/);
  });

  it('still pays unique addresses', () => {
    const result = computePayouts(
      countsMap([
        ['octocat', 1],
        ['some-dev', 1],
      ]),
      REGISTRY,
      100n,
    );
    expect(result.entries.map((entry) => entry.stellar).sort()).toEqual(
      [REGISTRY.contributors[0]!.stellar, REGISTRY.contributors[1]!.stellar].sort(),
    );
  });

  it('allows a shared address when only one of the two contributors is paid this cycle', () => {
    const registry = registryWithContributors([
      { github: 'octocat', stellar: shared },
      { github: 'some-dev', stellar: shared },
    ]);
    const result = computePayouts(countsMap([['octocat', 1]]), registry, 10n);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.stellar).toBe(shared);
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

describe('corrupt audit trail remediation hints (#98)', () => {
  function auditDir(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'splitstream-audit-'));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
    }
    return dir;
  }

  function expectAuditError(
    dir: string,
    pattern: RegExp,
    field: string,
  ): void {
    try {
      readLastManifestWindow(dir);
      expect.unreachable('corrupt audit trail must throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      const message = (err as Error).message;
      expect(message).toMatch(pattern);
      expect(message).toContain(join(dir, 'cycle-2.json'));
      expect(message).toContain(field);
      expect(message).toMatch(/repair|restore/);
      expect(message).toContain('git history');
    }
  }

  it('names the file, failing generatedAt field, and repair steps', () => {
    const dir = auditDir({
      'cycle-2.json': JSON.stringify({ version: 1, cycleId: 2, generatedAt: 'nope' }),
    });
    try {
      expectAuditError(dir, /valid ISO 8601 timestamp/, 'generatedAt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the file, failing version field, and repair steps', () => {
    const dir = auditDir({
      'cycle-2.json': JSON.stringify({
        version: 9,
        cycleId: 2,
        generatedAt: '2026-09-08T00:00:00.000Z',
      }),
    });
    try {
      expectAuditError(dir, /unsupported version 9/, 'version');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the file, failing cycleId field, and how to reconcile the filename', () => {
    const dir = auditDir({
      'cycle-2.json': JSON.stringify({
        version: 1,
        cycleId: 3,
        generatedAt: '2026-09-08T00:00:00.000Z',
      }),
    });
    try {
      expectAuditError(dir, /cycleId=3.*filename id 2/, 'cycleId');
      const message = (() => {
        try {
          readLastManifestWindow(dir);
          return '';
        } catch (err) {
          return (err as Error).message;
        }
      })();
      expect(message).toContain('cycle-3.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the file and repair steps for malformed JSON', () => {
    const dir = auditDir({ 'cycle-2.json': '{not json' });
    try {
      expectAuditError(dir, /not valid JSON/, 'JSON');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the file and repair steps when the manifest is not a JSON object', () => {
    const dir = auditDir({ 'cycle-2.json': '[]' });
    try {
      expectAuditError(dir, /expected a JSON object/, 'manifest');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds source file and repair hints to validateManifest errors', () => {
    expect(() =>
      validateManifest({ version: 1, cycleId: -1 }, { source: 'manifests/cycle-4.json' }),
    ).toThrow(/manifests\/cycle-4\.json.*repair|manifests\/cycle-4\.json.*restore/);
  });
});

describe('distribution manifest JSON schema (#93)', () => {
  const manifestJsonSchema = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'schemas', 'distribution-manifest.schema.json'), 'utf8'),
  );
  const manifestSchema = z.fromJSONSchema(manifestJsonSchema);

  function manifestWithProofs() {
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
    return buildManifest({
      cycleId: 4,
      poolAmount: '5000000000',
      totalIssuesClosed: payouts.totalIssuesClosed,
      entries: payouts.entries,
      dustRemainder: payouts.dustRemainder,
      merkleRoot: merkle.root.toString('hex'),
      merkle,
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
  }

  it('validates buildManifest output with and without Merkle proofs', () => {
    const withProofs = manifestWithProofs();
    const withoutProofs = buildManifest({
      cycleId: withProofs.cycleId,
      poolAmount: withProofs.poolAmount,
      totalIssuesClosed: withProofs.totalIssuesClosed,
      entries: withProofs.entries.map(({ proof: _proof, ...entry }) => entry),
      dustRemainder: withProofs.dustRemainder,
      merkleRoot: withProofs.merkleRoot,
      generatedAt: withProofs.generatedAt,
    });

    expect(manifestSchema.safeParse(withProofs).success).toBe(true);
    expect(manifestSchema.safeParse(withoutProofs).success).toBe(true);
    expect(manifestSchema.parse(withProofs)).toEqual(withProofs);
  });

  it('rejects manifests that violate the published JSON schema', () => {
    const manifest = manifestWithProofs();
    const entry = manifest.entries[0]!;
    const { merkleRoot: _merkleRoot, ...missingRoot } = manifest;
    const invalid: Array<[string, unknown]> = [
      ['unsupported version', { ...manifest, version: 2 }],
      ['missing merkleRoot', missingRoot],
      ['numeric amount', { ...manifest, entries: [{ ...entry, amount: 1 }] }],
      ['numeric pool', { ...manifest, poolAmount: 5000000000 }],
      ['zero pool', { ...manifest, poolAmount: '0' }],
      ['malformed root', { ...manifest, merkleRoot: 'abc' }],
      ['malformed proof sibling', { ...manifest, entries: [{ ...entry, proof: ['not-a-hash'] }] }],
      ['unknown top-level field', { ...manifest, extra: true }],
      ['unknown entry field', { ...manifest, entries: [{ ...entry, extra: true }] }],
      ['empty entries', { ...manifest, entries: [] }],
      ['zero issues closed', { ...manifest, entries: [{ ...entry, issuesClosed: 0 }] }],
      ['negative cycle id', { ...manifest, cycleId: -1 }],
    ];

    for (const [label, value] of invalid) {
      expect(manifestSchema.safeParse(value).success, label).toBe(false);
    }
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
      version: MANIFEST_FORMAT_VERSION,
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
      expect(Array.isArray(entry.proof)).toBe(true);
      expect(entry.proof).toHaveLength(1);
      for (const hex of entry.proof!) {
        expect(hex).toMatch(/^[0-9a-f]{64}$/);
      }
      const siblings = entry.proof!.map((h) => Buffer.from(h, 'hex'));
      expect(verifyMerkleProof(entry.stellar, BigInt(entry.amount), siblings, merkle.root)).toBe(
        true,
      );
      expect(
        verifyMerkleProof(entry.stellar, BigInt(entry.amount) + 1n, siblings, merkle.root),
      ).toBe(false);
    }
  });
});

describe('writeManifestFile (audit-trail overwrite protection, #94)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'splitstream-write-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function manifestFixture(overrides: Partial<Parameters<typeof buildManifest>[0]> = {}) {
    return buildManifest({
      cycleId: 3,
      poolAmount: '100',
      totalIssuesClosed: 2,
      entries: [
        {
          github: 'octocat',
          stellar: REGISTRY.contributors[0]!.stellar,
          issuesClosed: 2,
          amount: '100',
        },
      ],
      dustRemainder: '0',
      merkleRoot: 'ab'.repeat(32),
      generatedAt: '2026-09-08T00:00:00.000Z',
      ...overrides,
    });
  }

  function committedPath(): string {
    return join(dir, 'cycle-3.json');
  }

  it('writes a new committed manifest and reports the path', () => {
    const manifest = manifestFixture();
    const result = writeManifestFile({ manifestDir: dir, manifest });

    expect(result).toEqual({ path: committedPath(), wrote: true });
    const raw = readFileSync(committedPath(), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual(manifest);
    expect(readLastManifestWindow(dir)).toEqual({
      cycleId: 3,
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
  });

  it('creates the manifest directory when it does not exist', () => {
    const nested = join(dir, 'manifests', 'nested');
    const result = writeManifestFile({ manifestDir: nested, manifest: manifestFixture() });
    expect(existsSync(result.path)).toBe(true);
    expect(result.path).toBe(join(nested, 'cycle-3.json'));
  });

  it('treats identical content as an idempotent no-op and leaves the bytes untouched', () => {
    writeManifestFile({ manifestDir: dir, manifest: manifestFixture() });
    const before = readFileSync(committedPath(), 'utf8');

    const result = writeManifestFile({ manifestDir: dir, manifest: manifestFixture() });

    expect(result).toEqual({ path: committedPath(), wrote: false });
    expect(readFileSync(committedPath(), 'utf8')).toBe(before);
  });

  it('refuses different content and preserves the existing manifest byte-for-byte', () => {
    writeManifestFile({ manifestDir: dir, manifest: manifestFixture() });
    const before = readFileSync(committedPath(), 'utf8');

    expect(() =>
      writeManifestFile({
        manifestDir: dir,
        manifest: manifestFixture({ poolAmount: '200', dustRemainder: '0' }),
      }),
    ).toThrow(ManifestError);
    expect(() =>
      writeManifestFile({ manifestDir: dir, manifest: manifestFixture({ poolAmount: '200' }) }),
    ).toThrow(/different content/);

    expect(readFileSync(committedPath(), 'utf8')).toBe(before);
  });

  it('refuses a generatedAt-only difference (the next cycle window boundary)', () => {
    writeManifestFile({ manifestDir: dir, manifest: manifestFixture() });
    const before = readFileSync(committedPath(), 'utf8');

    expect(() =>
      writeManifestFile({
        manifestDir: dir,
        manifest: manifestFixture({ generatedAt: '2026-09-09T00:00:00.000Z' }),
      }),
    ).toThrow(ManifestError);
    expect(readFileSync(committedPath(), 'utf8')).toBe(before);
  });

  it('refuses to overwrite a corrupt manifest instead of clobbering the audit trail', () => {
    writeFileSync(committedPath(), '{not json');

    expect(() =>
      writeManifestFile({ manifestDir: dir, manifest: manifestFixture() }),
    ).toThrow(ManifestError);
    expect(readFileSync(committedPath(), 'utf8')).toBe('{not json');
  });

  it('refuses a filename/content cycleId disagreement', () => {
    writeFileSync(
      committedPath(),
      JSON.stringify({ ...manifestFixture(), cycleId: 99 }),
    );
    const before = readFileSync(committedPath(), 'utf8');

    expect(() =>
      writeManifestFile({ manifestDir: dir, manifest: manifestFixture() }),
    ).toThrow(/cycleId=99/);
    expect(readFileSync(committedPath(), 'utf8')).toBe(before);
  });

  it('overwrites dry-run artifacts freely without touching the committed manifest', () => {
    writeManifestFile({ manifestDir: dir, manifest: manifestFixture() });
    const committedBefore = readFileSync(committedPath(), 'utf8');

    writeManifestFile({
      manifestDir: dir,
      manifest: manifestFixture({ poolAmount: '1' }),
      dryRun: true,
    });
    const result = writeManifestFile({
      manifestDir: dir,
      manifest: manifestFixture({ poolAmount: '2' }),
      dryRun: true,
    });

    expect(result).toEqual({ path: join(dir, manifestFileName(3, true)), wrote: true });
    expect(JSON.parse(readFileSync(result.path, 'utf8')).poolAmount).toBe('2');
    expect(readFileSync(committedPath(), 'utf8')).toBe(committedBefore);
    expect(readLastManifestWindow(dir)?.cycleId).toBe(3);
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
    expect(
      buildManifestSummaryMarkdown(manifest, { manifestPath: 'manifests/cycle-4.json', dryRun: false }),
    ).toBe(
      [
        '## Distribution manifest — cycle 4',
        '',
        '- Generated: `2026-09-08T00:00:00.000Z`',
        '- Pool: `5000000000` stroops',
        '- Total issues closed: 4',
        '- Dust remainder: `3` stroops (left in vault)',
        `- Merkle root: \`${'ab'.repeat(32)}\``,
        '- Manifest: `manifests/cycle-4.json`',
        '- Dry run: no',
        '',
        '| Contributor | Issues closed | Amount (stroops) | Stellar |',
        '| --- | ---: | ---: | --- |',
        '| octocat | 3 | 3750000000 | GAAAA |',
        '| some-dev | 1 | 1250000000 | GBBBB |',
        '',
      ].join('\n'),
    );
  });

  it('omits optional lines and renders an empty entry list', () => {
    const manifest = buildManifest({
      cycleId: 0,
      poolAmount: '100',
      totalIssuesClosed: 0,
      entries: [],
      dustRemainder: '100',
      merkleRoot: '00'.repeat(32),
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
    const summary = buildManifestSummaryMarkdown(manifest);
    expect(summary).not.toContain('- Manifest:');
    expect(summary).not.toContain('- Dry run:');
    expect(summary).toContain('| _none_ | 0 | 0 | — |');
  });
});

describe('writeManifestAtomically', () => {
  function sampleManifest(cycleId: number) {
    return buildManifest({
      cycleId,
      poolAmount: '100',
      totalIssuesClosed: 1,
      entries: [{ github: 'octocat', stellar: 'GAAAA', issuesClosed: 1, amount: '100' }],
      dustRemainder: '0',
      merkleRoot: '00'.repeat(32),
      generatedAt: '2026-09-08T00:00:00.000Z',
    });
  }

  it('creates the directory, writes the exact JSON, and leaves no temp file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'splitstream-atomic-'));
    try {
      const path = join(dir, 'nested', 'cycle-4.json');
      const manifest = sampleManifest(4);
      writeManifestAtomically(path, manifest);
      expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
      expect(readdirSync(join(dir, 'nested'))).toEqual(['cycle-4.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('atomically replaces an existing manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'splitstream-atomic-'));
    try {
      const path = join(dir, 'cycle-4.json');
      writeFileSync(path, '{"stale":true}\n');
      writeManifestAtomically(path, sampleManifest(4));
      expect(JSON.parse(readFileSync(path, 'utf8')).cycleId).toBe(4);
      expect(readdirSync(dir)).toEqual(['cycle-4.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves no temp file and does not clobber the target when the rename fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'splitstream-atomic-'));
    try {
      // A directory at the target path makes rename(file -> dir) fail after
      // the temp file has been fully written — the crash/failure path.
      const path = join(dir, 'cycle-4.json');
      mkdirSync(path);
      expect(() => writeManifestAtomically(path, sampleManifest(4))).toThrow(ManifestError);
      expect(existsSync(path)).toBe(true);
      expect(readdirSync(dir)).toEqual(['cycle-4.json']);
      expect(readdirSync(path)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
