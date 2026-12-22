import { getOctokit } from '@actions/github';
import type { RepoRef } from '../schemas/splitstream.schema.js';
import { describeError } from './registry.js';

/**
 * Ingestion layer: crawls every repo in the registry for PRs merged inside the
 * cycle window and resolves GitHub closing-keyword references to the issues
 * they closed. That is all — a qualifying issue is simply one closed via a
 * merged PR containing a recognized closing keyword. No label of any kind is
 * read or required: issue labels are informational only and play no role in
 * payout math.
 *
 * The window is one shared boundary for the whole org — a contributor who
 * shipped work in two repos this cycle gets one combined amount, not two
 * separate claims. Issue numbers are only unique *within* a repo, so an issue
 * is always resolved as the (owner, repo, issueNumber) triple.
 *
 * Every external call is wrapped with explicit error handling. API/network
 * failures abort the run (loud, via IngestError).
 */

export type Octokit = ReturnType<typeof getOctokit>;

export class IngestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'IngestError';
  }
}

export interface MergedPullRequest {
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  mergedAt: string; // ISO 8601
  body: string | null;
  /** GitHub's `updated_at` for the PR, when present (ISO 8601). */
  updatedAt: string | null;
  /**
   * Timestamp of a post-merge PR update, or null when none was observed.
   * GitHub's REST API exposes no separate body-edit timestamp, so an
   * `updated_at` later than `mergedAt` is recorded here and warned about as a
   * possible post-merge body edit that changed closing references.
   */
  bodyEditedAt: string | null;
}

/** One (PR, closing issue) pair that survived ingestion. */
export interface Contribution {
  owner: string;
  repo: string;
  prNumber: number;
  prAuthor: string;
  prTitle: string;
  issueNumber: number;
}

export interface IngestedCycle {
  contributions: Contribution[];
  mergedPrCount: number;
  /**
   * Merged PRs in the window that look like reverts (GitHub's Revert button or
   * `git revert` output). Detection is best-effort and changes no counts — see
   * the revert policy in `src/counts.ts`: a revert never un-counts. These are
   * surfaced so the run log shows which paid work was undone.
   */
  revertedPrs: Array<{ owner: string; repo: string; number: number; author: string; title: string }>;
  warnings: string[];
}

/**
 * GitHub's closing-keyword set: close/closes/closed, fix/fixes/fixed,
 * resolve/resolves/resolved, followed by #<issue-number>. Issue references are
 * only ever matched inside the PR's own repo — cross-repo refs like
 * `owner/repo#123` are not (GitHub only auto-closes same-repo issues).
 *
 * The regex is deliberately permissive about what sits between the keyword and
 * the `#`: GitHub accepts any whitespace (including newlines) and colons, and
 * the keyword may be surrounded by punctuation or formatting. It also accepts
 * markdown link forms such as `fixes [#linked issue](https://.../123)`.
 */
export const CLOSING_KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\b[\s:,.:;-]*(?:#|\/(?:issues|pulls)\/)(\d+)\b/gi;

/** Character used for removed content so matches cannot cross an ignored region. */
const IGNORED_MARKER = '\u0000';

/** Replaces each character with `filler` while preserving line breaks. */
function replacePreservingNewlines(value: string, filler: string): string {
  return value.replace(/[^\r\n]/g, filler);
}

/** Returns true when a line contains only spaces, tabs, or a trailing carriage return. */
function isBlankLine(line: string): boolean {
  return /^[ \t\r]*$/.test(line);
}

/**
 * Returns true when an unquoted line starts a block that ends a blockquote
 * paragraph, so it must not be treated as a lazy continuation line.
 */
function startsQuoteEndingBlock(line: string): boolean {
  const content = line.endsWith('\r') ? line.slice(0, -1) : line;
  return (
    /^ {0,3}(?:#{1,6}(?:[ \t]|$)|<!--|(?:[-+*]|\d{1,9}[.)])[ \t]+)/.test(content) ||
    /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(content)
  );
}

/** Returns true when the line after `newlineIndex` is blank. */
function blankLineFollows(body: string, newlineIndex: number): boolean {
  let j = newlineIndex + 1;
  while (j < body.length) {
    const c = body.charAt(j);
    if (c === '\r' || c === ' ' || c === '\t') {
      j += 1;
      continue;
    }
    return c === '\n';
  }
  return true;
}

/**
 * Removes quoted examples, fenced code blocks, inline code spans, and HTML
 * comments before closing keywords are matched. Code, quotes, and attached
 * comments become a non-whitespace marker (line breaks stay) so matches cannot
 * cross them. Comments next to existing whitespace keep that whitespace.
 */
function stripIgnoredMarkdown(body: string): string {
  let result = '';
  let i = 0;
  let fence: { char: string; length: number } | null = null;
  let inBlockquote = false;

  while (i < body.length) {
    const lineStart = i === 0 || body.charAt(i - 1) === '\n';

    if (fence !== null) {
      let lineEnd = body.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = body.length;
      const line = body.slice(i, lineEnd);
      result += replacePreservingNewlines(line, IGNORED_MARKER);
      const matchLine = line.endsWith('\r') ? line.slice(0, -1) : line;
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(matchLine);
      if (closing !== null) {
        const run = closing[1] ?? '';
        if (run.charAt(0) === fence.char && run.length >= fence.length) fence = null;
      }
      if (lineEnd < body.length) {
        result += '\n';
        i = lineEnd + 1;
      } else {
        i = lineEnd;
      }
      continue;
    }

    if (lineStart) {
      let lineEnd = body.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = body.length;
      const line = body.slice(i, lineEnd);
      const content = line.endsWith('\r') ? line.slice(0, -1) : line;

      if (isBlankLine(line)) {
        inBlockquote = false;
        result += line;
        result += lineEnd < body.length ? '\n' : '';
        i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
        continue;
      }

      if (/^ {0,3}>/.test(content)) {
        inBlockquote = !/^ {0,3}>[ \t]*$/.test(content);
        result += replacePreservingNewlines(line, IGNORED_MARKER);
        result += lineEnd < body.length ? '\n' : '';
        i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
        continue;
      }

      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
      if (opening !== null) {
        const run = opening[1] ?? '';
        const info = opening[2] ?? '';
        if (run.charAt(0) !== '`' || !info.includes('`')) {
          inBlockquote = false;
          result += replacePreservingNewlines(line, IGNORED_MARKER);
          result += lineEnd < body.length ? '\n' : '';
          i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
          fence = { char: run.charAt(0), length: run.length };
          continue;
        }
      }

      if (inBlockquote) {
        if (!startsQuoteEndingBlock(content)) {
          result += replacePreservingNewlines(line, IGNORED_MARKER);
          result += lineEnd < body.length ? '\n' : '';
          i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
          continue;
        }
        inBlockquote = false;
      }
    }

    if (body.startsWith('<!--', i)) {
      const closingIndex = body.indexOf('-->', i + 4);
      const end = closingIndex === -1 ? body.length : closingIndex + 3;
      const before = i > 0 ? body.charAt(i - 1) : '';
      const after = end < body.length ? body.charAt(end) : '';
      const keepWhitespace =
        before === '' || after === '' || /\s/.test(before) || /\s/.test(after);
      result += replacePreservingNewlines(body.slice(i, end), keepWhitespace ? ' ' : IGNORED_MARKER);
      i = end;
      continue;
    }

    if (body.charAt(i) === '`') {
      let runLength = 1;
      while (body.charAt(i + runLength) === '`') runLength += 1;

      let search = i + runLength;
      let closingIndex = -1;
      while (search < body.length) {
        if (body.charAt(search) === '\n' && blankLineFollows(body, search)) break;
        if (body.charAt(search) !== '`') {
          search += 1;
          continue;
        }
        let closingLength = 1;
        while (body.charAt(search + closingLength) === '`') closingLength += 1;
        if (closingLength === runLength) {
          closingIndex = search;
          break;
        }
        search += closingLength;
      }

      if (closingIndex === -1) {
        result += body.slice(i, i + runLength);
        i += runLength;
      } else {
        result += replacePreservingNewlines(
          body.slice(i, closingIndex + runLength),
          IGNORED_MARKER,
        );
        i = closingIndex + runLength;
      }
      continue;
    }

    result += body.charAt(i);
    i += 1;
  }

  return result;
}

/**
 * Extracts closing references from prose, ignoring quoted examples, fenced code
 * blocks, inline code spans, and HTML comments.
 */
export function extractClosingIssueRefs(body: string | null): number[] {
  if (body === null || body === '') return [];
  const cleaned = stripIgnoredMarkdown(body);
  const refs = new Set<number>();
  CLOSING_KEYWORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOSING_KEYWORD_RE.exec(cleaned)) !== null) {
    refs.add(Number(match[1]));
  }
  return [...refs];
}

/**
 * Best-effort detection of a revert PR: GitHub's Revert button produces the
 * title `Revert "<original title>"` with the body `This reverts commit <sha>`,
 * and `git revert` produces the same body line. A PR that matches is reported
 * (never netted — see the revert policy in `src/counts.ts`).
 */
const REVERT_TITLE_RE = /^revert\s+"/i;
const REVERT_BODY_RE = /\bthis reverts commit\b/i;

export function isRevertPullRequest(pr: { title: string; body: string | null }): boolean {
  if (REVERT_TITLE_RE.test(pr.title.trim())) return true;
  return pr.body !== null && REVERT_BODY_RE.test(pr.body);
}

export async function findMergedPullRequests(
  octokit: Octokit,
  repos: RepoRef[],
  sinceIso: string,
): Promise<{ prs: MergedPullRequest[]; warnings: string[] }> {
  const prs: MergedPullRequest[] = [];
  const warnings: string[] = [];

  // The window is half-open — [since, now) — and the boundary is decided on
  // parsed epochs, never on the raw strings. `since` is operator-supplied and is
  // only validated through Date.parse, which accepts shapes (a +02:00 offset,
  // a date-only value) that do not sort lexicographically alongside GitHub's
  // canonical `YYYY-MM-DDTHH:MM:SSZ` merged_at values. Comparing them as strings
  // silently drops in-window PRs, which understates totalIssuesClosed and so
  // overpays every contributor in the cycle.
  const sinceMs = Date.parse(sinceIso);
  if (Number.isNaN(sinceMs)) {
    throw new IngestError(
      `cycle window boundary is not a valid ISO 8601 timestamp: '${sinceIso}'`,
    );
  }

  for (const { owner: rawOwner, name: rawRepo } of repos) {
    let owner = rawOwner;
    let repo = rawRepo;

    if (typeof octokit.rest.repos?.get === 'function') {
      try {
        const { data: repoData } = await octokit.rest.repos.get({ owner: rawOwner, repo: rawRepo });
        if (repoData?.owner?.login && repoData?.name) {
          if (repoData.owner.login !== rawOwner || repoData.name !== rawRepo) {
            warnings.push(
              `repository ${rawOwner}/${rawRepo} moved to ${repoData.owner.login}/${repoData.name}; using canonical location`,
            );
            owner = repoData.owner.login;
            repo = repoData.name;
          }
        }
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          throw new IngestError(
            `repository ${rawOwner}/${rawRepo} was not found (deleted or transferred without redirect)`,
            { cause: err },
          );
        }
        throw new IngestError(
          `failed to resolve repository ${rawOwner}/${rawRepo}: ${describeError(err)}`,
          { cause: err },
        );
      }
    }
    // GitHub's list endpoint cannot filter by merged_at, so narrow the crawl
    // by ordering: sort by updated_at descending and stop paging once a whole
    // page was last updated before the window. That is safe because merging
    // updates a PR, so merged_at <= updated_at — a PR merged inside the
    // window cannot appear on a page where every updated_at predates it. The
    // exact merged_at >= since filter below still decides inclusion.
    const results: Array<{
      number: number;
      title: string;
      body: string | null;
      merged_at: string | null;
      updated_at: string;
      user: { login: string } | null;
    }> = [];

    if (typeof octokit.graphql === 'function') {
      interface GraphQLSearchResponse {
        search: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: Array<{
            number: number;
            title: string;
            body: string | null;
            mergedAt: string | null;
            updatedAt: string;
            author: { login: string } | null;
          } | null>;
        };
      }

      const query = `
        query($q: String!, $cursor: String) {
          search(query: $q, type: ISSUE, first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              ... on PullRequest {
                number
                title
                body
                mergedAt
                updatedAt
                author { login }
              }
            }
          }
        }
      `;

      try {
        let cursor: string | null = null;
        for (;;) {
          const res: GraphQLSearchResponse = await octokit.graphql(query, {
            q: `repo:${owner}/${repo} is:pr is:merged merged:>=${sinceIso}`,
            cursor,
          });
          for (const node of res.search.nodes) {
            if (!node || typeof node.number !== 'number') continue;
            results.push({
              number: node.number,
              title: node.title,
              body: node.body ?? null,
              merged_at: node.mergedAt,
              updated_at: node.updatedAt,
              user: node.author ? { login: node.author.login } : null,
            });
          }
          if (!res.search.pageInfo.hasNextPage || !res.search.pageInfo.endCursor) break;
          cursor = res.search.pageInfo.endCursor;
        }
      } catch (err) {
        throw new IngestError(
          `failed to search merged PRs via GraphQL for ${owner}/${repo}: ${describeError(err)}`,
          { cause: err },
        );
      }
    } else {
      try {
        for (let page = 1; ; page++) {
          const { data } = await octokit.rest.pulls.list({
            owner,
            repo,
            state: 'closed',
            sort: 'updated',
            direction: 'desc',
            per_page: 100,
            page,
          });
          results.push(...data);
          if (data.length < 100) break;
          const pagePredatesWindow = data.every((pr) => {
            const updatedMs = Date.parse(pr.updated_at);
            return !Number.isNaN(updatedMs) && updatedMs < sinceMs;
          });
          if (pagePredatesWindow) break;
        }
      } catch (err) {
        throw new IngestError(
          `failed to list closed PRs for ${owner}/${repo}: ${describeError(err)}`,
          { cause: err },
        );
      }
    }

    for (const pr of results) {
      if (pr.merged_at === null) continue; // closed without merging
      const mergedAtMs = Date.parse(pr.merged_at);
      if (Number.isNaN(mergedAtMs)) {
        warnings.push(
          `PR #${pr.number} in ${owner}/${repo} has an unparseable merged_at '${pr.merged_at}'; skipped`,
        );
        continue;
      }
      if (mergedAtMs < sinceMs) continue; // outside this cycle's window (half-open: the boundary is included)
      const author = pr.user?.login;
      if (author === undefined || author === '') {
        warnings.push(`PR #${pr.number} in ${owner}/${repo} has no author; skipped`);
        continue;
      }

      const updatedAt = pr.updated_at ?? null;
      let bodyEditedAt: string | null = null;
      if (updatedAt !== null) {
        const updatedAtMs = Date.parse(updatedAt);
        if (Number.isNaN(updatedAtMs)) {
          warnings.push(
            `PR #${pr.number} in ${owner}/${repo} has an unparseable updated_at '${updatedAt}'; ` +
              `post-merge edit detection skipped`,
          );
        } else if (updatedAtMs > mergedAtMs) {
          bodyEditedAt = updatedAt;
          warnings.push(
            `PR #${pr.number} in ${owner}/${repo} was updated after merge at ${updatedAt} ` +
              `(merged_at ${pr.merged_at}); its body may have been edited post-merge and changed ` +
              `closing references — verify before payout`,
          );
        }
      }

      prs.push({
        owner,
        repo,
        number: pr.number,
        title: pr.title,
        author,
        mergedAt: pr.merged_at,
        body: pr.body ?? null,
        updatedAt,
        bodyEditedAt,
      });
    }
  }

  // Deterministic merged-time order: cycle-level dedup credits the first
  // merged PR that closed an issue, so cross-repo iteration order must not
  // decide attribution. Tie-break on owner/repo/number for stability.
  prs.sort((a, b) => {
    const byTime = Date.parse(a.mergedAt) - Date.parse(b.mergedAt);
    if (byTime !== 0) return byTime;
    const ka = `${a.owner}/${a.repo}#${a.number}`;
    const kb = `${b.owner}/${b.repo}#${b.number}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { prs, warnings };
}

export async function ingestCycle(
  octokit: Octokit,
  repos: RepoRef[],
  sinceIso: string,
): Promise<IngestedCycle> {
  const { prs, warnings } = await findMergedPullRequests(octokit, repos, sinceIso);

  const contributions: Contribution[] = [];
  const revertedPrs: IngestedCycle['revertedPrs'] = [];
  for (const pr of prs) {
    if (isRevertPullRequest(pr)) {
      revertedPrs.push({
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        author: pr.author,
        title: pr.title,
      });
    }
    const refs = extractClosingIssueRefs(pr.body);
    for (const issueNumber of refs) {
      contributions.push({
        owner: pr.owner,
        repo: pr.repo,
        prNumber: pr.number,
        prAuthor: pr.author,
        prTitle: pr.title,
        issueNumber,
      });
    }
  }

  return { contributions, mergedPrCount: prs.length, revertedPrs, warnings };
}
