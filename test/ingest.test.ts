import { describe, expect, it } from 'vitest';
import {
  IngestError,
  extractClosingIssueRefs,
  findMergedPullRequests,
  ingestCycle,
  isRevertPullRequest,
  type Octokit,
} from '../src/ingest.js';
import type { RepoRef } from '../schemas/splitstream.schema.js';

interface StubPr {
  number: number;
  title: string;
  body: string | null;
  merged_at: string | null;
  updated_at: string;
  user: { login: string } | null;
}

function pr(number: number, mergedAt: string | null, login = 'octocat', updatedAt?: string): StubPr {
  return {
    number,
    title: `PR ${number}`,
    body: 'Closes #1',
    merged_at: mergedAt,
    updated_at: updatedAt ?? mergedAt ?? '2020-01-01T00:00:00Z',
    user: login === '' ? null : { login },
  };
}

/**
 * Minimal Octokit stand-in: `rest.pulls.list` serves the stub's PRs in
 * updated-descending pages, honoring page/per_page, and records call params.
 */
function stubOctokit(
  prsByRepo: Record<string, StubPr[]>,
  calls: Array<Record<string, unknown>> = [],
): Octokit {
  return {
    rest: {
      pulls: {
        list: async (params: { owner: string; repo: string; page: number; per_page: number }) => {
          calls.push({ ...params });
          const all = [...(prsByRepo[`${params.owner}/${params.repo}`] ?? [])].sort((a, b) =>
            b.updated_at.localeCompare(a.updated_at),
          );
          const start = (params.page - 1) * params.per_page;
          return { data: all.slice(start, start + params.per_page) };
        },
      },
    },
  } as unknown as Octokit;
}

const REPOS: RepoRef[] = [{ owner: 'acme', name: 'app' }];

async function window(prs: StubPr[], sinceIso: string, repos: RepoRef[] = REPOS) {
  return findMergedPullRequests(stubOctokit({ 'acme/app': prs }), repos, sinceIso);
}

describe('extractClosingIssueRefs', () => {
  it('matches the canonical closing keywords', () => {
    expect(extractClosingIssueRefs('Closes #42')).toEqual([42]);
    expect(extractClosingIssueRefs('This fixes #7')).toEqual([7]);
    expect(extractClosingIssueRefs('Resolves #9')).toEqual([9]);
    expect(extractClosingIssueRefs('closed #1\nfixed #2\nresolved #3')).toEqual([1, 2, 3]);
  });

  it('matches multiple references in one body', () => {
    expect(extractClosingIssueRefs('Closes #42 and also fixes #7')).toEqual([42, 7]);
  });

  it('deduplicates repeated references', () => {
    expect(extractClosingIssueRefs('Closes #42, fixes #42')).toEqual([42]);
  });

  it('does not match plain issue mentions without a keyword', () => {
    expect(extractClosingIssueRefs('see issue #5 for context')).toEqual([]);
    expect(extractClosingIssueRefs('#42 alone is not a closing reference')).toEqual([]);
  });

  it('does not match partial words or partial numbers', () => {
    expect(extractClosingIssueRefs('this resolves #12abc')).toEqual([]);
    expect(extractClosingIssueRefs('uncloses #3')).toEqual([]);
    expect(extractClosingIssueRefs('refix #3')).toEqual([]);
  });

  it('matches case-insensitively', () => {
    expect(extractClosingIssueRefs('CLOSES #42')).toEqual([42]);
    expect(extractClosingIssueRefs('FiXeS #42')).toEqual([42]);
  });

  it('does not match issue references in other repos', () => {
    // GitHub only auto-closes same-repo issues; owner/repo#N is not a closing ref.
    expect(extractClosingIssueRefs('closes your-org/other#42')).toEqual([]);
  });

  it('handles null and empty bodies', () => {
    expect(extractClosingIssueRefs(null)).toEqual([]);
    expect(extractClosingIssueRefs('')).toEqual([]);
  });

  it('ignores closing references inside fenced code blocks', () => {
    const body = [
      'Closes #1',
      '```ts',
      'Closes #2',
      'Fixes #3',
      '```',
      '~~~',
      'Resolves #4',
      '~~~',
      'Fixes #5',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('ignores closing references inside inline code spans', () => {
    expect(extractClosingIssueRefs('Use `Closes #2` and ``Fixes #3``; closes #1')).toEqual([1]);
  });

  it('ignores closing references inside HTML comments', () => {
    const body = 'Closes #1\n<!-- Closes #2\nFixes #3 -->\nResolves #4';
    expect(extractClosingIssueRefs(body)).toEqual([1, 4]);
  });

  it('ignores closing references in quoted examples', () => {
    const body = '> Closes #2\n>> Fixes #3\n\nResolves #1';
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('ignores lazy continuation lines of a blockquote', () => {
    expect(extractClosingIssueRefs('> quoted example\nCloses #2')).toEqual([]);
    expect(extractClosingIssueRefs('> quoted example\nCloses #2\n\nCloses #1')).toEqual([1]);
  });

  it('ignores blockquotes with leading spaces', () => {
    const body = ['   > Closes #2', '  > Fixes #3', ' > Resolves #4', '', 'Closes #1'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('keeps only real references when prose mixes real and ignored references', () => {
    const body = [
      'Closes #1',
      '```',
      'Closes #2',
      '```',
      'Example: `Fixes #3`',
      '<!-- Resolves #4 -->',
      '> Closes #5',
      '',
      'Also fixes #6 and CLOSES #1.',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 6]);
  });

  it('preserves spacing when removing ignored regions so text cannot join', () => {
    expect(extractClosingIssueRefs('Clo<!-- -->ses #9')).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through inline code', () => {
    expect(extractClosingIssueRefs('Closes `draft` #42')).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through an HTML comment', () => {
    expect(extractClosingIssueRefs('Closes<!-- -->#42')).toEqual([]);
    expect(extractClosingIssueRefs('Closes <!-- --> #42')).toEqual([42]);
  });

  it('does not bridge a keyword to an issue number through a fenced code block', () => {
    const body = ['Closes', '```', 'note', '```', '#42'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([]);
  });

  it('does not bridge a keyword to an issue number through a blockquote', () => {
    const body = ['Closes', '> quoted example', '#42'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([]);
  });

  it('ignores closing references after an unclosed code fence', () => {
    expect(extractClosingIssueRefs('Closes #1\n```\nCloses #2\nFixes #3')).toEqual([1]);
    expect(extractClosingIssueRefs('Closes #1\n~~~\nResolves #2')).toEqual([1]);
  });

  it('ignores closing references after an unclosed HTML comment', () => {
    expect(extractClosingIssueRefs('Closes #1\n<!-- Closes #2\nFixes #3')).toEqual([1]);
  });

  it('requires a closing fence with a matching character and enough length', () => {
    const body = [
      '````',
      'Closes #2',
      '```',
      'Fixes #3',
      '~~~~',
      'Resolves #4',
      '````',
      'Closes #1',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
  });

  it('accepts a closing fence longer than the opening fence', () => {
    expect(extractClosingIssueRefs('```\nCloses #2\n````\nCloses #1')).toEqual([1]);
    expect(extractClosingIssueRefs('~~~\nCloses #2\n~~~~\nCloses #1')).toEqual([1]);
  });

  it('ignores fenced code blocks indented by 0 to 3 spaces', () => {
    const body = [
      'Closes #1',
      ' ```',
      'Closes #2',
      ' ```',
      '  ```',
      'Fixes #3',
      '  ```',
      '   ~~~',
      'Resolves #4',
      '   ~~~',
      'Closes #5',
    ].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('handles CRLF line endings in ignored regions', () => {
    const body = [
      'Closes #1',
      '```',
      'Closes #2',
      '```',
      '> Closes #3',
      '<!-- Closes #4 -->',
      'Closes #5',
    ].join('\r\n');
    expect(extractClosingIssueRefs(body)).toEqual([1, 5]);
  });

  it('does not pair inline code spans across paragraphs', () => {
    const body = ['Use `foo', '', 'Closes #1', '', 'bar`'].join('\n');
    expect(extractClosingIssueRefs(body)).toEqual([1]);
    expect(extractClosingIssueRefs('Use `Closes #2\ncontinued` and Closes #1')).toEqual([1]);
  });
});

describe('findMergedPullRequests (cycle window)', () => {
  it('selects on parsed instants, not on the raw strings', async () => {
    // `since` as a +02:00 offset is 2026-07-31T22:00:00Z, so a PR merged at
    // 23:00Z that day IS inside the window. A lexicographic string comparison
    // ('2026-07-31T23:00:00Z' < '2026-08-01T00:00:00+02:00') drops it silently,
    // understating totalIssuesClosed and overpaying everyone else.
    const result = await window([pr(1, '2026-07-31T23:00:00Z')], '2026-08-01T00:00:00+02:00');
    expect(result.prs.map((p) => p.number)).toEqual([1]);
  });

  it('accepts a date-only `since` as midnight UTC and excludes the day before', async () => {
    const result = await window(
      [pr(1, '2026-07-31T23:59:59Z'), pr(2, '2026-08-01T00:00:00Z'), pr(3, '2026-08-02T12:00:00Z')],
      '2026-08-01',
    );
    expect(result.prs.map((p) => p.number)).toEqual([2, 3]);
  });

  it('includes the boundary instant itself (half-open window: [since, now))', async () => {
    const result = await window(
      [pr(1, '2026-07-31T23:59:59Z'), pr(2, '2026-08-01T00:00:00Z'), pr(3, '2026-08-01T00:00:01Z')],
      '2026-08-01T00:00:00Z',
    );
    expect(result.prs.map((p) => p.number)).toEqual([2, 3]);
  });

  it('includes a PR merged at exactly `since` and excludes one merged 1ms before it', async () => {
    // Millisecond precision at the boundary: the window is half-open, so the
    // exact `since` instant is inside the cycle and `since - 1ms` is outside.
    const since = '2026-08-01T00:00:00.000Z';
    const result = await window(
      [
        pr(1, '2026-07-31T23:59:59.999Z'), // 1ms before since — excluded
        pr(2, since),                       // exactly since — included
        pr(3, '2026-08-01T00:00:00.001Z'), // 1ms after since — included
      ],
      since,
    );
    expect(result.prs.map((p) => p.number)).toEqual([2, 3]);
  });

  it('normalises equivalent instants written in different offsets', async () => {
    // 2026-08-01T02:00:00+02:00 === 2026-08-01T00:00:00Z — the same instant, so
    // the PR sits exactly on the boundary and must be included either way round.
    const inWindow = await window([pr(1, '2026-08-01T00:00:00Z')], '2026-08-01T02:00:00+02:00');
    expect(inWindow.prs.map((p) => p.number)).toEqual([1]);

    const outOfWindow = await window([pr(2, '2026-08-01T00:00:00Z')], '2026-08-01T03:00:00+02:00');
    expect(outOfWindow.prs).toEqual([]);
  });

  it('skips closed-but-unmerged PRs', async () => {
    const result = await window([pr(1, null), pr(2, '2026-08-05T00:00:00Z')], '2026-08-01T00:00:00Z');
    expect(result.prs.map((p) => p.number)).toEqual([2]);
  });

  it('warns and skips a PR whose merged_at cannot be parsed, rather than counting it', async () => {
    const result = await window([pr(1, 'not-a-timestamp')], '2026-08-01T00:00:00Z');
    expect(result.prs).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('unparseable merged_at');
  });

  it('warns and skips a PR with no author', async () => {
    const result = await window([pr(1, '2026-08-05T00:00:00Z', '')], '2026-08-01T00:00:00Z');
    expect(result.prs).toEqual([]);
    expect(result.warnings[0]).toContain('has no author');
  });

  it('fails loudly on an unparseable window boundary', async () => {
    await expect(window([pr(1, '2026-08-05T00:00:00Z')], 'yesterday')).rejects.toThrow(IngestError);
  });

  it('returns merged PRs in merged-time order regardless of API/repo order', async () => {
    const result = await window(
      [
        pr(10, '2026-08-03T00:00:00Z', 'late'),
        pr(11, '2026-08-02T00:00:00Z', 'early'),
      ],
      '2026-08-01T00:00:00Z',
    );
    expect(result.prs.map((p) => p.number)).toEqual([11, 10]);
  });
});

describe('isRevertPullRequest', () => {
  it("detects GitHub's Revert button (title `Revert \"…\"` + git revert body)", () => {
    expect(
      isRevertPullRequest({
        title: 'Revert "Add feature X"',
        body: 'This reverts commit 0123abc, reversing changes made to 456def.',
      }),
    ).toBe(true);
  });

  it('detects a git revert body under a custom title', () => {
    expect(
      isRevertPullRequest({ title: 'Undo the feature again', body: 'This reverts commit deadbeef.' }),
    ).toBe(true);
  });

  it('does not flag ordinary PRs', () => {
    expect(isRevertPullRequest({ title: 'Add feature X', body: 'Closes #1' })).toBe(false);
    // "Revert" as a word but not a revert-shaped title, and no revert body.
    expect(isRevertPullRequest({ title: 'Revert plan for v2 (we keep v1)', body: 'Refs #3' })).toBe(
      false,
    );
  });

  it('handles a null body', () => {
    expect(isRevertPullRequest({ title: 'Revert "Add feature X"', body: null })).toBe(true);
    expect(isRevertPullRequest({ title: 'Add feature X', body: null })).toBe(false);
  });
});

describe('ingestCycle revert reporting', () => {
  it('lists merged reverts without altering contributions', async () => {
    const octokit = stubOctokit({
      'acme/app': [
        pr(1, '2026-08-05T00:00:00Z'), // body: 'Closes #1'
        {
          ...pr(2, '2026-08-06T00:00:00Z'),
          title: 'Revert "PR 1"',
          body: 'This reverts commit abc123.',
        },
      ],
    });
    const cycle = await ingestCycle(octokit, REPOS, '2026-08-01T00:00:00Z');
    expect(cycle.revertedPrs).toEqual([
      { owner: 'acme', repo: 'app', number: 2, author: 'octocat', title: 'Revert "PR 1"' },
    ]);
    // The revert's body carries no closing keyword, so contributions are
    // untouched — reporting is the only effect of a detected revert.
    expect(cycle.contributions.map((c) => c.prNumber)).toEqual([1]);
    expect(cycle.mergedPrCount).toBe(2);
  });

  it('returns an empty revertedPrs list when nothing was reverted', async () => {
    const cycle = await ingestCycle(
      stubOctokit({ 'acme/app': [pr(1, '2026-08-05T00:00:00Z')] }),
      REPOS,
      '2026-08-01T00:00:00Z',
    );
    expect(cycle.revertedPrs).toEqual([]);
    expect(cycle.contributions).toHaveLength(1);
  });
});

describe('ingestCycle', () => {
  it('only emits contributions for merged PRs with closing keywords', async () => {
    const stub = stubOctokit({
      'acme/app': [
        { ...pr(1, '2026-08-02T00:00:00Z'), body: 'Closes #1' },
        { ...pr(2, '2026-08-02T00:00:00Z'), body: 'related to #2' }, // plain mention, not closed
        { ...pr(3, null), body: 'Closes #3' }, // closed without merging
      ],
    });
    const cycle = await ingestCycle(stub, REPOS, '2026-08-01T00:00:00Z');
    expect(cycle.mergedPrCount).toBe(2);
    expect(cycle.contributions).toHaveLength(1);
    expect(cycle.contributions[0]).toMatchObject({
      prNumber: 1,
      prAuthor: 'octocat',
      issueNumber: 1,
    });
  });

  it('stops paging once a full page predates the window (updated-desc order)', async () => {
    const calls: Array<Record<string, unknown>> = [];
    // 150 PRs all merged/updated before the window: only the first page of
    // 100 should be fetched, never the second.
    const old = Array.from({ length: 150 }, (_, i) => pr(i + 1, '2026-07-01T00:00:00Z'));
    const result = await findMergedPullRequests(
      stubOctokit({ 'acme/app': old }, calls),
      REPOS,
      '2026-08-01T00:00:00Z',
    );
    expect(result.prs).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ state: 'closed', sort: 'updated', direction: 'desc', page: 1 });
  });

  it('keeps paging while a page touches the boundary, dropping no in-window PR', async () => {
    const calls: Array<Record<string, unknown>> = [];
    // Page 1: 100 PRs updated exactly at the boundary (merged before it).
    // Page 2: one PR merged inside the window. Boundary equality must not
    // stop the crawl early.
    const boundary = Array.from({ length: 100 }, (_, i) =>
      pr(i + 1, '2026-07-15T00:00:00Z', 'octocat', '2026-08-01T00:00:00Z'),
    );
    const inWindow = pr(101, '2026-08-01T00:00:00Z', 'octocat', '2026-08-01T00:00:00Z');
    const result = await findMergedPullRequests(
      stubOctokit({ 'acme/app': [...boundary, inWindow] }, calls),
      REPOS,
      '2026-08-01T00:00:00Z',
    );
    expect(calls).toHaveLength(2);
    expect(result.prs.map((p) => p.number)).toEqual([101]);
  });
});