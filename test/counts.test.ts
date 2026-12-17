import { describe, expect, it } from 'vitest';
import { countIssuesByContributor } from '../src/counts.js';
import type { Contribution } from '../src/ingest.js';
import { loadRegistry } from '../src/registry.js';
import { join } from 'node:path';

const REGISTRY = loadRegistry(join(import.meta.dirname, 'fixtures', 'splitstream.valid.yml'));

function contribution(partial: Partial<Contribution>): Contribution {
  return {
    owner: 'your-org',
    repo: 'splitstream-core',
    prNumber: 1,
    prAuthor: 'octocat',
    prTitle: 'PR',
    issueNumber: 1,
    ...partial,
  };
}

describe('countIssuesByContributor', () => {
  it('counts each distinct issue closed by a contributor\'s PR once', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ issueNumber: 1 }),
        contribution({ issueNumber: 2 }),
        contribution({ prNumber: 2, issueNumber: 2 }), // same issue via a second PR
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(2); // issues #1 and #2, not 3
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('sums a contributor\'s closed issues across repos into one amount', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', issueNumber: 1 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 2 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 3 }),
        contribution({ repo: 'splitstream-sdk-cli', prAuthor: 'some-dev', issueNumber: 4 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(3);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
    expect(attribution.countsByGithub.size).toBe(2);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('distinguishes same-numbered issues in different repos', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', issueNumber: 7 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 7 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(2);
  });

  it('matches registry handles case-insensitively', () => {
    const attribution = countIssuesByContributor(
      [contribution({ prAuthor: 'OctoCAt' })],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('excludes unregistered PR authors and reports them loudly', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'not-in-registry', issueNumber: 1 }),
        contribution({ prAuthor: 'not-in-registry', issueNumber: 2 }),
        contribution({ prAuthor: 'octocat', issueNumber: 3 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toEqual([
      expect.objectContaining({ github: 'not-in-registry', issues: 2 }),
    ]);
  });

  it('attributes nothing for an empty contribution list', () => {
    const attribution = countIssuesByContributor([], REGISTRY);
    expect(attribution.countsByGithub.size).toBe(0);
    expect(attribution.unregistered).toHaveLength(0);
    expect(attribution.warnings).toEqual([]);
  });

  it('warns when one issue is referenced by PRs from different authors (#92)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prNumber: 10, prAuthor: 'octocat', issueNumber: 42 }),
        contribution({ prNumber: 11, prAuthor: 'some-dev', issueNumber: 42 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
    expect(attribution.warnings).toHaveLength(1);
    expect(attribution.warnings[0]).toContain('your-org/splitstream-core#42');
    expect(attribution.warnings[0]).toContain('octocat (#10)');
    expect(attribution.warnings[0]).toContain('some-dev (#11)');
  });

  it('does not warn when one author references the issue across multiple PRs or handle casings (#92)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prNumber: 1, prAuthor: 'octocat', issueNumber: 5 }),
        contribution({ prNumber: 2, prAuthor: 'OctoCAt', issueNumber: 5 }),
        contribution({ prNumber: 3, prAuthor: 'octocat', issueNumber: 6 }),
        contribution({ repo: 'splitstream-actions', prNumber: 4, prAuthor: 'some-dev', issueNumber: 5 }),
      ],
      REGISTRY,
    );
    expect(attribution.warnings).toEqual([]);
  });

  it('does not treat same-numbered issues in different repos as duplicate claims (#92)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', prNumber: 1, prAuthor: 'octocat', issueNumber: 7 }),
        contribution({ repo: 'splitstream-actions', prNumber: 2, prAuthor: 'some-dev', issueNumber: 7 }),
      ],
      REGISTRY,
    );
    expect(attribution.warnings).toEqual([]);
  });

  it('lists every claiming author and PR number once per conflicting issue (#92)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prNumber: 3, prAuthor: 'octocat', issueNumber: 9 }),
        contribution({ prNumber: 4, prAuthor: 'some-dev', issueNumber: 9 }),
        contribution({ prNumber: 5, prAuthor: 'some-dev', issueNumber: 9 }),
        contribution({ prNumber: 6, prAuthor: 'Tester', issueNumber: 9 }),
      ],
      REGISTRY,
    );
    expect(attribution.warnings).toHaveLength(1);
    expect(attribution.warnings[0]).toContain('some-dev (#4, #5)');
    expect(attribution.warnings[0]).toContain('Tester (#6)');
  });
});