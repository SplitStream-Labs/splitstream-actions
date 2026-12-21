import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDirectory, scanText } from '../src/scanner.js';

/**
 * Precision tests: every file under test/fixtures/scanner-clean looks
 * suspicious to a naive grep but is safe. A rule change that starts flagging
 * any of these lines introduces a noisy false positive and must fail here.
 */
const CLEAN_DIR = fileURLToPath(new URL('./fixtures/scanner-clean', import.meta.url));

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

describe('scanner precision (clean fixtures)', () => {
  const files = listFiles(CLEAN_DIR);

  it('has clean fixtures to check, including a composite action', () => {
    const rel = files.map((f) => relative(CLEAN_DIR, f).split('\\').join('/'));
    expect(rel.length).toBeGreaterThanOrEqual(5);
    expect(rel).toContain('.github/actions/setup-tool/action.yml');
  });

  it.each(files.map((f) => [relative(CLEAN_DIR, f).split('\\').join('/'), f]))(
    '%s produces no findings',
    (rel, full) => {
      expect(scanText(rel, readFileSync(full, 'utf8'))).toEqual([]);
    },
  );

  it('scanDirectory over the whole clean tree produces no findings', () => {
    expect(scanDirectory(CLEAN_DIR)).toEqual([]);
  });
});
