import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { Finding } from './scanner.js';

/**
 * Reviewed suppressions for malware-scanner false positives.
 *
 * Every entry names one rule and one file (or directory, with a trailing
 * `/`), and must carry a human-written `reason` and an `expires` date. An
 * entry stops suppressing once its expiry date has passed, so a suppression
 * is re-reviewed rather than silently living forever. The file is optional;
 * when it is absent nothing is suppressed.
 */

export const DEFAULT_SCAN_IGNORE_PATH = '.github/splitstream-scan-ignore.yml';

export class ScanIgnoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ScanIgnoreError';
  }
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expires must be a YYYY-MM-DD date')
  .refine((value) => {
    const ms = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
  }, 'expires must be a real calendar date');

const ScanIgnoreEntrySchema = z.strictObject({
  rule: z.string().trim().min(1, 'rule is required'),
  path: z
    .string()
    .trim()
    .min(1, 'path is required')
    .refine((p) => !p.includes('*'), 'path must be a literal file or directory/ path, not a glob'),
  line: z.number().int().positive().optional(),
  reason: z.string().trim().min(10, 'reason must explain why the finding is a false positive (10+ chars)'),
  expires: isoDate,
});

const ScanIgnoreConfigSchema = z.strictObject({
  version: z.literal(1).optional(),
  ignores: z.array(ScanIgnoreEntrySchema),
});

export type ScanIgnoreEntry = z.infer<typeof ScanIgnoreEntrySchema>;
export type ScanIgnoreConfig = z.infer<typeof ScanIgnoreConfigSchema>;

/** Parses and validates ignore-config YAML text. Throws ScanIgnoreError. */
export function parseScanIgnoreConfig(text: string, source = DEFAULT_SCAN_IGNORE_PATH): ScanIgnoreConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new ScanIgnoreError(`${source}: invalid YAML: ${(err as Error).message}`, { cause: err });
  }
  if (raw === null || raw === undefined) return { ignores: [] };
  const parsed = ScanIgnoreConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ScanIgnoreError(`${source}: invalid scan ignore config: ${detail}`);
  }
  return parsed.data;
}

/**
 * Loads the ignore config from `rootDir/relPath`. Returns an empty config
 * when the file does not exist; an invalid file throws ScanIgnoreError.
 */
export function loadScanIgnoreConfig(rootDir: string, relPath = DEFAULT_SCAN_IGNORE_PATH): ScanIgnoreConfig {
  const full = join(rootDir, relPath);
  if (!existsSync(full)) return { ignores: [] };
  return parseScanIgnoreConfig(readFileSync(full, 'utf8'), relPath);
}

/** True once `entry.expires` (inclusive, UTC) is in the past. */
export function isExpired(entry: ScanIgnoreEntry, now: Date = new Date()): boolean {
  const endOfDay = Date.parse(`${entry.expires}T00:00:00Z`) + 24 * 60 * 60 * 1000;
  return now.getTime() >= endOfDay;
}

function entryMatches(entry: ScanIgnoreEntry, finding: Finding): boolean {
  if (entry.rule !== finding.rule) return false;
  if (entry.line !== undefined && entry.line !== finding.line) return false;
  const path = entry.path.replace(/^\.\//, '');
  return path.endsWith('/') ? finding.file.startsWith(path) : finding.file === path;
}

export interface ScanIgnoreResult {
  /** Findings that still apply after suppression. */
  findings: Finding[];
  /** Findings suppressed by an active entry, with that entry. */
  suppressed: Array<{ finding: Finding; entry: ScanIgnoreEntry }>;
  /** Entries past their expiry date: they suppress nothing. */
  expired: ScanIgnoreEntry[];
  /** Active entries that matched no finding (candidates for removal). */
  unused: ScanIgnoreEntry[];
}

/**
 * Removes findings covered by an active (unexpired) entry. Expired entries
 * are returned so callers can warn about them; their findings are kept.
 * Scanner bound findings (`scan-limit` / `scan-timeout`) are suppressible
 * like any other rule.
 */
export function applyScanIgnores(
  findings: Finding[],
  config: ScanIgnoreConfig,
  now: Date = new Date(),
): ScanIgnoreResult {
  const active = config.ignores.filter((entry) => !isExpired(entry, now));
  const expired = config.ignores.filter((entry) => isExpired(entry, now));
  const used = new Set<ScanIgnoreEntry>();
  const kept: Finding[] = [];
  const suppressed: ScanIgnoreResult['suppressed'] = [];
  for (const finding of findings) {
    const entry = active.find((candidate) => entryMatches(candidate, finding));
    if (entry === undefined) {
      kept.push(finding);
      continue;
    }
    used.add(entry);
    suppressed.push({ finding, entry });
  }
  return {
    findings: kept,
    suppressed,
    expired,
    unused: active.filter((entry) => !used.has(entry)),
  };
}

/** One-line messages describing suppressions and stale entries for logs. */
export function describeScanIgnores(result: ScanIgnoreResult): { info: string[]; warnings: string[] } {
  const info = result.suppressed.map(
    ({ finding, entry }) =>
      `suppressed ${finding.file}:${finding.line} ${finding.rule} until ${entry.expires}: ${entry.reason}`,
  );
  const warnings = [
    ...result.expired.map(
      (entry) =>
        `scan ignore entry for ${entry.rule} in ${entry.path} expired on ${entry.expires}; ` +
        `it no longer suppresses anything — re-review it or remove it`,
    ),
    ...result.unused.map(
      (entry) => `scan ignore entry for ${entry.rule} in ${entry.path} matched no finding; consider removing it`,
    ),
  ];
  return { info, warnings };
}
