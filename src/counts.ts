import type { Contribution } from './ingest.js';
import { findContributor, type SplitstreamConfig } from './registry.js';

/**
 * Issue-count attribution.
 *
 * Qualifying rule (FROZEN): an issue counts for a contributor when it is
 * closed via a merged PR that contains a recognized closing keyword
 * (Closes/Fixes/Resolves #N) in one of the tracked repos, inside the cycle
 * window. No label of any kind is required — complexity/type labels on issues
 * are informational only and play no role in payout math.
 *
 * Each distinct issue closed by a contributor's PR increments that
 * contributor's count exactly once (the same issue referenced by two PRs from
 * the same author is not double-counted). Counts are summed across every repo
 * in the org before shares are computed. Contributors are attributed to the PR
 * author — the PR closes the issue, the PR author did the work — not the issue
 * author.
 *
 * Revert policy (decided): a merged revert PR never un-counts the issues the
 * work it undoes closed. The qualifying rule above is frozen and event-based —
 * an issue counted when it was closed inside the window — and a revert does
 * not reopen the issue (GitHub never reopens issues on a revert). Un-counting
 * would also require mapping a revert back to its original PR through
 * extra commit→PR API calls whose failure modes must never silently change a
 * payout, and would retroactively edit a manifest (and possibly an on-chain
 * root) that git history and the chain already record. A revert PR is
 * therefore reported loudly (`isRevertPullRequest` in ingest.ts → the
 * `revertedPrs` warning in index.ts) and treated like any other merged PR
 * under the frozen rule: if it carries closing keywords it counts for its own
 * author, and the original contribution stands. Corrections belong to a human
 * decision in a later cycle, never to the math of a cycle already computed.
 *
 * GitHub handles are case-insensitive. Contributions are grouped by lowercased
 * login; registered contributors are emitted under the registry's canonical
 * `github` casing, and unregistered ones under the first-seen login casing.
 *
 * Reopened issues policy: an issue is counted once per cycle, no matter how
 * many times it is closed, reopened, and closed again within the window.
 * Ingestion returns PRs in merged-time order, so the first merged PR to close
 * an issue wins the attribution; later closes of the same
 * `owner/repo#issueNumber` add nothing for anyone. An issue that is open at
 * cycle end (never closed by a merged PR with a closing keyword) never enters
 * the counts at all. Multiple cycles are independent — ingestion already
 * scopes contributions to one window, so an issue closed in a previous cycle
 * cannot be counted here.
 */

export interface UnregisteredContributor {
  github: string;
  issues: number;
  repos: string[];
}

export interface CountsAttribution {
  /** Contributor handle -> number of distinct issues closed by that contributor's PRs. */
  countsByGithub: Map<string, number>;
  /** PR authors who closed issues but are NOT in the registry — they are never paid. */
  unregistered: UnregisteredContributor[];
  /**
   * Non-fatal warnings surfaced for human review. Currently: one issue
   * referenced as closed by PRs from different authors, which can inflate
   * totalIssuesClosed (the payout denominator).
   */
  warnings: string[];
  /** PR authors explicitly excluded from counts (e.g. maintainer cleanup PRs). */
  excluded: Array<{ github: string; issues: number; repos: string[] }>;
}

/** Serialized `unregistered_contributors` action output (deterministic JSON array). */
export function serializeUnregisteredContributors(
  unregistered: UnregisteredContributor[],
): string {
  return JSON.stringify(unregistered);
}

export interface CountIssuesOptions {
  /**
   * Optional list of GitHub handles whose PRs should be excluded from
   * contributor counts and the payout denominator (case-insensitive, leading
   * `@` ignored). Opt-in: omitted/empty counts every registered contributor.
   */
  excludedAuthors?: Iterable<string>;
}

function normalizeHandle(handle: string): string {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

export function countIssuesByContributor(
  contributions: Contribution[],
  registry: SplitstreamConfig,
  options: CountIssuesOptions = {},
): CountsAttribution {
  interface Bucket {
    /** Registry canonical casing for registered users, first-seen login otherwise. */
    display: string;
    registered: boolean;
    issues: Set<string>;
    repos: Set<string>;
  }

  // Grouped by lowercased GitHub login so mixed-case spellings of one handle
  // aggregate into one contributor instead of splitting into separate entries.
  const buckets = new Map<string, Bucket>();
  // Issues already counted this cycle, regardless of author — a close-reopen-
  // re-close sequence adds nothing beyond the first close.
  const seenIssues = new Set<string>();
  // issueKey -> lowercased author handle -> the PR numbers claiming that issue.
  const claimsByIssue = new Map<string, Map<string, { github: string; prs: Set<number> }>>();

  const excludedHandles = new Set<string>();
  if (options.excludedAuthors !== undefined) {
    for (const raw of options.excludedAuthors) {
      const normalized = normalizeHandle(raw);
      if (normalized !== '') excludedHandles.add(normalized);
    }
  }

  for (const contribution of contributions) {
    // Distinctness is per (owner, repo, issueNumber) — issue numbers are only
    // unique within a repo.
    const issueKey = `${contribution.owner}/${contribution.repo}#${contribution.issueNumber}`;

    // Track every claim regardless of the once-per-cycle attribution below so
    // competing authors are always surfaced for review.
    const authorKey = contribution.prAuthor.toLowerCase();
    const claimers =
      claimsByIssue.get(issueKey) ?? new Map<string, { github: string; prs: Set<number> }>();
    const claimer = claimers.get(authorKey) ?? { github: contribution.prAuthor, prs: new Set<number>() };
    claimer.prs.add(contribution.prNumber);
    claimers.set(authorKey, claimer);
    claimsByIssue.set(issueKey, claimers);

    if (seenIssues.has(issueKey)) continue; // already counted this cycle (incl. reopen/re-close)
    seenIssues.add(issueKey);

    const loginKey = contribution.prAuthor.toLowerCase();
    const repoKey = `${contribution.owner}/${contribution.repo}`;
    const existing = buckets.get(loginKey);
    if (existing !== undefined) {
      existing.issues.add(issueKey);
      existing.repos.add(repoKey);
      continue;
    }

    const contributor = findContributor(registry, contribution.prAuthor);
    buckets.set(loginKey, {
      display: contributor?.github ?? contribution.prAuthor,
      registered: contributor !== undefined,
      issues: new Set([issueKey]),
      repos: new Set([repoKey]),
    });
  }

  const countsByGithub = new Map<string, number>();
  const unregistered: UnregisteredContributor[] = [];
  const excluded: CountsAttribution['excluded'] = [];

  // Keep the map's insertion order stable for callers that serialize or
  // summarize it before payout computation. Do not let contribution arrival
  // order determine the order of contributors in the workflow output.
  const sortedBuckets = [...buckets.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [, bucket] of sortedBuckets) {
    const repos = [...bucket.repos].sort();
    if (excludedHandles.has(normalizeHandle(bucket.display))) {
      excluded.push({
        github: bucket.display,
        issues: bucket.issues.size,
        repos,
      });
      continue;
    }
    if (!bucket.registered) {
      unregistered.push({
        github: bucket.display,
        issues: bucket.issues.size,
        repos,
      });
      continue;
    }
    countsByGithub.set(bucket.display, bucket.issues.size);
  }

  // Deterministic output for tooling and summaries: unregistered authors are
  // deduplicated (one entry per case-insensitive login) and sorted by handle;
  // each entry's repos are sorted. Display casing is not lowercased/mutated.
  unregistered.sort((a, b) => {
    const la = a.github.toLowerCase();
    const lb = b.github.toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
    return a.github < b.github ? -1 : a.github > b.github ? 1 : 0;
  });

  excluded.sort((a, b) => {
    const la = normalizeHandle(a.github);
    const lb = normalizeHandle(b.github);
    if (la !== lb) return la < lb ? -1 : 1;
    return a.github < b.github ? -1 : a.github > b.github ? 1 : 0;
  });

  const warnings: string[] = [];
  for (const issueKey of [...claimsByIssue.keys()].sort()) {
    const claimers = [...claimsByIssue.get(issueKey)!.values()];
    if (claimers.length < 2) continue;
    const details = claimers
      .sort((a, b) => a.github.toLowerCase().localeCompare(b.github.toLowerCase()))
      .map((claimer) => `${claimer.github} (#${[...claimer.prs].sort((a, b) => a - b).join(', #')})`)
      .join(', ');
    warnings.push(
      `issue ${issueKey} is referenced as closed by PRs from different authors (${details}); ` +
        `if more than one is a registered contributor this inflates totalIssuesClosed — ` +
        `verify attribution before payout`,
    );
  }

  return { countsByGithub, unregistered, excluded, warnings };
}
