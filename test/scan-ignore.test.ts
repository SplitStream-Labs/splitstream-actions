import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ScanIgnoreError,
  applyScanIgnores,
  describeScanIgnores,
  isExpired,
  loadScanIgnoreConfig,
  parseScanIgnoreConfig,
} from '../src/scan-ignore.js';
import type { Finding } from '../src/scanner.js';

const finding = (file: string, rule: string, line = 1): Finding => ({
  file,
  line,
  rule,
  severity: 'high',
  message: 'm',
  snippet: '',
});

const VALID = `
version: 1
ignores:
  - rule: crypto-miner
    path: docs/threat-model.md
    reason: Documentation names the miner to explain what the scanner blocks.
    expires: 2027-01-31
  - rule: hardcoded-secret
    path: examples/
    line: 3
    reason: Example uses an obviously fake placeholder credential.
    expires: 2026-06-30
`;

describe('scan ignore config', () => {
  it('parses a valid config', () => {
    const config = parseScanIgnoreConfig(VALID);
    expect(config.ignores).toHaveLength(2);
    expect(config.ignores[0]).toMatchObject({ rule: 'crypto-miner', expires: '2027-01-31' });
  });

  it('treats an empty file as no ignores', () => {
    expect(parseScanIgnoreConfig('')).toEqual({ ignores: [] });
  });

  it.each([
    ['missing reason', 'ignores:\n  - rule: r\n    path: a.ts\n    expires: 2027-01-01\n', 'reason'],
    ['short reason', 'ignores:\n  - rule: r\n    path: a.ts\n    reason: fp\n    expires: 2027-01-01\n', 'reason'],
    ['missing expiry', 'ignores:\n  - rule: r\n    path: a.ts\n    reason: reviewed false positive\n', 'expires'],
    ['bad expiry format', 'ignores:\n  - rule: r\n    path: a.ts\n    reason: reviewed false positive\n    expires: "01/02/2027"\n', 'YYYY-MM-DD'],
    ['impossible date', 'ignores:\n  - rule: r\n    path: a.ts\n    reason: reviewed false positive\n    expires: "2027-02-30"\n', 'calendar'],
    ['glob path', 'ignores:\n  - rule: r\n    path: "src/**"\n    reason: reviewed false positive\n    expires: "2027-01-01"\n', 'glob'],
    ['unknown key', 'ignores:\n  - rule: r\n    path: a.ts\n    reason: reviewed false positive\n    expires: "2027-01-01"\n    severity: low\n', 'severity'],
    ['invalid yaml', 'ignores: [\n', 'invalid YAML'],
  ])('rejects a config with %s', (_name, text, message) => {
    expect(() => parseScanIgnoreConfig(text)).toThrow(ScanIgnoreError);
    expect(() => parseScanIgnoreConfig(text)).toThrow(message);
  });

  it('expires at the end of the expiry day (UTC)', () => {
    const entry = { rule: 'r', path: 'a', reason: 'reviewed false positive', expires: '2026-12-31' };
    expect(isExpired(entry, new Date('2026-12-31T23:59:59Z'))).toBe(false);
    expect(isExpired(entry, new Date('2027-01-01T00:00:00Z'))).toBe(true);
  });

  it('suppresses matching findings by rule, path, directory prefix and line', () => {
    const config = parseScanIgnoreConfig(VALID);
    const findings = [
      finding('docs/threat-model.md', 'crypto-miner', 7),
      finding('docs/threat-model.md', 'reverse-shell', 7), // other rule
      finding('docs/other.md', 'crypto-miner'), // other file
      finding('examples/app/config.ts', 'hardcoded-secret', 3),
      finding('examples/app/config.ts', 'hardcoded-secret', 4), // other line
    ];
    const result = applyScanIgnores(findings, config, new Date('2026-06-01T00:00:00Z'));
    expect(result.suppressed.map((s) => `${s.finding.file}:${s.finding.line}`)).toEqual([
      'docs/threat-model.md:7',
      'examples/app/config.ts:3',
    ]);
    expect(result.findings).toHaveLength(3);
    expect(result.expired).toEqual([]);
    expect(result.unused).toEqual([]);
  });

  it('stops suppressing once an entry has expired and reports it', () => {
    const config = parseScanIgnoreConfig(VALID);
    const findings = [finding('examples/app/config.ts', 'hardcoded-secret', 3)];
    const result = applyScanIgnores(findings, config, new Date('2026-07-01T00:00:00Z'));
    expect(result.findings).toEqual(findings);
    expect(result.suppressed).toEqual([]);
    expect(result.expired.map((e) => e.rule)).toEqual(['hardcoded-secret']);
    expect(result.unused.map((e) => e.rule)).toEqual(['crypto-miner']);

    const { warnings } = describeScanIgnores(result);
    expect(warnings.some((w) => w.includes('expired on 2026-06-30'))).toBe(true);
    expect(warnings.some((w) => w.includes('matched no finding'))).toBe(true);
  });

  it('loads from the repo root and returns no ignores when the file is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-ignore-'));
    expect(loadScanIgnoreConfig(dir)).toEqual({ ignores: [] });
    mkdirSync(join(dir, '.github'));
    writeFileSync(join(dir, '.github', 'splitstream-scan-ignore.yml'), VALID);
    expect(loadScanIgnoreConfig(dir).ignores).toHaveLength(2);
  });
});
