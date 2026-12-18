import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describeError, findContributor, type SplitstreamConfig } from './registry.js';

/**
 * Issue-count -> payout computation. The formula is FROZEN (shared contract
 * with splitstream-core and splitstream-sdk-cli):
 *
 *   contributor_amount = floor(cycle_pool_amount * contributor_issues_closed / total_issues_closed_this_cycle)
 *
 * A qualifying issue is any issue closed via a merged PR containing a
 * recognized closing keyword — no label of any kind is required. `cycle_pool_amount`
 * is an explicit workflow input in stroops (never inferred). The
 * integer-division remainder is never silently dropped and never redistributed:
 * it is recorded as `dustRemainder` and left in the vault for a future reserve
 * sweep. All monetary amounts are decimal strings end-to-end — BigInt only at
 * the point of use, never JS number.
 */

export class ManifestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManifestError';
  }
}

export interface PayoutEntry {
  github: string;
  stellar: string;
  /** Distinct issues closed by this contributor's PRs this cycle. */
  issuesClosed: number;
  /** Stroops as a decimal string. */
  amount: string;
}

export interface PayoutResult {
  entries: PayoutEntry[];
  totalIssuesClosed: number;
  /** Stroops as a decimal string. */
  totalDistributed: string;
  /** Stroops as a decimal string; pool - sum(amounts). */
  dustRemainder: string;
}

export interface DistributionManifest {
  cycleId: number;
  generatedAt: string;
  /** Stroops as a decimal string. */
  poolAmount: string;
  totalIssuesClosed: number;
  entries: PayoutEntry[];
  /** Stroops as a decimal string. */
  dustRemainder: string;
  /** Hex-encoded 32-byte Merkle root over the payout leaves. */
  merkleRoot: string;
}

export function computePayouts(
  issuesByGithub: Map<string, number>,
  registry: SplitstreamConfig,
  poolAmount: bigint,
): PayoutResult {
  if (poolAmount <= 0n) {
    throw new ManifestError(
      `cycle_pool_amount must be a positive integer (stroops), got ${poolAmount}`,
    );
  }

  const totalIssuesClosed = [...issuesByGithub.values()].reduce((sum, count) => sum + count, 0);
  if (totalIssuesClosed <= 0) {
    throw new ManifestError(
      'no issues were closed this cycle; refusing to compute a distribution over a zero-issue cycle',
    );
  }

  const entries: PayoutEntry[] = [];
  for (const [github, issuesClosed] of issuesByGithub) {
    const contributor = findContributor(registry, github);
    if (contributor === undefined) {
      // countIssuesByContributor() guarantees membership; reaching this is a bug, fail loudly.
      throw new ManifestError(
        `internal error: contributor '${github}' has closed issues but is missing from the registry`,
      );
    }
    const amount = (poolAmount * BigInt(issuesClosed)) / BigInt(totalIssuesClosed); // floor
    entries.push({
      github: contributor.github,
      stellar: contributor.stellar,
      issuesClosed,
      amount: amount.toString(),
    });
  }

  // Deterministic review order: most issues closed first, then handle.
  entries.sort((a, b) => b.issuesClosed - a.issuesClosed || a.github.localeCompare(b.github));

  assertUniquePayoutAddresses(entries);

  const totalDistributed = entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
  const dustRemainder = poolAmount - totalDistributed;

  return {
    entries,
    totalIssuesClosed,
    totalDistributed: totalDistributed.toString(),
    dustRemainder: dustRemainder.toString(),
  };
}

export interface ManifestWindow {
  cycleId: number;
  /** `generatedAt` of the last committed manifest — the new cycle's `since` boundary. */
  generatedAt: string;
}

/**
 * Rejects payout entries that share a Stellar address. Two entries for one
 * address would put two leaves for the same payee in the tree, making that
 * payee's claim ambiguous; the registry's duplicate-handle check cannot catch
 * it because two GitHub handles can (mistakenly) point at one wallet.
 *
 * Addresses are compared case-insensitively: strkeys are uppercase base32, so a
 * case-only difference is the same account.
 */
function assertUniquePayoutAddresses(entries: PayoutEntry[]): void {
  const ownerByAddress = new Map<string, string>();
  for (const entry of entries) {
    const key = entry.stellar.toUpperCase();
    const owner = ownerByAddress.get(key);
    if (owner !== undefined) {
      throw new ManifestError(
        `duplicate stellar address in payout entries: '${entry.stellar}' is assigned to both ` +
          `'${owner}' and '${entry.github}'; each contributor must have a distinct payout address`,
      );
    }
    ownerByAddress.set(key, entry.github);
  }
}

/** Reads and parses one manifest file, failing loudly with its path on any problem. */
function readManifestJson(path: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ManifestError(`cannot read committed manifest '${path}': ${describeError(err)}`, {
      cause: err,
    });
  }

  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ManifestError(`committed manifest '${path}' is not valid JSON: ${describeError(err)}`, {
      cause: err,
    });
  }
}

/**
 * Finds the last posted cycle from this repo's committed audit trail
 * (`manifests/cycle-<id>.json`), which is the source of truth for the next
 * cycle's window — the deployed contract cannot enumerate cycles.
 *
 * Returns `null` when no manifest exists yet (cycle 0 — the caller falls back
 * to the `since`/`cycle_id` workflow inputs). Throws on a corrupt audit trail
 * (unreadable directory, malformed JSON, missing `generatedAt`, or a filename
 * whose `<id>` disagrees with the manifest's `cycleId`) — never guesses.
 */
export function readLastManifestWindow(manifestDir: string): ManifestWindow | null {
  let entries;
  try {
    entries = readdirSync(manifestDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null; // no audit trail yet — this is cycle 0
    }
    throw new ManifestError(
      `cannot read manifest directory '${manifestDir}': ${describeError(err)}`,
      { cause: err },
    );
  }

  // cycle-<id>.json only — dry-run artifacts (cycle-<id>.dry-run.json) never count.
  const ids = entries
    .filter((entry) => entry.isFile())
    .map((entry) => /^cycle-(\d+)\.json$/.exec(entry.name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .filter((id) => Number.isSafeInteger(id));
  if (ids.length === 0) return null;

  const lastCycleId = Math.max(...ids);
  const path = join(manifestDir, `cycle-${lastCycleId}.json`);
  const parsed = readManifestJson(path);

  const cycleId = (parsed as { cycleId?: unknown }).cycleId;
  if (cycleId !== lastCycleId) {
    throw new ManifestError(
      `committed manifest '${path}' has cycleId=${cycleId}; filename and content disagree`,
    );
  }
  const generatedAt = (parsed as { generatedAt?: unknown }).generatedAt;
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new ManifestError(
      `committed manifest '${path}' is missing a valid generatedAt timestamp`,
    );
  }
  return { cycleId: lastCycleId, generatedAt };
}

export function buildManifest(opts: {
  cycleId: number;
  poolAmount: string;
  totalIssuesClosed: number;
  entries: PayoutEntry[];
  dustRemainder: string;
  merkleRoot: string;
  generatedAt?: string;
}): DistributionManifest {
  return {
    cycleId: opts.cycleId,
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    poolAmount: opts.poolAmount,
    totalIssuesClosed: opts.totalIssuesClosed,
    entries: opts.entries,
    dustRemainder: opts.dustRemainder,
    merkleRoot: opts.merkleRoot,
  };
}

/** `cycle-<id>.json` for a committed manifest, `cycle-<id>.dry-run.json` for a dry run. */
export function manifestFileName(cycleId: number, dryRun = false): string {
  return dryRun ? `cycle-${cycleId}.dry-run.json` : `cycle-${cycleId}.json`;
}

function serializeManifest(manifest: DistributionManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export interface ManifestWriteResult {
  path: string;
  /** False when an identical manifest already existed and the file was left untouched. */
  wrote: boolean;
}

/**
 * Writes the cycle manifest, refusing to rewrite an existing committed
 * `cycle-<id>.json` with different content.
 *
 * The committed manifest is the audit trail — it defines the next cycle's
 * window, and the on-chain root is expected to be reproducible from it — so a
 * second run for the same cycle may only reproduce it exactly. Identical content
 * (deep-equal JSON) is a no-op success, which keeps workflow re-runs idempotent;
 * any difference, a corrupt file, or a `cycleId` that disagrees with the
 * filename throws {@link ManifestError} and leaves the file byte-for-byte
 * intact. Dry-run artifacts are not the audit trail, so they are overwritten
 * freely.
 */
export function writeManifestFile(opts: {
  manifestDir: string;
  manifest: DistributionManifest;
  dryRun?: boolean;
}): ManifestWriteResult {
  const dryRun = opts.dryRun ?? false;
  const path = join(opts.manifestDir, manifestFileName(opts.manifest.cycleId, dryRun));
  mkdirSync(opts.manifestDir, { recursive: true });

  if (!dryRun && existsSync(path)) {
    const existing = readManifestJson(path);
    const existingCycleId = (existing as { cycleId?: unknown }).cycleId;
    if (existingCycleId !== opts.manifest.cycleId) {
      throw new ManifestError(
        `existing manifest '${path}' has cycleId=${existingCycleId}; refusing to overwrite it with ` +
          `cycle ${opts.manifest.cycleId}`,
      );
    }
    if (!isDeepStrictEqual(existing, opts.manifest)) {
      throw new ManifestError(
        `refusing to overwrite existing manifest '${path}' with different content: the committed ` +
          `manifest is cycle ${opts.manifest.cycleId}'s audit trail and the next cycle's window ` +
          `boundary. Re-run with inputs that reproduce it exactly, or use a new cycle id.`,
      );
    }
    return { path, wrote: false };
  }

  writeFileSync(path, serializeManifest(opts.manifest));
  return { path, wrote: true };
}