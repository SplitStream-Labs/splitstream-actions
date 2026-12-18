import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildManifest,
  computePayouts,
  manifestFileName,
  ManifestError,
  readLastManifestWindow,
  writeManifestFile,
} from '../src/manifest.js';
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
  it('produces the shared manifest contract shape', () => {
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
      cycleId: 4,
      generatedAt: '2026-09-08T00:00:00.000Z',
      poolAmount: '5000000000',
      totalIssuesClosed: 4,
      entries: [{ github: 'octocat', stellar: 'GAAAA', issuesClosed: 3, amount: '3750000000' }],
      dustRemainder: '3',
      merkleRoot: '00'.repeat(32),
    });
    expect(typeof manifest.merkleRoot).toBe('string');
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