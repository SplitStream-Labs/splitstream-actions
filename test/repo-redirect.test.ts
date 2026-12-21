import { describe, expect, it, vi } from 'vitest';
import { findMergedPullRequests, IngestError, type Octokit } from '../src/ingest.js';

describe('findMergedPullRequests repository redirects', () => {
  it('follows renamed/transferred repositories and records a warning', async () => {
    const getRepo = vi.fn().mockResolvedValue({
      data: { owner: { login: 'new-org' }, name: 'new-repo' },
    });
    const listPulls = vi.fn().mockResolvedValue({ data: [] });

    const octokit = {
      rest: {
        repos: { get: getRepo },
        pulls: { list: listPulls },
      },
    } as unknown as Octokit;

    const { prs, warnings } = await findMergedPullRequests(
      octokit,
      [{ owner: 'old-org', name: 'old-repo' }],
      '2026-01-01T00:00:00Z',
    );

    expect(prs).toEqual([]);
    expect(getRepo).toHaveBeenCalledWith({ owner: 'old-org', repo: 'old-repo' });
    expect(listPulls).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'new-org', repo: 'new-repo' }),
    );
    expect(warnings).toContain(
      'repository old-org/old-repo moved to new-org/new-repo; using canonical location',
    );
  });

  it('throws a clear IngestError when a repository is missing (404)', async () => {
    const err = Object.assign(new Error('Not Found'), { status: 404 });
    const octokit = {
      rest: {
        repos: { get: vi.fn().mockRejectedValue(err) },
        pulls: { list: vi.fn() },
      },
    } as unknown as Octokit;

    await expect(
      findMergedPullRequests(
        octokit,
        [{ owner: 'old-org', name: 'missing-repo' }],
        '2026-01-01T00:00:00Z',
      ),
    ).rejects.toThrow(IngestError);
  });
});
