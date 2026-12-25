import {
  findTagFromReleases,
  finalizeRelease,
  GitHubReleaser,
  release,
  Release,
  Releaser,
} from '../src/github';
import { listReleaseAssets, upload } from '../src/assets';
import { mimeOrDefault } from '../src/upload-transport';
import { lookup, types } from 'mime-types';

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspect } from 'node:util';
import type { Config } from '../src/util';
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from 'vitest';

const acceptedUpload =
  (asset: Release['assets'][number]): Releaser['uploadReleaseAsset'] =>
  async ({ data }) => {
    await new Response(data).arrayBuffer();
    return { status: 201, data: asset };
  };

const unexpected = (method: string) =>
  vi.fn().mockRejectedValue(new Error(`Unexpected ${method} call`));

const createReleaser = (overrides: Partial<Releaser> = {}): Releaser => ({
  getRelease: unexpected('getRelease'),
  getReleaseByTag: unexpected('getReleaseByTag'),
  createRelease: unexpected('createRelease'),
  updateRelease: unexpected('updateRelease'),
  finalizeRelease: unexpected('finalizeRelease'),
  releaseCandidatePages: async function* () {
    throw new Error('Unexpected releaseCandidatePages call');
  },
  getReleaseAsset: unexpected('getReleaseAsset'),
  listReleaseAssets: unexpected('listReleaseAssets'),
  deleteReleaseAsset: unexpected('deleteReleaseAsset'),
  deleteRelease: unexpected('deleteRelease'),
  updateReleaseAsset: unexpected('updateReleaseAsset'),
  uploadReleaseAsset: unexpected('uploadReleaseAsset'),
  ...overrides,
});

describe('github', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const config = {
    github_token: 'test-token',
    github_ref: 'refs/tags/v1.0.0',
    github_repository: 'owner/repo',
    input_tag_name: undefined,
    input_name: undefined,
    input_body: undefined,
    input_body_path: undefined,
    input_files: [],
    input_draft: undefined,
    input_prerelease: undefined,
    input_preserve_order: undefined,
    input_overwrite_files: undefined,
    input_fail_on_unmatched_files: false,
    input_target_commitish: undefined,
    input_discussion_category_name: undefined,
    input_generate_release_notes: false,
    input_previous_tag: undefined,
    input_append_body: false,
    input_make_latest: undefined,
  };

  describe('mimeOrDefault', () => {
    it('preserves library content types for registered extensions and special basenames', () => {
      const names = Object.keys(types).map((ext) => `build/Artifact.${ext.toUpperCase()}`);
      names.push(
        'JSON',
        '.html',
        'build/.html',
        'no-extension',
        'file.',
        'file.constructor',
        'file.__proto__',
      );
      for (const name of names) {
        expect(mimeOrDefault(name), name).toBe(lookup(name) || 'application/octet-stream');
      }
    });

    it('returns a specific mime for common path', async () => {
      assert.equal(mimeOrDefault('foo.tar.gz'), 'application/gzip');
    });
    it('returns default mime for uncommon path', async () => {
      assert.equal(mimeOrDefault('foo.uncommon'), 'application/octet-stream');
    });
  });

  describe('findTagFromReleases', () => {
    const owner = 'owner';
    const repo = 'repo';

    const mockRelease: Release = {
      id: 1,
      upload_url: `https://api.github.com/repos/${owner}/${repo}/releases/1/assets`,
      html_url: `https://github.com/${owner}/${repo}/releases/tag/v1.0.0`,
      tag_name: 'v1.0.0',
      name: 'Test Release',
      body: 'Test body',
      target_commitish: 'main',
      draft: false,
      prerelease: false,
      assets: [],
    } as const;

    const mockReleaser = createReleaser({
      getReleaseByTag: () => Promise.reject({ status: 404 }),
      releaseCandidatePages: async function* () {
        yield { data: [mockRelease] };
      },
    });

    it('finds a release by tag using direct API lookup', async () => {
      const targetTag = 'v1.0.0';
      const targetRelease = {
        ...mockRelease,
        tag_name: targetTag,
      };

      const releaser = {
        ...mockReleaser,
        getReleaseByTag: () => Promise.resolve({ data: targetRelease }),
      };

      const result = await findTagFromReleases(releaser, owner, repo, targetTag);

      assert.deepStrictEqual(result, targetRelease);
    });

    it('falls back to paginated releases when the direct lookup cannot see a draft', async () => {
      const draftRelease = { ...mockRelease, draft: true };
      const pageAfterMatch = vi.fn();
      const releaser = {
        ...mockReleaser,
        releaseCandidatePages: async function* () {
          yield { data: [{ ...mockRelease, tag_name: 'other' }] };
          yield { data: [draftRelease] };
          pageAfterMatch();
          yield { data: [] };
        },
      };

      const result = await findTagFromReleases(releaser, owner, repo, draftRelease.tag_name);

      assert.strictEqual(result, draftRelease);
      expect(pageAfterMatch).not.toHaveBeenCalled();
    });

    it.each([
      ['a top-level 404', { status: 404 }],
      ['a nested response 404', { response: { status: 404 } }],
      [
        'an invalid top-level status with a nested response 404',
        { status: '500', response: { status: 404 } },
      ],
    ])('uses release-list fallback for %s', async (_name, lookupError) => {
      const draftRelease = { ...mockRelease, draft: true };
      const releaseCandidatePages = vi.fn(async function* () {
        yield { data: [draftRelease] };
      });
      const releaser = {
        ...mockReleaser,
        getReleaseByTag: vi.fn().mockRejectedValue(lookupError),
        releaseCandidatePages,
      };

      await expect(findTagFromReleases(releaser, owner, repo, draftRelease.tag_name)).resolves.toBe(
        draftRelease,
      );
      expect(releaseCandidatePages).toHaveBeenCalledOnce();
    });

    it.each([
      ['a nested response 500', { response: { status: 500 } }],
      ['a string top-level status', { status: '404' }],
      ['a string nested response status', { response: { status: '404' } }],
      ['a status-less object', { reason: 'lookup failed' }],
      [
        'a numeric top-level 500 with a nested response 404',
        { status: 500, response: { status: 404 } },
      ],
    ])('does not use release-list fallback for %s', async (_name, lookupError) => {
      const releaseCandidatePages = vi.fn(async function* () {
        yield { data: [mockRelease] };
      });
      const releaser = {
        ...mockReleaser,
        getReleaseByTag: vi.fn().mockRejectedValue(lookupError),
        releaseCandidatePages,
      };

      await expect(findTagFromReleases(releaser, owner, repo, mockRelease.tag_name)).rejects.toBe(
        lookupError,
      );
      expect(releaseCandidatePages).not.toHaveBeenCalled();
    });

    it('does not exhaust pagination while checking a brand-new tag', async () => {
      let pagesRead = 0;
      const releaser = {
        ...mockReleaser,
        releaseCandidatePages: async function* () {
          pagesRead += 1;
          yield { data: [] };
          pagesRead += 1;
          yield { data: [] };
          throw new Error('Only the first 10000 results are available');
        },
      };

      const result = await findTagFromReleases(releaser, owner, repo, 'brand-new-tag');

      expect(result).toBeUndefined();
      expect(pagesRead).toBe(2);
    });

    it('selects the canonical draft without deleting a pre-existing duplicate', async () => {
      const canonicalDraft: Release = {
        ...mockRelease,
        id: 1,
        draft: true,
        assets: [{ id: 99, name: 'existing.zip' }],
      };
      const duplicateDraft: Release = {
        ...canonicalDraft,
        id: 2,
        name: 'manually authored draft',
        body: 'notes that must not be deleted',
        assets: [],
      };
      const deleteRelease = vi.fn().mockResolvedValue(undefined);
      const releaser = {
        ...mockReleaser,
        releaseCandidatePages: async function* () {
          yield { data: [duplicateDraft, canonicalDraft] };
        },
        deleteRelease,
      };

      const result = await findTagFromReleases(releaser, owner, repo, canonicalDraft.tag_name);

      expect(result).toBe(canonicalDraft);
      expect(deleteRelease).not.toHaveBeenCalled();
    });

    it('retries draft discovery when GitHub release listing is briefly stale', async () => {
      vi.useFakeTimers();
      const draftRelease = { ...mockRelease, draft: true };
      let listingAttempt = 0;
      const releaser = {
        ...mockReleaser,
        releaseCandidatePages: async function* () {
          listingAttempt += 1;
          yield { data: listingAttempt === 1 ? [] : [draftRelease] };
        },
      };

      const resultPromise = findTagFromReleases(releaser, owner, repo, draftRelease.tag_name, 2);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(resultPromise).resolves.toBe(draftRelease);
      expect(listingAttempt).toBe(2);
    });

    it('returns undefined when release is not found (404)', async () => {
      const releaser = {
        ...mockReleaser,
        getReleaseByTag: () => Promise.reject({ status: 404 }),
      };

      const result = await findTagFromReleases(releaser, owner, repo, 'nonexistent');

      assert.strictEqual(result, undefined);
    });

    it('re-throws non-404 errors', async () => {
      const releaser = {
        ...mockReleaser,
        getReleaseByTag: () => Promise.reject({ status: 500, message: 'Server error' }),
      };

      await expect(findTagFromReleases(releaser, owner, repo, 'v1.0.0')).rejects.toMatchObject({
        status: 500,
      });
    });

    it('re-throws errors from the draft listing fallback', async () => {
      const listingError = new Error('release listing failed');
      const releaser = {
        ...mockReleaser,
        releaseCandidatePages: async function* () {
          throw listingError;
        },
      };

      await expect(findTagFromReleases(releaser, owner, repo, 'v1.0.0')).rejects.toBe(listingError);
    });

    it('finds a draft without a tag by name, without a direct lookup', async () => {
      const draft = { ...mockRelease, tag_name: '', name: 'nightly' };
      const getReleaseByTag = vi.fn();
      const releaser = {
        ...mockReleaser,
        getReleaseByTag,
        releaseCandidatePages: async function* () {
          yield { data: [{ ...draft, id: 2, name: 'other' }, mockRelease, draft] };
        },
      };

      const result = await findTagFromReleases(releaser, owner, repo, '', 1, 'nightly');

      assert.deepStrictEqual(result, draft);
      expect(getReleaseByTag).not.toHaveBeenCalled();
    });
  });

  describe('listReleaseAssets', () => {
    const releaseToInspect: Release = {
      id: 42,
      upload_url: 'https://uploads.example.test/releases/42/assets',
      html_url: 'https://example.test/releases/42',
      tag_name: 'v1.0.0',
      name: 'v1.0.0',
      target_commitish: 'main',
      draft: false,
      prerelease: false,
      assets: [],
    };

    const uploadedAssetIds = new Map([[7, { name: 'action.zip', size: undefined }]]);
    const digests = new Map([[7, `sha256:${'a'.repeat(64)}`]]);

    it('fails on mismatched published bytes before a later listing can hide them', async () => {
      const published = {
        ...releaseToInspect,
        assets: [{ id: 7, name: 'asset', digest: `sha256:${'b'.repeat(64)}` }],
      };
      const releaser = createReleaser();
      await expect(
        listReleaseAssets(config, releaser, published, uploadedAssetIds, digests),
      ).rejects.toThrow('SHA-256 mismatch');
      expect(releaser.listReleaseAssets).not.toHaveBeenCalled();
    });
    it('does not discard a digest mismatch while refreshing other missing IDs', async () => {
      const list = vi
        .fn()
        .mockResolvedValueOnce([{ id: 7, name: 'asset', digest: `sha256:${'0'.repeat(64)}` }]);
      const releaser = createReleaser({ listReleaseAssets: list });
      await expect(
        listReleaseAssets(
          config,
          releaser,
          releaseToInspect,
          new Map([
            [7, { name: 'asset', size: 0 }],
            [8, { name: 'other', size: 1 }],
          ]),
          digests,
        ),
      ).rejects.toThrow('SHA-256 mismatch');
      expect(list).toHaveBeenCalledOnce();
    });

    it('returns assets with the repository and release parameters', async () => {
      const assets = [{ id: 7, name: 'action.zip' }];
      const listReleaseAssetsSpy = vi.fn().mockResolvedValue(assets);
      const releaser = createReleaser({ listReleaseAssets: listReleaseAssetsSpy });

      await expect(
        listReleaseAssets(config, releaser, releaseToInspect, uploadedAssetIds, digests),
      ).resolves.toBe(assets);
      expect(listReleaseAssetsSpy).toHaveBeenCalledOnce();
      expect(listReleaseAssetsSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 42,
      });
    });

    it('retries a transient failure and then succeeds', async () => {
      const assets = [{ id: 7, name: 'action.zip' }];
      const listReleaseAssetsSpy = vi
        .fn()
        .mockRejectedValueOnce({ status: 503 })
        .mockResolvedValueOnce(assets);
      const releaser = createReleaser({ listReleaseAssets: listReleaseAssetsSpy });

      await expect(
        listReleaseAssets(config, releaser, releaseToInspect, uploadedAssetIds, digests, 2),
      ).resolves.toBe(assets);
      expect(listReleaseAssetsSpy).toHaveBeenCalledTimes(2);
    });

    it('reports the last failure without exposing request or response details', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cause = Object.assign(new Error('private-message'), {
        request: { headers: { authorization: 'Bearer private-token' } },
        response: { status: 503, data: { message: 'private-body' } },
      });
      const list = vi.fn().mockRejectedValueOnce({ status: 500 }).mockRejectedValue(cause);
      const releaser = createReleaser({ listReleaseAssets: list });
      const error = await listReleaseAssets(
        config,
        releaser,
        releaseToInspect,
        uploadedAssetIds,
        digests,
        2,
      ).catch((e) => e);

      expect(list).toHaveBeenCalledTimes(2);
      expect(error.cause).toBe(cause);
      expect(error).toMatchObject({
        message: 'Listing release assets failed after 2 attempts (HTTP 503).',
        status: 503,
        attempts: 2,
      });
      expect(inspect([error, log.mock.calls, warn.mock.calls], { depth: null })).not.toMatch(
        /private-|authorization/i,
      );
      expect(JSON.stringify(error)).not.toContain('private-');
    });

    it.each([
      [503, 3],
      [403, 2],
    ])('bounds the refresh for a missing asset after HTTP %i', async (status, calls) => {
      vi.useFakeTimers();
      const assets = [{ id: 7, name: 'action.zip' }];
      const list = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce({ status });
      const releaser = createReleaser({ listReleaseAssets: list.mockResolvedValue(assets) });
      const result = Promise.allSettled([
        listReleaseAssets(config, releaser, releaseToInspect, uploadedAssetIds, digests),
      ]);
      await vi.runAllTimersAsync();
      expect(await result).toEqual([
        status === 503
          ? { status: 'fulfilled', value: assets }
          : { status: 'rejected', reason: { status } },
      ]);
      expect(list).toHaveBeenCalledTimes(calls);
    });

    it('does not call the API with a zero attempt budget', async () => {
      const releaser = createReleaser({});
      await expect(
        listReleaseAssets(config, releaser, releaseToInspect, uploadedAssetIds, digests, 0),
      ).rejects.toThrow('Listing release assets failed after 0 attempts.');
      expect(releaser.listReleaseAssets).not.toHaveBeenCalled();
    });
  });

  describe('GitHubReleaser', () => {
    // These endpoint doubles expose only the subset of Octokit used by lookup.
    const lookupClient = (client: unknown) =>
      new GitHubReleaser(client as ConstructorParameters<typeof GitHubReleaser>[0]);
    const target: Release = {
      id: 17,
      tag_name: 'target',
      name: 'target',
      html_url: 'release-url',
      upload_url: 'upload-url',
      target_commitish: 'main',
      prerelease: false,
      draft: true,
      assets: [],
    };
    const metadataPage = (
      nodes: Array<{ databaseId: number | null; tagName: string } | null>,
      endCursor: string | null = null,
    ) => ({
      repository: { releases: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } },
    });

    it('bounds missing-tag discovery to two metadata pages without fetching any release assets', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValue(metadataPage([null, { databaseId: 2, tagName: 'other' }], 'next'));
      const releaser = lookupClient({
        graphql,
        rest: { repos: { getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }) } },
      });
      await expect(
        findTagFromReleases(releaser, 'owner', 'repo', 'target'),
      ).resolves.toBeUndefined();
      expect(graphql).toHaveBeenCalledTimes(2);
    });

    it.each([
      [{ repository: null }, 'Unable to list releases'],
      [metadataPage([{ databaseId: null, tagName: 'target' }]), 'Missing release ID'],
      [
        {
          repository: { releases: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } },
        },
        'Missing release pagination cursor',
      ],
    ])(
      'rejects an incomplete metadata response instead of treating it as a missing tag',
      async (page, message) => {
        const releaser = lookupClient({
          graphql: vi.fn().mockResolvedValue(page),
          rest: { repos: { getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }) } },
        });
        await expect(findTagFromReleases(releaser, 'owner', 'repo', 'target')).rejects.toThrow(
          String(message),
        );
      },
    );

    it('scans tag metadata without loading unrelated assets and hydrates only matching IDs', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(metadataPage([{ databaseId: 2, tagName: 'other' }], 'next'))
        .mockResolvedValueOnce(metadataPage([{ databaseId: target.id, tagName: target.tag_name }]));
      const getRelease = vi.fn().mockResolvedValue({ data: target });
      const releaser = lookupClient({
        graphql,
        rest: {
          repos: { getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }), getRelease },
        },
      });

      await expect(findTagFromReleases(releaser, 'owner', 'repo', 'target')).resolves.toBe(target);
      expect(graphql).toHaveBeenNthCalledWith(1, expect.not.stringContaining('releaseAssets'), {
        owner: 'owner',
        repo: 'repo',
        cursor: null,
      });
      expect(graphql).toHaveBeenNthCalledWith(2, expect.any(String), {
        owner: 'owner',
        repo: 'repo',
        cursor: 'next',
      });
      expect(getRelease).toHaveBeenCalledExactlyOnceWith({
        owner: 'owner',
        repo: 'repo',
        release_id: target.id,
      });
    });

    it('does not replace a release when matching metadata is still visible but unreadable', async () => {
      const createRelease = vi.fn();
      const unreadable = { status: 404, message: 'Matching release not readable' };
      const releaser = lookupClient({
        graphql: vi.fn().mockResolvedValue(metadataPage([{ databaseId: 42, tagName: 'target' }])),
        rest: {
          repos: {
            getReleaseByTag: vi
              .fn()
              .mockResolvedValueOnce({ data: target })
              .mockRejectedValue({ status: 404 }),
            updateRelease: vi.fn().mockRejectedValue({ status: 404 }),
            getRelease: vi
              .fn()
              .mockRejectedValueOnce({ status: 404 })
              .mockRejectedValue(unreadable),
            createRelease,
          },
        },
      });
      await expect(
        release({ ...config, input_tag_name: 'target', input_name: 'new' }, releaser, 1),
      ).rejects.toBe(unreadable);
      expect(createRelease).not.toHaveBeenCalled();
    });

    it.each([404, 403, 500])(
      'handles a candidate GET returning %i during draft discovery',
      async (status) => {
        const error = { status };
        const releaser = lookupClient({
          graphql: vi.fn().mockResolvedValue(
            metadataPage([
              { databaseId: target.id - 1, tagName: target.tag_name },
              { databaseId: target.id, tagName: target.tag_name },
            ]),
          ),
          rest: {
            repos: {
              getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
              getRelease: vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ data: target }),
            },
          },
        });
        const found = findTagFromReleases(releaser, 'owner', 'repo', target.tag_name);
        if (status === 404 || status === 500) await expect(found).resolves.toBe(target);
        else await expect(found).rejects.toBe(error);
      },
    );

    it.each([404, 405, 501])(
      'retains REST draft discovery for an unsupported endpoint (%i)',
      async (status) => {
        const merge = vi.fn();
        const releaser = lookupClient({
          graphql: vi.fn().mockRejectedValue({ status }),
          rest: {
            repos: {
              getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
              listReleases: { endpoint: { merge } },
            },
          },
          paginate: {
            iterator: async function* () {
              yield { data: [target] };
            },
          },
        });
        await expect(findTagFromReleases(releaser, 'owner', 'repo', 'target')).resolves.toBe(
          target,
        );
        expect(merge).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', per_page: 100 });
      },
    );

    it('does not create after a failed metadata lookup', async () => {
      const failure = new Error('metadata lookup failed');
      const createRelease = unexpected('createRelease');
      const releaser = lookupClient({
        graphql: vi.fn().mockRejectedValue(failure),
        rest: {
          repos: { getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }), createRelease },
        },
      });
      await expect(release(config, releaser)).rejects.toBe(failure);
      expect(createRelease).not.toHaveBeenCalled();
    });

    it('retains repository-access guidance for a GraphQL repository NOT_FOUND', async () => {
      const releaser = lookupClient({
        graphql: vi.fn().mockRejectedValue({
          errors: [{ type: 'NOT_FOUND', path: ['repository'] }],
          message: 'Could not resolve to a Repository',
        }),
        rest: { repos: { getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }) } },
      });
      await expect(release(config, releaser)).rejects.toThrow(/NOT_FOUND.*Contents: write/);
    });

    it('uses GitHub standard asset deletion without adding the release ID', async () => {
      const deleteReleaseAsset = vi.fn().mockResolvedValue(undefined);
      const request = vi.fn();
      const releaser = new GitHubReleaser({
        rest: { repos: { deleteReleaseAsset } },
        request,
      } as any);

      await releaser.deleteReleaseAsset({
        owner: 'owner',
        repo: 'repo',
        release_id: 42,
        asset_id: 99,
      });

      expect(deleteReleaseAsset).toHaveBeenCalledOnce();
      expect(deleteReleaseAsset).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        asset_id: 99,
      });
      expect(request).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'top-level status',
        deletionError: { status: 404, message: 'standard route not found' },
      },
      {
        name: 'nested response status',
        deletionError: {
          response: { status: 404 },
          message: 'standard route not found',
        },
      },
    ])('falls back to release-scoped asset deletion after a 404 with $name', async (testCase) => {
      const deleteReleaseAsset = vi.fn().mockRejectedValue(testCase.deletionError);
      const request = vi.fn().mockResolvedValue({ status: 204 });
      const releaser = new GitHubReleaser({
        rest: { repos: { deleteReleaseAsset } },
        request,
      } as any);

      await releaser.deleteReleaseAsset({
        owner: 'owner',
        repo: 'repo',
        release_id: 42,
        asset_id: 99,
      });

      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        'DELETE /repos/{owner}/{repo}/releases/{release_id}/assets/{asset_id}',
        {
          owner: 'owner',
          repo: 'repo',
          release_id: 42,
          asset_id: 99,
        },
      );
    });

    it.each([
      ['a string', 'not found'],
      ['null', null],
      ['an arbitrary object', { response: { data: 'not found' } }],
    ])('does not misclassify %s as a fallback 404', async (_name, deletionError) => {
      const request = vi.fn();
      const releaser = new GitHubReleaser({
        rest: {
          repos: { deleteReleaseAsset: vi.fn().mockRejectedValue(deletionError) },
        },
        request,
      } as any);

      await expect(
        releaser.deleteReleaseAsset({
          owner: 'owner',
          repo: 'repo',
          release_id: 42,
          asset_id: 99,
        }),
      ).rejects.toBe(deletionError);
      expect(request).not.toHaveBeenCalled();
    });

    it('does not mask non-404 asset deletion failures', async () => {
      const deletionError = { status: 403, message: 'forbidden' };
      const request = vi.fn();
      const releaser = new GitHubReleaser({
        rest: {
          repos: { deleteReleaseAsset: vi.fn().mockRejectedValue(deletionError) },
        },
        request,
      } as any);

      await expect(
        releaser.deleteReleaseAsset({
          owner: 'owner',
          repo: 'repo',
          release_id: 42,
          asset_id: 99,
        }),
      ).rejects.toBe(deletionError);
      expect(request).not.toHaveBeenCalled();
    });

    it('reports both failures when release-scoped deletion also fails', async () => {
      const releaser = new GitHubReleaser({
        rest: {
          repos: {
            deleteReleaseAsset: vi
              .fn()
              .mockRejectedValue({ status: 404, message: 'standard route not found' }),
          },
        },
        request: vi
          .fn()
          .mockRejectedValue({ status: 404, message: 'release-scoped route not found' }),
      } as any);

      await expect(
        releaser.deleteReleaseAsset({
          owner: 'owner',
          repo: 'repo',
          release_id: 42,
          asset_id: 99,
        }),
      ).rejects.toThrow(
        'Failed to delete release asset 99. GitHub endpoint: standard route not found; release-scoped endpoint: release-scoped route not found',
      );
    });

    it('passes previous_tag_name to generateReleaseNotes and strips it from createRelease', async () => {
      const generateReleaseNotes = vi.fn(async () => ({
        data: {
          name: 'Generated release',
          body: "## What's Changed\n* Added support for previous_tag",
        },
      }));
      const createRelease = vi.fn(async (params) => ({
        data: {
          id: 1,
          upload_url: 'test',
          html_url: 'test',
          tag_name: params.tag_name,
          name: params.name,
          body: params.body,
          target_commitish: params.target_commitish || 'main',
          draft: params.draft ?? false,
          prerelease: params.prerelease ?? false,
          assets: [],
        },
      }));

      const releaser = new GitHubReleaser({
        rest: {
          repos: {
            generateReleaseNotes,
            createRelease,
            updateRelease: vi.fn(),
            getReleaseByTag: vi.fn(),
            listReleaseAssets: vi.fn(),
            deleteReleaseAsset: vi.fn(),
            deleteRelease: vi.fn(),
            updateReleaseAsset: vi.fn(),
            listReleases: {
              endpoint: {
                merge: vi.fn(),
              },
            },
          },
        },
        paginate: {
          iterator: vi.fn(),
        },
        request: vi.fn(),
      } as any);

      await releaser.createRelease({
        owner: 'owner',
        repo: 'repo',
        tag_name: 'v1.0.0',
        name: 'v1.0.0',
        body: 'Intro',
        draft: false,
        prerelease: false,
        target_commitish: 'abc123',
        discussion_category_name: undefined,
        generate_release_notes: true,
        make_latest: undefined,
        previous_tag_name: 'v0.9.0',
      });

      expect(generateReleaseNotes).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        tag_name: 'v1.0.0',
        target_commitish: 'abc123',
        previous_tag_name: 'v0.9.0',
      });
      expect(createRelease).toHaveBeenCalledWith(
        expect.objectContaining({
          tag_name: 'v1.0.0',
          body: "Intro\n\n## What's Changed\n* Added support for previous_tag",
          generate_release_notes: false,
        }),
      );
      expect(createRelease.mock.calls[0][0]).not.toHaveProperty('previous_tag_name');
    });

    it.each([
      ['historical-sha', undefined],
      ['new-target', 'new-target'],
    ])(
      'uses target %s for notes but only patches a changed target',
      async (target, patchTarget) => {
        const generateReleaseNotes = vi.fn().mockResolvedValue({ data: { body: 'fresh notes' } });
        const updateRelease = vi.fn().mockResolvedValue({ data: {} });
        // This adapter test exercises only the two release endpoints below.
        const client = {
          rest: { repos: { generateReleaseNotes, updateRelease } },
        } as unknown as ConstructorParameters<typeof GitHubReleaser>[0];
        const releaser = new GitHubReleaser(client);
        await releaser.updateRelease(
          {
            owner: 'owner',
            repo: 'repo',
            release_id: 42,
            tag_name: 'latest',
            target_commitish: target,
            name: 'New title',
            body: undefined,
            draft: true,
            prerelease: false,
            generate_release_notes: true,
            discussion_category_name: undefined,
            make_latest: undefined,
          },
          'historical-sha',
        );
        expect(generateReleaseNotes).toHaveBeenCalledWith(
          expect.objectContaining({ target_commitish: target }),
        );
        expect(updateRelease).toHaveBeenCalledWith(
          expect.objectContaining({
            target_commitish: patchTarget,
            name: 'New title',
            body: 'fresh notes',
          }),
        );
      },
    );

    it('passes discussion_category_name when finalizing a release', async () => {
      const updateRelease = vi.fn(async () => ({
        data: {
          id: 1,
          upload_url: 'test',
          html_url: 'test',
          tag_name: 'v1.0.0',
          name: 'v1.0.0',
          body: 'test',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [],
        },
      }));

      const releaser = new GitHubReleaser({
        rest: {
          repos: {
            generateReleaseNotes: vi.fn(),
            createRelease: vi.fn(),
            updateRelease,
            getReleaseByTag: vi.fn(),
            listReleaseAssets: vi.fn(),
            deleteReleaseAsset: vi.fn(),
            deleteRelease: vi.fn(),
            updateReleaseAsset: vi.fn(),
            listReleases: {
              endpoint: {
                merge: vi.fn(),
              },
            },
          },
        },
        paginate: {
          iterator: vi.fn(),
        },
        request: vi.fn(),
      } as any);

      await releaser.finalizeRelease({
        owner: 'owner',
        repo: 'repo',
        release_id: 1,
        make_latest: 'legacy',
        discussion_category_name: 'Announcements',
      });

      expect(updateRelease).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 1,
        draft: false,
        make_latest: 'legacy',
        discussion_category_name: 'Announcements',
      });
    });
  });

  describe('finalizeRelease input_draft behavior', () => {
    const draftRelease: Release = {
      id: 1,
      upload_url: 'test',
      html_url: 'test',
      tag_name: 'v1.0.0',
      name: 'test',
      body: 'test',
      target_commitish: 'main',
      draft: true,
      prerelease: false,
      assets: [],
    };

    const finalizedRelease: Release = {
      ...draftRelease,
      draft: false,
    };
    const publishedPrerelease: Release = {
      ...draftRelease,
      draft: false,
      prerelease: true,
    };

    it.each([
      {
        name: 'returns early when input_draft is true',
        input_draft: true,
        release: draftRelease,
        expectedCalls: 0,
        expectedResult: draftRelease,
      },
      {
        name: 'finalizes release when input_draft is false',
        input_draft: false,
        release: draftRelease,
        expectedCalls: 1,
        expectedResult: finalizedRelease,
      },
      {
        name: 'returns early when release is already published',
        input_draft: false,
        release: publishedPrerelease,
        expectedCalls: 0,
        expectedResult: publishedPrerelease,
      },
    ])('$name', async ({ input_draft, release, expectedCalls, expectedResult }) => {
      const finalizeReleaseSpy = vi.fn(async () => ({ data: finalizedRelease }));

      const releaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject('Not implemented'),
        createRelease: () => Promise.reject('Not implemented'),
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: finalizeReleaseSpy,
        releaseCandidatePages: async function* () {
          throw new Error('Not implemented');
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: () => Promise.reject('Not implemented'),
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      const result = await finalizeRelease(
        {
          ...config,
          input_draft,
        },
        releaser,
        release,
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledTimes(expectedCalls);
      assert.strictEqual(result, expectedResult);

      if (expectedCalls === 1) {
        expect(finalizeReleaseSpy).toHaveBeenCalledWith({
          owner: 'owner',
          repo: 'repo',
          release_id: release.id,
          make_latest: undefined,
          discussion_category_name: undefined,
        });
      }
    });

    it('passes discussion_category_name through when finalizing a draft release', async () => {
      const finalizeReleaseSpy = vi.fn(async () => ({ data: finalizedRelease }));

      const releaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject('Not implemented'),
        createRelease: () => Promise.reject('Not implemented'),
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: finalizeReleaseSpy,
        releaseCandidatePages: async function* () {
          throw new Error('Not implemented');
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: () => Promise.reject('Not implemented'),
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      await finalizeRelease(
        {
          ...config,
          input_draft: false,
          input_discussion_category_name: 'Announcements',
        },
        releaser,
        draftRelease,
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: draftRelease.id,
        make_latest: undefined,
        discussion_category_name: 'Announcements',
      });
    });

    it('deletes a newly created draft when tag creation is blocked by repository rules', async () => {
      const finalizeReleaseSpy = vi.fn(async () => {
        throw {
          status: 422,
          response: {
            data: {
              errors: [
                {
                  field: 'pre_receive',
                  message:
                    'pre_receive Repository rule violations found\n\nCannot create ref due to creations being restricted.\n\n',
                },
              ],
            },
          },
        };
      });
      const deleteReleaseSpy = vi.fn(async () => undefined);

      const releaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject('Not implemented'),
        createRelease: () => Promise.reject('Not implemented'),
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: finalizeReleaseSpy,
        releaseCandidatePages: async function* () {
          throw new Error('Not implemented');
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: deleteReleaseSpy,
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      await expect(
        finalizeRelease(
          {
            ...config,
            input_draft: false,
          },
          releaser,
          draftRelease,
          true,
        ),
      ).rejects.toThrow(
        'Tag creation for v1.0.0 is blocked by repository rules. Deleted draft release 1 to avoid leaving an orphaned draft release.',
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledTimes(1);
      expect(deleteReleaseSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: draftRelease.id,
      });
    });

    it('does not delete an existing draft release when tag creation is blocked by repository rules', async () => {
      const finalizeReleaseSpy = vi.fn(async () => {
        throw {
          status: 422,
          response: {
            data: {
              errors: [
                {
                  field: 'pre_receive',
                  message:
                    'pre_receive Repository rule violations found\n\nCannot create ref due to creations being restricted.\n\n',
                },
              ],
            },
          },
        };
      });
      const deleteReleaseSpy = vi.fn(async () => undefined);

      const releaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject('Not implemented'),
        createRelease: () => Promise.reject('Not implemented'),
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: finalizeReleaseSpy,
        releaseCandidatePages: async function* () {
          throw new Error('Not implemented');
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: deleteReleaseSpy,
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      await expect(
        finalizeRelease(
          {
            ...config,
            input_draft: false,
          },
          releaser,
          draftRelease,
          false,
        ),
      ).rejects.toThrow(
        /Could not publish release 1 for tag v1\.0\.0 \(HTTP 422\)\. GitHub response:/,
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledTimes(1);
      expect(deleteReleaseSpy).not.toHaveBeenCalled();
    });

    it('reports malformed tag-rule errors without deleting the draft', async () => {
      const finalizeReleaseSpy = vi.fn().mockRejectedValue({
        status: 422,
        response: {
          data: {
            errors: [null, 'invalid', { field: 'pre_receive', message: 42 }],
          },
        },
      });
      const deleteReleaseSpy = vi.fn();
      const releaser = createReleaser({
        finalizeRelease: finalizeReleaseSpy,
        deleteRelease: deleteReleaseSpy,
      });

      await expect(
        finalizeRelease(
          {
            ...config,
            input_draft: false,
          },
          releaser,
          draftRelease,
          true,
        ),
      ).rejects.toThrow(
        /Could not publish release 1 for tag v1\.0\.0 \(HTTP 422\)\. GitHub response:/,
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledOnce();
      expect(deleteReleaseSpy).not.toHaveBeenCalled();
    });

    describe('after an unconfirmed publication', () => {
      const lost = { status: 502, message: 'private-message', response: { status: 502 } };
      const publishedRelease = { ...draftRelease, draft: false };
      const attempt = async (
        writes: Array<Release | object>,
        reads: Array<Partial<Release> | Error>,
        overrides: Partial<Config> = {},
      ) => {
        vi.useFakeTimers();
        const warn = vi
          .spyOn(console, 'warn')
          .mockReset()
          .mockImplementation(() => {});
        const finalize = vi.fn(async () => {
          const next = writes.shift()!;
          if ('data' in next) return next as { data: Release };
          if ('id' in next) return { data: next as Release };
          throw next;
        });
        const getRelease = vi.fn(async () => {
          const next = reads.shift()!;
          if (next instanceof Error) throw next;
          return { data: { ...draftRelease, ...next } };
        });
        const releaser = createReleaser({ finalizeRelease: finalize, getRelease });
        const pending = finalizeRelease(
          { ...config, input_draft: false, ...overrides },
          releaser,
          draftRelease,
          true,
        ).catch((error) => error);
        await vi.runAllTimersAsync();
        const result = await pending;
        const logged = warn.mock.calls.flat().join('\n');
        expect(logged).not.toContain('private-message');
        expect(reads).toEqual([]);
        expect(getRelease).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', release_id: 1 });
        return { result, publishes: finalize.mock.calls.length, logged };
      };

      it('accepts a publication that had been applied', async () => {
        const { result, publishes } = await attempt([lost], [{ draft: false }]);
        expect(result).toEqual(publishedRelease);
        expect(publishes).toBe(1);
      });

      it('waits for a delayed read before repeating the request', async () => {
        const { result, publishes } = await attempt([lost], [{}, { draft: false }]);
        expect(result).toEqual(publishedRelease);
        expect(publishes).toBe(1);
      });

      it('publishes an unchanged draft exactly once more', async () => {
        const { result, publishes } = await attempt([lost, publishedRelease], [{}, {}]);
        expect(result).toEqual(publishedRelease);
        expect(publishes).toBe(2);
      });

      it('stops after the second unconfirmed request', async () => {
        const { result, publishes } = await attempt([lost, lost], [{}, {}, {}, {}]);
        expect(result.message).toMatch(/release 1 .*still a draft.*HTTP 502/);
        expect(result.message).not.toContain('private-message');
        expect(publishes).toBe(2);
      });

      it.each([
        ['a truncated body', '{"id":1,'],
        ['no body', undefined],
        ['a release that is still a draft', draftRelease],
      ])('checks the release after a response with %s', async (_, data) => {
        const { result, publishes } = await attempt([{ id: 0, data }], [{ draft: false }]);
        expect(result).toEqual(publishedRelease);
        expect(publishes).toBe(1);
      });

      it('accepts a late first commit when the second request is rejected', async () => {
        const rejected = { status: 422, message: 'Validation Failed' };
        const { result, publishes } = await attempt([lost, rejected], [{}, {}, { draft: false }]);
        expect(result).toEqual(publishedRelease);
        expect(publishes).toBe(2);
      });

      describe('a request that overlaps another run', () => {
        const overlap = { status: 422, message: 'Published releases must have a valid tag' };

        it.each([[[{ draft: false }]], [[{}, { draft: false }]]])(
          'accepts the published release without repeating the request (%j)',
          async (reads) => {
            const { result, publishes } = await attempt([overlap], reads);
            expect(result).toEqual(publishedRelease);
            expect(publishes).toBe(1);
          },
        );

        it.each([
          [{}, {}, undefined],
          [{ input_make_latest: 'false' as const }, {}, 'The make_latest setting'],
          [
            { input_make_latest: 'true' as const },
            { prerelease: true },
            'The make_latest and prerelease setting',
          ],
        ])('names settings that may not be applied (%j)', async (overrides, read, expected) => {
          const { result, logged } = await attempt(
            [overlap],
            [{ draft: false, ...read }],
            overrides,
          );
          expect(result.draft).toBe(false);
          expect(logged).toContain('Another run published release 1 first');
          if (expected) expect(logged).toContain(expected);
          else expect(logged).not.toContain('may not be applied');
        });

        it.each([
          ['is still a draft', [{}, {}]],
          ['changed', [{ tag_name: 'v2', draft: false }]],
        ])('reports the rejection when the release %s', async (_, reads) => {
          const { result, publishes } = await attempt([overlap], reads);
          expect(result.message).toMatch(/HTTP 422.*must have a valid tag/);
          expect(publishes).toBe(1);
        });
      });

      it('explains a rejected second request', async () => {
        const rejected = { status: 403, message: 'Resource not accessible' };
        const { result, publishes } = await attempt([lost, rejected], [{}, {}, {}, {}]);
        expect(result.message).toMatch(/HTTP 403.*Resource not accessible/);
        expect(publishes).toBe(2);
      });

      it.each([
        ['tag_name', { tag_name: 'v2' }],
        ['target_commitish', { target_commitish: 'other' }],
        ['prerelease', { prerelease: true }],
        ['id', { id: 2, draft: false }],
      ])('does not publish when %s changed', async (field, change) => {
        const { result, publishes } = await attempt([lost], [change]);
        expect(result.message).toContain(`unconfirmed: its ${field} changed`);
        expect(publishes).toBe(1);
      });

      it.each([
        [404, 'it no longer exists'],
        [403, 'its state could not be read'],
      ])('does not publish when a read returns %i', async (status, reason) => {
        const denied = Object.assign(new Error('private-message'), { status });
        const { result, publishes } = await attempt([lost], [denied]);
        expect(result.message).toContain(reason);
        expect(result.message).not.toContain('private-message');
        expect(publishes).toBe(1);
      });

      it('mentions a requested discussion that is missing', async () => {
        const category = { input_discussion_category_name: 'Announcements' };
        const missing = await attempt([lost], [{ draft: false }], category);
        expect(missing.logged).toContain('without a linked discussion');
        const linked = { draft: false, discussion_url: 'https://github.com/o/r/discussions/1' };
        expect((await attempt([lost], [linked], category)).logged).not.toContain('discussion');
      });
    });

    it('finds a valid tag-rule violation after malformed validation entries', async () => {
      const finalizeReleaseSpy = vi.fn().mockRejectedValue({
        response: {
          status: 422,
          data: {
            errors: [
              null,
              'invalid',
              {
                field: 'pre_receive',
                message: 'Cannot create ref due to creations being restricted.',
              },
            ],
          },
        },
      });
      const deleteReleaseSpy = vi.fn().mockResolvedValue(undefined);
      const releaser = createReleaser({
        finalizeRelease: finalizeReleaseSpy,
        deleteRelease: deleteReleaseSpy,
      });

      await expect(
        finalizeRelease(
          {
            ...config,
            input_draft: false,
          },
          releaser,
          draftRelease,
          true,
        ),
      ).rejects.toThrow(
        'Tag creation for v1.0.0 is blocked by repository rules. Deleted draft release 1 to avoid leaving an orphaned draft release.',
      );

      expect(finalizeReleaseSpy).toHaveBeenCalledOnce();
      expect(deleteReleaseSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: draftRelease.id,
      });
    });
  });

  describe('error handling', () => {
    it.each([
      {
        name: 'a remote repository without a discussion category',
        repository: 'remote-owner/release-repo',
        category: undefined,
      },
      {
        name: 'the current repository without a discussion category',
        repository: 'owner/repo',
        category: undefined,
      },
      {
        name: 'a repository with a discussion category',
        repository: 'owner/repo',
        category: 'Announcements',
      },
    ])('classifies a create-release 404 for $name without retrying', async (testCase) => {
      const releaseError = {
        status: 404,
        message: 'Not Found - create-a-release',
      };
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const createRelease = vi.fn().mockRejectedValue(releaseError);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      const thrown = await release(
        {
          ...config,
          github_repository: testCase.repository,
          input_discussion_category_name: testCase.category,
        },
        releaser,
        1,
      ).catch((error) => error);

      expect(thrown).toMatchObject({
        name: 'ReleaseWriteError',
        status: 404,
        cause: releaseError,
      });
      expect(thrown.message).toContain(
        `GitHub returned 404 while creating the release. Verify that ${testCase.repository} exists under the expected owner`,
      );
      expect(thrown.message).toContain('the token can access it');
      expect(thrown.message).toContain('fine-grained PAT');
      expect(thrown.message).toContain('Contents: write');
      expect(thrown.message).toContain('GitHub response: Not Found - create-a-release');
      if (testCase.category) {
        expect(thrown.message).toContain('Discussions and the requested category "Announcements"');
      } else {
        expect(thrown.message).not.toContain('discussion category mismatch');
        expect(thrown.message).not.toContain('requested category');
      }
      expect(createRelease).toHaveBeenCalledOnce();
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining('Unexpected error fetching GitHub release'),
      );
    });

    it('classifies a draft-listing 404 as a repository access failure', async () => {
      const listingError = {
        status: 404,
        message: 'Not Found - list-releases',
      };
      const createRelease = vi.fn();
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        releaseCandidatePages: async function* () {
          throw listingError;
        },
        createRelease,
      });

      const thrown = await release(
        {
          ...config,
          github_repository: 'remote-owner/release-repo',
          input_discussion_category_name: undefined,
        },
        releaser,
        1,
      ).catch((error) => error);

      expect(thrown).toMatchObject({
        name: 'ReleaseAccessError',
        status: 404,
        cause: listingError,
      });
      expect(thrown.message).toContain('GitHub returned 404 while checking existing releases');
      expect(thrown.message).toContain('remote-owner/release-repo');
      expect(thrown.message).toContain('the token can access it');
      expect(thrown.message).toContain('fine-grained PAT');
      expect(thrown.message).toContain('Contents: write');
      expect(thrown.message).toContain('GitHub response: Not Found - list-releases');
      expect(thrown.message).not.toContain('discussion category mismatch');
      expect(createRelease).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'a nested response 404 as repository access failure',
        listingError: {
          response: { status: 404 },
          message: 'Not Found - list-releases',
        },
        expectAccessError: true,
      },
      {
        name: 'a nested response 500 as the original error',
        listingError: {
          response: { status: 500 },
          message: 'Server Error - list-releases',
        },
        expectAccessError: false,
      },
      {
        name: 'a status-less object as the original error',
        listingError: { reason: 'release listing failed' },
        expectAccessError: false,
      },
    ])('classifies a release-list fallback error with $name', async (testCase) => {
      const createRelease = vi.fn();
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        releaseCandidatePages: async function* () {
          throw testCase.listingError;
        },
        createRelease,
      });

      const thrown = await release(config, releaser, 1).catch((error) => error);

      if (testCase.expectAccessError) {
        expect(thrown).toMatchObject({
          name: 'ReleaseAccessError',
          status: 404,
          cause: testCase.listingError,
        });
      } else {
        expect(thrown).toBe(testCase.listingError);
      }
      expect(createRelease).not.toHaveBeenCalled();
    });

    it('reports a useful create error without assuming response data exists', async () => {
      const releaseError = {
        status: 403,
        message: 'Resource not accessible by integration',
      };
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease: vi.fn().mockRejectedValue(releaseError),
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      await expect(release(config, releaser, 1)).rejects.toMatchObject({
        status: 403,
        cause: releaseError,
      });
      expect(log).toHaveBeenCalledWith('⚠️ GitHub release failed with status: 403');
      expect(log).toHaveBeenCalledWith('Resource not accessible by integration');
      expect(log).not.toHaveBeenCalledWith('undefined');
    });

    it.each([
      {
        name: 'a nested response 403',
        releaseError: {
          response: { status: 403 },
          message: 'Resource not accessible by integration',
        },
      },
      {
        name: 'a nested response 422 without already_exists',
        releaseError: {
          response: { status: 422, data: { errors: [{ code: 'invalid' }] } },
          message: 'Validation Failed',
        },
      },
    ])('does not retry release creation for $name', async (testCase) => {
      const createRelease = vi.fn().mockRejectedValue(testCase.releaseError);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      const thrown = await release(config, releaser, 1).catch((error) => error);
      // Only a denied write gets guidance; its original error stays the cause.
      expect(testCase.name.includes('403') ? thrown.cause : thrown).toBe(testCase.releaseError);
      expect(createRelease).toHaveBeenCalledOnce();
    });

    it('classifies a nested response 404 from release creation without retrying', async () => {
      const releaseError = {
        response: { status: 404 },
        message: 'Not Found - create-a-release',
      };
      const createRelease = vi.fn().mockRejectedValue(releaseError);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      const thrown = await release(config, releaser, 1).catch((error) => error);

      expect(thrown).toMatchObject({
        name: 'ReleaseWriteError',
        status: 404,
        cause: releaseError,
      });
      expect(thrown.message).toContain('GitHub returned 404 while creating the release');
      expect(createRelease).toHaveBeenCalledOnce();
    });

    it.each([
      ['non-object response data', { status: 422, response: { data: 'invalid' } }],
      ['missing validation errors', { status: 422, response: { data: {} } }],
      ['malformed validation errors', { status: 422, response: { data: { errors: [null] } } }],
    ])('does not retry a permanent 422 with %s', async (_name, releaseError) => {
      const createRelease = vi.fn().mockRejectedValue(releaseError);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      await expect(release(config, releaser, 1)).rejects.toBe(releaseError);
      expect(createRelease).toHaveBeenCalledOnce();
    });

    it.each([
      ['a string', 'transport failed'],
      ['null', null],
      ['an arbitrary object', { reason: 'transport failed' }],
      ['a malformed status', { status: NaN, response: null }],
      ['a symbol', Symbol('private-value')],
      ['a non-stringifiable object', Object.create(null)],
    ])(
      'retries unclassified release creation failures without secondary TypeErrors when the error is %s',
      async (_name, releaseError) => {
        const createRelease = vi.fn().mockRejectedValue(releaseError);
        const releaser = createReleaser({
          getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
          createRelease,
          releaseCandidatePages: async function* () {
            yield { data: [] };
          },
        });

        await expect(release(config, releaser, 1)).rejects.toMatchObject({
          message: 'Creating release failed after 1 attempt.',
          cause: releaseError,
        });
        expect(createRelease).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ['matching draft', {}, true],
      ['different body', { input_body: 'other' }, false],
      ['different target', { input_target_commitish: 'other' }, false],
      ['generated notes', { input_generate_release_notes: true }, false],
      ['discussion creation', { input_discussion_category_name: 'Announcements' }, false],
      ['latest selection', { input_make_latest: 'false' }, false],
    ] as const)(
      'reconciles a lost POST only with verifiable evidence: %s',
      async (_scenario, inputs, matches) => {
        const draft = {
          id: 24,
          name: 'v1.0.0',
          tag_name: 'v1.0.0',
          draft: true,
          prerelease: false,
          body: 'expected',
          target_commitish: 'main',
          assets: [],
          upload_url: 'upload',
          html_url: 'release',
        };
        let created = false;
        const createRelease = vi.fn(async () => {
          created = true;
          throw { status: 500 };
        });
        const releaser = createReleaser({
          getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
          createRelease,
          releaseCandidatePages: async function* () {
            yield { data: created ? [draft] : [] };
          },
        });
        const result = release(
          { ...config, input_body: 'expected', input_target_commitish: 'main', ...inputs },
          releaser,
          1,
        );
        if (matches) await expect(result).resolves.toEqual({ release: draft, created: false });
        else await expect(result).rejects.toMatchObject({ status: 500 });
        expect(createRelease).toHaveBeenCalledOnce();
        expect(releaser.updateRelease).not.toHaveBeenCalled();
        expect(releaser.deleteRelease).not.toHaveBeenCalled();
      },
    );

    it('reconciles a lost response without repeating creation or logging secrets', async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cause = { message: 'private-message', response: { status: 500 } };
      const createRelease = vi.fn().mockRejectedValue(cause);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: [] };
        },
      });

      const pending = release(config, releaser, 2).catch((e) => e);
      await vi.runAllTimersAsync();
      const error = await pending;
      expect(error.cause).toBe(cause);
      expect(error.message).toBe('Creating release failed after 1 attempt (HTTP 500).');
      expect(createRelease).toHaveBeenCalledTimes(1);
      expect(releaser.getReleaseByTag).toHaveBeenCalledTimes(2);
      expect(inspect([log.mock.calls, warn.mock.calls], { depth: null })).not.toContain(
        'private-message',
      );
    });

    it('passes previous_tag_name through when creating a release with generated notes', async () => {
      const createReleaseSpy = vi.fn(async () => ({
        data: {
          id: 1,
          upload_url: 'test',
          html_url: 'test',
          tag_name: 'v1.0.0',
          name: 'test',
          body: 'generated notes',
          target_commitish: 'main',
          draft: true,
          prerelease: false,
          assets: [],
        },
      }));

      await release(
        {
          ...config,
          input_generate_release_notes: true,
          input_previous_tag: 'v0.9.0',
        },
        createReleaser({
          getReleaseByTag: () => Promise.reject({ status: 404 }),
          createRelease: createReleaseSpy,
          releaseCandidatePages: async function* () {
            yield { data: [] };
          },
        }),
        1,
      );

      expect(createReleaseSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          tag_name: 'v1.0.0',
          generate_release_notes: true,
          previous_tag_name: 'v0.9.0',
        }),
      );
    });

    const floatingRelease: Release = {
      id: 73,
      upload_url: 'upload',
      html_url: 'html',
      tag_name: 'latest',
      name: null,
      body: 'Keep these notes',
      target_commitish: 'historic-commit',
      draft: false,
      prerelease: true,
      assets: [{ id: 5, name: 'asset.zip' }],
    };
    const floatingConfig = { ...config, github_ref: 'refs/heads/build', input_tag_name: 'latest' };

    it.each([
      ['a different release', { id: 74 }, /release ID changed/i],
      ['newly immutable assets', { immutable: true }, /immutable release/i],
      [
        'an ID shared by two names',
        { assets: [...floatingRelease.assets, { id: 5, name: 'other.zip' }] },
        /ambiguous/i,
      ],
    ] as const)(
      'rejects a metadata response with %s before replacement',
      async (_, change, error) => {
        const releaser = createReleaser({
          getReleaseByTag: vi.fn().mockResolvedValue({ data: floatingRelease }),
          updateRelease: vi.fn().mockResolvedValue({ data: { ...floatingRelease, ...change } }),
        });
        await expect(
          release({ ...floatingConfig, input_name: 'changed' }, releaser, 1, ['asset.zip']),
        ).rejects.toThrow(error);
        expect(releaser.createRelease).not.toHaveBeenCalled();
        expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
      },
    );

    it('does not expand deletion authority from a metadata update response', async () => {
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockResolvedValue({ data: floatingRelease }),
        updateRelease: vi.fn().mockResolvedValue({
          data: { ...floatingRelease, assets: [{ id: 99, name: 'asset.zip' }] },
        }),
      });
      await expect(
        release({ ...floatingConfig, input_name: 'changed' }, releaser, 1, ['asset.zip']),
      ).rejects.toThrow(/asset identity changed/);
      expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
    });

    it.each([
      ['asset.zip', true],
      ['missing.zip', false],
    ] as const)(
      'refuses an incompatible immutable asset %s before a title change',
      async (file, overwrite) => {
        const releaser = createReleaser({
          getReleaseByTag: vi
            .fn()
            .mockResolvedValue({ data: { ...floatingRelease, immutable: true } }),
        });
        await expect(
          release(
            { ...floatingConfig, input_name: 'changed', input_overwrite_files: overwrite },
            releaser,
            1,
            [file],
          ),
        ).rejects.toThrow(/immutable release/);
        expect(releaser.updateRelease).not.toHaveBeenCalled();
        expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
      },
    );

    it.each([[], ['asset.zip']].map((files) => ({ files })))(
      'allows metadata-only changes with immutable skips: $files',
      async ({ files }) => {
        const releaser = createReleaser({
          getReleaseByTag: vi
            .fn()
            .mockResolvedValue({ data: { ...floatingRelease, immutable: true } }),
          updateRelease: vi
            .fn()
            .mockResolvedValue({ data: { ...floatingRelease, name: 'changed' } }),
        });
        const result = await release(
          { ...floatingConfig, input_name: 'changed', input_overwrite_files: false },
          releaser,
          1,
          files,
        );
        expect(result.release).toMatchObject({ immutable: true, name: 'changed' });
        expect(releaser.updateRelease).toHaveBeenCalledOnce();
      },
    );

    it.each([true, false])('skips unchanged metadata on a release with draft=%s', async (draft) => {
      const existing = { ...floatingRelease, draft };
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockResolvedValue({ data: existing }),
      });
      const result = await release(
        {
          ...floatingConfig,
          input_name: '',
          input_target_commitish: existing.target_commitish,
          input_prerelease: true,
          input_body: existing.body ?? undefined,
          input_files: ['asset.zip'],
        },
        releaser,
      );
      expect(result).toEqual({ release: existing, created: false });
      expect(releaser.updateRelease).not.toHaveBeenCalled();
    });

    it.each([
      { input_name: 'Release title' },
      { input_body: 'Release body' },
      { input_body: 'More notes', input_append_body: true },
      { input_prerelease: false },
      { input_target_commitish: 'new-commit' },
      { input_generate_release_notes: true },
      { input_make_latest: 'false' as const },
      { input_discussion_category_name: 'Announcements' },
    ])('propagates a forbidden requested mutation: %j', async (inputs) => {
      const forbidden = { status: 403, message: 'Forbidden' };
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockResolvedValue({ data: floatingRelease }),
        updateRelease: vi.fn().mockRejectedValue(forbidden),
      });
      await expect(release({ ...floatingConfig, ...inputs }, releaser)).rejects.toMatchObject({
        status: 403,
        cause: forbidden,
      });
      expect(releaser.updateRelease).toHaveBeenCalledOnce();
      expect(releaser.createRelease).not.toHaveBeenCalled();
    });

    it.each([
      [undefined, false, ''],
      ['Manual prefix', false, 'Manual prefix'],
      [undefined, true, 'existing body'],
      ['Another entry', true, 'existing body\nAnother entry'],
    ] as const)(
      'regenerates notes with body=%s and append=%s',
      async (input_body, append, seed) => {
        const existingRelease: Release = {
          id: 1,
          upload_url: 'test',
          html_url: 'test',
          tag_name: 'v1.0.0',
          name: 'test',
          body: 'existing body',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [],
        };
        const updateReleaseSpy = vi.fn(async () => ({ data: existingRelease }));

        await release(
          {
            ...config,
            input_generate_release_notes: true,
            input_body,
            input_append_body: append,
            input_previous_tag: 'v0.9.0',
          },
          createReleaser({
            getReleaseByTag: () => Promise.resolve({ data: existingRelease }),
            updateRelease: updateReleaseSpy,
          }),
          1,
        );

        expect(updateReleaseSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            release_id: existingRelease.id,
            body: seed,
            generate_release_notes: true,
            previous_tag_name: 'v0.9.0',
          }),
          existingRelease.target_commitish,
        );
      },
    );

    it('creates published prereleases without the forced draft-first path', async () => {
      const prereleaseConfig = {
        ...config,
        input_prerelease: true,
        input_draft: false,
      };
      const createdRelease: Release = {
        id: 1,
        upload_url: 'test',
        html_url: 'test',
        tag_name: 'v1.0.0',
        name: 'test',
        body: 'test',
        target_commitish: 'main',
        draft: false,
        prerelease: true,
        assets: [],
      };

      let created = false;
      const createReleaseSpy = vi.fn(async () => {
        created = true;
        return { data: createdRelease };
      });
      const mockReleaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject({ status: 404 }),
        createRelease: createReleaseSpy,
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: () => Promise.reject('Not implemented'),
        releaseCandidatePages: async function* () {
          yield { data: created ? [createdRelease] : [] };
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: () => Promise.reject('Not implemented'),
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      } as const;

      const result = await release(prereleaseConfig, mockReleaser, 1);

      assert.equal(result.release.id, createdRelease.id);
      assert.equal(result.created, true);
      expect(createReleaseSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          draft: false,
          prerelease: true,
        }),
      );
    });

    it('reuses a published prerelease found by listing after direct tag lookup returns 404', async () => {
      const existingRelease: Release = {
        id: 77,
        upload_url: 'existing-upload',
        html_url: 'existing-html',
        tag_name: 'v1.0.0',
        name: 'nightly',
        body: 'previous nightly body',
        target_commitish: 'old-commit',
        draft: false,
        prerelease: true,
        assets: [{ id: 5, name: 'nightly.zip' }],
      };
      const updatedRelease: Release = {
        ...existingRelease,
        name: 'updated nightly',
        body: 'updated nightly body',
        target_commitish: 'new-commit',
      };
      const createRelease = unexpected('createRelease');
      const updateRelease = vi.fn().mockResolvedValue({ data: updatedRelease });
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        releaseCandidatePages: async function* () {
          yield { data: [existingRelease] };
        },
        createRelease,
        updateRelease,
      });

      const result = await release(
        {
          ...config,
          input_name: 'updated nightly',
          input_body: 'updated nightly body',
          input_prerelease: true,
          input_draft: false,
          input_target_commitish: 'new-commit',
        },
        releaser,
      );

      expect(result).toEqual({ release: updatedRelease, created: false });
      expect(updateRelease).toHaveBeenCalledWith(
        expect.objectContaining({
          release_id: existingRelease.id,
          tag_name: existingRelease.tag_name,
          target_commitish: 'new-commit',
          draft: false,
          prerelease: true,
        }),
        existingRelease.target_commitish,
      );
      expect(createRelease).not.toHaveBeenCalled();
    });

    it.each(['id', 'tag', 'draft', 'denied', 'listing failure'])(
      'does not replace a release after PATCH 404 when reconciliation finds %s',
      async (state) => {
        const existing = {
          id: 41,
          tag_name: 'v1.0.0',
          name: 'old',
          upload_url: 'upload',
          html_url: 'html',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [],
        };
        const updateError = { status: 404, message: 'PATCH failed' };
        const accessError = { status: 403, message: 'forbidden' };
        const getRelease = vi.fn().mockRejectedValue({ status: 404 });
        if (state === 'id') getRelease.mockResolvedValue({ data: existing });
        if (state === 'denied') getRelease.mockRejectedValue(accessError);
        const getReleaseByTag = vi.fn().mockResolvedValueOnce({ data: existing });
        if (state === 'tag') getReleaseByTag.mockResolvedValue({ data: { ...existing, id: 42 } });
        else getReleaseByTag.mockRejectedValue({ status: 404 });
        const createRelease = vi.fn();
        const releaser = createReleaser({
          getRelease,
          getReleaseByTag,
          updateRelease: vi.fn().mockRejectedValue(updateError),
          createRelease,
          releaseCandidatePages: async function* () {
            if (state === 'listing failure') throw accessError;
            yield { data: state === 'draft' ? [{ ...existing, id: 42, draft: true }] : [] };
          },
        });

        const thrown = await release({ ...config, input_name: 'new' }, releaser, 1).catch(
          (error) => error,
        );
        if (state === 'denied' || state === 'listing failure') expect(thrown).toBe(accessError);
        else expect(thrown).toMatchObject({ status: 404, cause: updateError });
        expect(getRelease).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', release_id: 41 });
        expect(createRelease).not.toHaveBeenCalled();
      },
    );

    it('creates a replacement after an existing-release update returns a nested response 404', async () => {
      const existingRelease: Release = {
        id: 41,
        upload_url: 'existing-upload',
        html_url: 'existing-html',
        tag_name: 'v1.0.0',
        name: 'existing release',
        body: 'existing body',
        target_commitish: 'main',
        draft: false,
        prerelease: false,
        assets: [],
      };
      const replacementRelease: Release = {
        ...existingRelease,
        id: 42,
        upload_url: 'replacement-upload',
        html_url: 'replacement-html',
        name: 'v1.0.0',
        body: undefined,
        draft: true,
      };
      const updateError = { response: { status: 404 }, message: 'release disappeared' };
      const getReleaseByTag = vi
        .fn()
        .mockResolvedValueOnce({ data: existingRelease })
        .mockRejectedValueOnce({ status: 404 })
        .mockResolvedValue({ data: replacementRelease });
      const updateRelease = vi.fn().mockRejectedValue(updateError);
      const createRelease = vi.fn().mockResolvedValue({ data: replacementRelease });
      const releaser = createReleaser({
        getRelease: vi.fn().mockRejectedValue({ status: 404 }),
        getReleaseByTag,
        updateRelease,
        createRelease,
        releaseCandidatePages: async function* () {
          yield { data: createRelease.mock.calls.length ? [replacementRelease] : [] };
        },
      });

      await expect(release({ ...config, input_name: 'v1.0.0' }, releaser, 1)).resolves.toEqual({
        release: replacementRelease,
        created: true,
      });
      expect(updateRelease).toHaveBeenCalledOnce();
      expect(createRelease).toHaveBeenCalledOnce();
      expect(createRelease).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        tag_name: 'v1.0.0',
        name: 'v1.0.0',
        body: undefined,
        draft: true,
        prerelease: undefined,
        target_commitish: undefined,
        discussion_category_name: undefined,
        generate_release_notes: false,
        make_latest: undefined,
        previous_tag_name: undefined,
      });
      expect(getReleaseByTag).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['a nested response 403', { response: { status: 403 }, message: 'forbidden' }],
      ['a nested response 500', { response: { status: 500 }, message: 'server error' }],
    ])(
      'does not create a replacement after an existing-release update returns %s',
      async (_name, updateError) => {
        const existingRelease: Release = {
          id: 41,
          upload_url: 'existing-upload',
          html_url: 'existing-html',
          tag_name: 'v1.0.0',
          name: 'existing release',
          body: 'existing body',
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          assets: [],
        };
        const createRelease = vi.fn();
        const updateRelease = vi.fn().mockRejectedValue(updateError);
        const releaser = createReleaser({
          getReleaseByTag: vi.fn().mockResolvedValue({ data: existingRelease }),
          updateRelease,
          createRelease,
        });

        const thrown = await release({ ...config, input_name: 'v1.0.0' }, releaser, 1).catch(
          (error) => error,
        );
        expect(updateError.response.status === 403 ? thrown.cause : thrown).toBe(updateError);
        expect(updateRelease).toHaveBeenCalledOnce();
        expect(createRelease).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['an omitted draft input', undefined],
      ['a null-expression draft input', undefined],
      ['an explicit false draft input', false],
      ['an explicit true draft input', true],
    ])('reuses an existing draft for %s', async (_name, input_draft) => {
      const existingDraft: Release = {
        id: 17,
        upload_url: 'draft-upload',
        html_url: 'draft-html',
        tag_name: 'v1.0.0',
        name: 'draft release',
        body: 'draft body',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const updatedDraft = { ...existingDraft, prerelease: true };
      const updateRelease = vi.fn().mockResolvedValue({ data: updatedDraft });
      const createRelease = unexpected('createRelease');
      const deleteRelease = unexpected('deleteRelease');
      const releaser = createReleaser({
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        releaseCandidatePages: async function* () {
          yield { data: [existingDraft] };
        },
        createRelease,
        updateRelease,
        deleteRelease,
      });

      const result = await release(
        {
          ...config,
          input_draft,
          input_prerelease: true,
        },
        releaser,
      );

      expect(result).toEqual({ release: updatedDraft, created: false });
      expect(updateRelease).toHaveBeenCalledWith(
        expect.objectContaining({
          release_id: existingDraft.id,
          draft: true,
          prerelease: true,
        }),
        existingDraft.target_commitish,
      );
      expect(createRelease).not.toHaveBeenCalled();
      expect(deleteRelease).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'propagates a 422 already_exists without relisting or replaying (replacement: %s)',
      async (replacement) => {
        const conflict = {
          status: 422,
          response: { data: { errors: [{ code: 'already_exists' }] } },
        };
        const releaser = createReleaser({
          uploadReleaseAsset: vi.fn().mockRejectedValue(conflict),
          deleteReleaseAsset: vi.fn().mockResolvedValue(undefined),
        });

        await expect(
          upload(
            config,
            releaser,
            'https://uploads.example.test/assets',
            '__tests__/release.txt',
            replacement ? [{ id: 99, name: 'release.txt' }] : [],
            1,
          ),
        ).rejects.toBe(conflict);
        expect(releaser.uploadReleaseAsset).toHaveBeenCalledOnce();
        expect(releaser.listReleaseAssets).not.toHaveBeenCalled();
        expect(releaser.deleteReleaseAsset).toHaveBeenCalledTimes(replacement ? 1 : 0);
        if (replacement) {
          expect(releaser.deleteReleaseAsset).toHaveBeenCalledWith(
            expect.objectContaining({ asset_id: 99 }),
          );
        }
      },
    );

    it('does not upload until deletion of an existing asset succeeds', async () => {
      const deletionError = new Error('asset deletion failed');
      const uploadReleaseAsset = vi.fn();
      const releaser = createReleaser({
        deleteReleaseAsset: vi.fn().mockRejectedValue(deletionError),
        uploadReleaseAsset,
      });

      await expect(
        upload(
          config,
          releaser,
          'https://uploads.github.com/repos/owner/repo/releases/1/assets',
          '__tests__/release.txt',
          [{ id: 99, name: 'release.txt' }],
          1,
        ),
      ).rejects.toBe(deletionError);
      expect(uploadReleaseAsset).not.toHaveBeenCalled();
    });

    it('skips deletion and upload when overwrite_files is false', async () => {
      const deleteReleaseAsset = vi.fn();
      const uploadReleaseAsset = vi.fn();
      const releaser = createReleaser({ deleteReleaseAsset, uploadReleaseAsset });

      await expect(
        upload(
          { ...config, input_overwrite_files: false },
          releaser,
          'https://uploads.github.com/repos/owner/repo/releases/1/assets',
          '__tests__/release.txt',
          [{ id: 99, name: 'release.txt' }],
          1,
        ),
      ).resolves.toBeNull();
      expect(deleteReleaseAsset).not.toHaveBeenCalled();
      expect(uploadReleaseAsset).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'standard release with a nested status',
        prerelease: undefined,
        uploadError: {
          response: { status: 422 },
          message: 'Cannot upload assets to an immutable release.',
        },
        expected:
          'Cannot upload asset draft-false.txt to an immutable release. GitHub only allows asset uploads before a release is published, so upload assets to a draft release before you publish it.',
      },
      {
        name: 'prerelease with response data',
        prerelease: true,
        uploadError: {
          status: 422,
          response: {
            data: {
              message: 'Cannot upload assets to an immutable release.',
            },
          },
        },
        expected:
          'Cannot upload asset draft-false.txt to an immutable release. GitHub only allows asset uploads before a release is published, but draft prereleases publish with the release.published event instead of release.prereleased.',
      },
    ])('surfaces an actionable immutable-release error for a $name', async (testCase) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'gh-release-immutable-'));
      const assetPath = join(tempDir, 'draft-false.txt');
      writeFileSync(assetPath, 'hello');

      const uploadReleaseAsset = vi.fn().mockRejectedValue(testCase.uploadError);

      const mockReleaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject('Not implemented'),
        createRelease: () => Promise.reject('Not implemented'),
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: () => Promise.reject('Not implemented'),
        releaseCandidatePages: async function* () {
          throw new Error('Not implemented');
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.resolve([]),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: () => Promise.reject('Not implemented'),
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset,
      };

      try {
        await expect(
          upload(
            {
              ...config,
              input_prerelease: testCase.prerelease,
            },
            mockReleaser,
            'https://uploads.github.com/repos/owner/repo/releases/1/assets',
            assetPath,
            [],
            1,
          ),
        ).rejects.toThrow(testCase.expected);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each([
      { kind: 'one matching label', assets: [{ id: 1, name: 'other', label: '.config' }] },
      {
        kind: 'duplicate matching labels',
        assets: [
          { id: 1, name: 'other', label: '.config' },
          { id: 2, name: 'another', label: '.config' },
        ],
      },
      {
        kind: 'duplicate normalized names',
        assets: [
          { id: 1, name: 'default.config', label: '.config' },
          { id: 2, name: 'default.config' },
        ],
      },
    ])('refuses an ambiguous dotfile replacement with $kind', async ({ assets }) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'gh-release-ambiguous-'));
      const path = join(tempDir, '.config');
      const releaser = createReleaser();
      try {
        writeFileSync(path, 'config');
        await expect(
          upload(config, releaser, 'https://uploads.example.test/assets', path, assets, 1),
        ).rejects.toThrow(/ambiguous|conflict|refusing|collision/i);
        expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
        expect(releaser.uploadReleaseAsset).not.toHaveBeenCalled();
        expect(releaser.updateReleaseAsset).not.toHaveBeenCalled();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each([
      {
        name: 'top-level status',
        releaseError: {
          status: 422,
          response: { data: { errors: [{ code: 'already_exists' }] } },
        },
      },
      {
        name: 'nested response status',
        releaseError: {
          response: {
            status: 422,
            data: { errors: [{ code: 'already_exists' }] },
          },
        },
      },
    ])('retries a 422 already_exists race with $name', async (testCase) => {
      vi.useFakeTimers();
      const existingRelease = {
        id: 1,
        upload_url: 'test',
        html_url: 'test',
        tag_name: 'v1.0.0',
        name: 'test',
        body: 'test',
        target_commitish: 'main',
        draft: false,
        prerelease: false,
        assets: [],
      };

      let createAttempts = 0;
      const mockReleaser = createReleaser({
        getReleaseByTag: () => {
          // First call returns 404 (release doesn't exist yet), subsequent calls find it
          if (createAttempts === 0) {
            return Promise.reject({ status: 404 });
          }
          return Promise.resolve({ data: existingRelease });
        },
        createRelease: () => {
          createAttempts++;
          return Promise.reject(testCase.releaseError);
        },
        updateRelease: () =>
          Promise.resolve({
            data: {
              id: 1,
              upload_url: 'test',
              html_url: 'test',
              tag_name: 'v1.0.0',
              name: 'test',
              body: 'test',
              target_commitish: 'main',
              draft: true,
              prerelease: false,
              assets: [],
            },
          }),
        releaseCandidatePages: async function* () {
          yield { data: createAttempts > 0 ? [existingRelease] : [] };
        },
      });

      const resultPromise = release(config, mockReleaser, 2);
      await vi.advanceTimersByTimeAsync(1000);
      const result = await resultPromise;
      assert.ok(result);
      assert.equal(result.release.id, 1);
      assert.equal(result.created, false);
      expect(createAttempts).toBe(1);
    });

    it('normalizes refs/tags-prefixed input_tag_name values before reusing an existing release', async () => {
      const existingRelease: Release = {
        id: 1,
        upload_url: 'test',
        html_url: 'test',
        tag_name: 'v1.0.0',
        name: 'test',
        body: 'test',
        target_commitish: 'main',
        draft: false,
        prerelease: false,
        assets: [],
      };

      const updateReleaseSpy = vi.fn(async () => ({ data: existingRelease }));
      const getReleaseByTagSpy = vi.fn(async () => ({ data: existingRelease }));
      const result = await release(
        {
          ...config,
          input_tag_name: 'refs/tags/v1.0.0',
        },
        createReleaser({
          getReleaseByTag: getReleaseByTagSpy,
          updateRelease: updateReleaseSpy,
        }),
        1,
      );

      expect(getReleaseByTagSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        tag: 'v1.0.0',
      });
      expect(updateReleaseSpy).not.toHaveBeenCalled();
      assert.equal(result.release.id, existingRelease.id);
      assert.equal(result.created, false);
    });

    it('reuses a canonical release after concurrent create success and removes empty duplicates', async () => {
      const canonicalRelease: Release = {
        id: 1,
        upload_url: 'canonical-upload',
        html_url: 'canonical-html',
        tag_name: 'v1.0.0',
        name: 'canonical',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const duplicateRelease: Release = {
        id: 2,
        upload_url: 'duplicate-upload',
        html_url: 'duplicate-html',
        tag_name: 'v1.0.0',
        name: 'duplicate',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };

      let lookupCount = 0;
      const deleteReleaseSpy = vi.fn(async () => undefined);
      const mockReleaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => {
          lookupCount += 1;
          if (lookupCount === 1) {
            return Promise.reject({ status: 404 });
          }
          return Promise.resolve({ data: canonicalRelease });
        },
        createRelease: () => {
          lookupCount += 1;
          return Promise.resolve({ data: duplicateRelease });
        },
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: () => Promise.reject('Not implemented'),
        releaseCandidatePages: async function* () {
          yield { data: lookupCount > 1 ? [duplicateRelease, canonicalRelease] : [] };
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: deleteReleaseSpy,
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      const result = await release(config, mockReleaser, 1);

      assert.equal(result.release.id, canonicalRelease.id);
      assert.equal(result.created, false);
      expect(deleteReleaseSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: duplicateRelease.id,
      });
    });

    it('does not delete a pre-existing draft while canonicalizing its own create', async () => {
      const createdRelease: Release = {
        id: 1,
        upload_url: 'created-upload',
        html_url: 'created-html',
        tag_name: 'v1.0.0',
        name: 'created release',
        body: 'created body',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const manualDraft: Release = {
        ...createdRelease,
        id: 2,
        name: 'manually authored draft',
        body: 'notes that must not be deleted',
      };
      let created = false;
      const deleteRelease = vi.fn().mockResolvedValue(undefined);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn(() =>
          created ? Promise.resolve({ data: createdRelease }) : Promise.reject({ status: 404 }),
        ),
        createRelease: vi.fn(async () => {
          created = true;
          return { data: createdRelease };
        }),
        releaseCandidatePages: async function* () {
          yield { data: created ? [createdRelease, manualDraft] : [] };
        },
        deleteRelease,
      });

      const result = await release(config, releaser, 1);

      expect(result).toEqual({ release: createdRelease, created: true });
      expect(deleteRelease).not.toHaveBeenCalled();
    });

    it('prefers a published peer after an empty post-create scan without deleting a populated draft', async () => {
      vi.useFakeTimers();
      const draft = { ...floatingRelease, id: 11, tag_name: 'v1.0.0', draft: true, assets: [] };
      const published = { ...draft, id: 12, draft: false };
      const populated = { ...draft, assets: [{ id: 5, name: 'peer.zip' }] };
      const createRelease = vi.fn().mockResolvedValue({ data: draft });
      let postCreateScans = 0;
      const releaser = createReleaser({
        createRelease,
        getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
        releaseCandidatePages: async function* () {
          const visible = createRelease.mock.calls.length && ++postCreateScans > 1;
          yield { data: visible ? [populated, published] : [] };
        },
      });
      const pending = release(config, releaser, 2);
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toEqual({ release: published, created: false });
      expect(createRelease).toHaveBeenCalledOnce();
      expect(releaser.deleteRelease).not.toHaveBeenCalled();
    });

    it('falls back to recent releases when tag lookup still lags after create', async () => {
      const canonicalRelease: Release = {
        id: 1,
        upload_url: 'canonical-upload',
        html_url: 'canonical-html',
        tag_name: 'v1.0.0',
        name: 'canonical',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const duplicateRelease: Release = {
        id: 2,
        upload_url: 'duplicate-upload',
        html_url: 'duplicate-html',
        tag_name: 'v1.0.0',
        name: 'duplicate',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };

      let created = false;
      const deleteReleaseSpy = vi.fn(async () => undefined);
      const mockReleaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => Promise.reject({ status: 404 }),
        createRelease: () => {
          created = true;
          return Promise.resolve({ data: duplicateRelease });
        },
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: () => Promise.reject('Not implemented'),
        releaseCandidatePages: async function* () {
          yield { data: created ? [duplicateRelease, canonicalRelease] : [] };
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: deleteReleaseSpy,
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      const result = await release(config, mockReleaser, 1);

      assert.equal(result.release.id, canonicalRelease.id);
      assert.equal(result.created, false);
      expect(deleteReleaseSpy).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        release_id: duplicateRelease.id,
      });
    });

    it.each([
      ['gains assets', { assets: [{ id: 9, name: 'concurrent.zip' }] }],
      ['is published', { draft: false }],
    ])('does not delete its created release when it %s concurrently', async (_name, patch) => {
      const canonicalRelease: Release = {
        id: 1,
        upload_url: 'canonical-upload',
        html_url: 'canonical-html',
        tag_name: 'v1.0.0',
        name: 'canonical',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const createdRelease: Release = {
        ...canonicalRelease,
        id: 2,
        name: 'created duplicate',
      };
      const refreshedCreatedRelease: Release = { ...createdRelease, ...patch };
      const releaseByTag = refreshedCreatedRelease.draft
        ? canonicalRelease
        : refreshedCreatedRelease;
      let created = false;
      const deleteRelease = vi.fn().mockResolvedValue(undefined);
      const releaser = createReleaser({
        getReleaseByTag: vi.fn(() =>
          created ? Promise.resolve({ data: releaseByTag }) : Promise.reject({ status: 404 }),
        ),
        createRelease: vi.fn(async () => {
          created = true;
          return { data: createdRelease };
        }),
        releaseCandidatePages: async function* () {
          yield {
            data: created ? [refreshedCreatedRelease, canonicalRelease] : [],
          };
        },
        deleteRelease,
      });

      const result = await release(config, releaser, 1);

      expect(result).toEqual({
        release: releaseByTag,
        created: releaseByTag.id === createdRelease.id,
      });
      expect(deleteRelease).not.toHaveBeenCalled();
    });

    it('does not delete the just-created duplicate when refreshed state is unavailable', async () => {
      const canonicalRelease: Release = {
        id: 1,
        upload_url: 'canonical-upload',
        html_url: 'canonical-html',
        tag_name: 'v1.0.0',
        name: 'canonical',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };
      const duplicateRelease: Release = {
        id: 2,
        upload_url: 'duplicate-upload',
        html_url: 'duplicate-html',
        tag_name: 'v1.0.0',
        name: 'duplicate',
        body: 'test',
        target_commitish: 'main',
        draft: true,
        prerelease: false,
        assets: [],
      };

      let lookupCount = 0;
      const deleteReleaseSpy = vi.fn(async () => undefined);
      const mockReleaser: Releaser = {
        getRelease: unexpected('getRelease'),
        getReleaseByTag: () => {
          lookupCount += 1;
          if (lookupCount === 1) {
            return Promise.reject({ status: 404 });
          }
          return Promise.resolve({ data: canonicalRelease });
        },
        createRelease: () => {
          lookupCount += 1;
          return Promise.resolve({ data: duplicateRelease });
        },
        updateRelease: () => Promise.reject('Not implemented'),
        finalizeRelease: () => Promise.reject('Not implemented'),
        releaseCandidatePages: async function* () {
          yield { data: lookupCount > 1 ? [canonicalRelease] : [] };
        },
        getReleaseAsset: () => Promise.reject('Not implemented'),
        listReleaseAssets: () => Promise.reject('Not implemented'),
        deleteReleaseAsset: () => Promise.reject('Not implemented'),
        deleteRelease: deleteReleaseSpy,
        updateReleaseAsset: () => Promise.reject('Not implemented'),
        uploadReleaseAsset: () => Promise.reject('Not implemented'),
      };

      const result = await release(config, mockReleaser, 1);

      assert.equal(result.release.id, canonicalRelease.id);
      assert.equal(result.created, false);
      expect(deleteReleaseSpy).not.toHaveBeenCalled();
    });
  });

  describe('upload', () => {
    it.each([false, true])(
      'restores a dotfile label after upload (replacement: %s)',
      async (replacement) => {
        const tempDir = mkdtempSync(join(tmpdir(), 'gh-release-dotfile-'));
        const dotfilePath = join(tempDir, '.config');
        writeFileSync(dotfilePath, 'config');

        const updateReleaseAssetSpy = vi.fn(async () => ({
          data: {
            id: 1,
            name: 'default.config',
            label: '.config',
          },
        }));
        const releaser = createReleaser({
          deleteReleaseAsset: vi.fn().mockResolvedValue(undefined),
          updateReleaseAsset: updateReleaseAssetSpy,
          uploadReleaseAsset: acceptedUpload({ id: 1, name: 'default.config', label: '' }),
        });

        try {
          const result = await upload(
            config,
            releaser,
            'https://uploads.example.test/assets',
            dotfilePath,
            replacement ? [{ id: 99, name: 'default.config', label: '.config' }] : [],
            1,
          );

          expect(releaser.deleteReleaseAsset).toHaveBeenCalledTimes(replacement ? 1 : 0);
          if (replacement) {
            expect(releaser.deleteReleaseAsset).toHaveBeenCalledWith(
              expect.objectContaining({ asset_id: 99 }),
            );
          }
          expect(updateReleaseAssetSpy).toHaveBeenCalledWith({
            owner: 'owner',
            repo: 'repo',
            asset_id: 1,
            name: 'default.config',
            label: '.config',
          });
          expect(result).toEqual({
            id: 1,
            name: 'default.config',
            label: '.config',
          });
        } finally {
          rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );

    it.each([1, 2])(
      'only retries a failed label PATCH against its own ID (visible ID %i)',
      async (id) => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        const dir = mkdtempSync(join(tmpdir(), 'gh-label-'));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const file = join(dir, 'release notes.txt');
        writeFileSync(file, 'content');
        const receipt = { id: 1, name: 'release.notes.txt', label: null };
        const update = vi
          .fn()
          .mockRejectedValueOnce({ status: 404 })
          .mockResolvedValue({
            data: { ...receipt, id, label: 'release notes.txt' },
          });
        const releaser = createReleaser({
          uploadReleaseAsset: acceptedUpload(receipt),
          listReleaseAssets: vi.fn().mockResolvedValue([{ ...receipt, id }]),
          updateReleaseAsset: update,
        });
        const pending = upload(
          config,
          releaser,
          'https://uploads.example.test/assets',
          file,
          [],
          1,
        );
        await vi.waitFor(() => expect(releaser.listReleaseAssets).toHaveBeenCalled());
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(update.mock.calls.map(([params]) => params.asset_id)).toEqual(
          id === 1 ? [1, 1] : [1],
        );
        expect(result).toEqual(id === 1 ? { ...receipt, label: 'release notes.txt' } : receipt);
      },
    );

    it('reserves an upload ID while its label is pending and rejects reuse by a peer', async () => {
      const receipts = { originals: new Set<number>(), digests: new Map<number, string>() };
      const patch = Promise.withResolvers<{ data: { id: number; name: string } }>();
      const started = Promise.withResolvers<void>();
      const first = { id: 7, name: 'default.config' };
      const releaser = createReleaser({
        uploadReleaseAsset: vi
          .fn()
          .mockResolvedValueOnce({ status: 201, data: first })
          .mockResolvedValueOnce({ status: 201, data: { id: 7, name: 'peer.zip' } }),
        updateReleaseAsset: async () => {
          started.resolve();
          return patch.promise;
        },
      });
      const send = (path: string) =>
        upload(config, releaser, 'https://uploads.example.test', path, [], 1, receipts, async () =>
          Buffer.from(path),
        );
      const pending = send('.config');
      await Promise.race([started.promise, pending]);
      try {
        await expect(send('peer.zip')).rejects.toThrow(/invalid upload receipt/i);
      } finally {
        patch.resolve({ data: first });
      }
      expect(await pending).toEqual({ ...first, size: 7 });
      expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
    });

    it.each(['unavailable listing', 'failed retry', 'digest mismatch'])(
      'keeps label repair optional but not content verification after a 404: %s',
      async (scenario) => {
        const asset = { id: 8, name: 'default.config' };
        const list = vi.fn().mockResolvedValue([
          {
            ...asset,
            digest: scenario === 'digest mismatch' ? `sha256:${'0'.repeat(64)}` : null,
          },
        ]);
        if (scenario === 'unavailable listing') list.mockRejectedValue(new Error('unavailable'));
        const update = vi
          .fn()
          .mockRejectedValueOnce({ status: 404 })
          .mockRejectedValue({ status: 500 });
        const releaser = createReleaser({
          uploadReleaseAsset: acceptedUpload(asset),
          listReleaseAssets: list,
          updateReleaseAsset: update,
        });
        const result = upload(
          config,
          releaser,
          'https://uploads.example.test',
          '.config',
          [],
          1,
          undefined,
          async () => Buffer.from('content'),
        );
        if (scenario === 'digest mismatch')
          await expect(result).rejects.toThrow(/SHA-256 mismatch/);
        else await expect(result).resolves.toEqual(asset);
        expect(update).toHaveBeenCalledTimes(scenario === 'failed retry' ? 2 : 1);
        expect(releaser.deleteReleaseAsset).not.toHaveBeenCalled();
      },
    );

    it('does not substitute a different asset ID returned by a label PATCH', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gh-label-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, 'release notes.txt');
      writeFileSync(file, 'content');
      const receipt = { id: 1, name: 'release.notes.txt' };
      const releaser = createReleaser({
        uploadReleaseAsset: acceptedUpload(receipt),
        updateReleaseAsset: vi.fn().mockResolvedValue({ data: { ...receipt, id: 2 } }),
      });
      const result = await upload(
        config,
        releaser,
        'https://uploads.example.test/assets',
        file,
        [],
        1,
      );
      expect(result?.id).toBe(1);
    });

    it.each([
      ['.config', 'default.config'],
      ['release notes.txt', 'release.notes.txt'],
      ['release.txt', 'release.txt'],
    ])('overwrites only the name match for %s amid matching labels', async (name, remoteName) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'gh-release-match-'));
      const path = join(tempDir, name);
      const receipt = { id: 4, name: remoteName };
      const releaser = createReleaser({
        deleteReleaseAsset: vi.fn().mockResolvedValue(undefined),
        uploadReleaseAsset: acceptedUpload(receipt),
        updateReleaseAsset: vi.fn().mockResolvedValue({ data: { ...receipt, label: name } }),
      });

      try {
        writeFileSync(path, 'content');
        const result = await upload(
          config,
          releaser,
          'https://uploads.example.test/assets',
          path,
          [
            { id: 1, name: 'unrelated', label: name },
            { id: 2, name: remoteName, label: null },
            { id: 3, name: 'another', label: name },
          ],
          1,
        );

        expect(releaser.deleteReleaseAsset).toHaveBeenCalledExactlyOnceWith({
          asset_id: 2,
          owner: 'owner',
          repo: 'repo',
          release_id: 1,
        });
        expect(result).toEqual(name === remoteName ? receipt : { ...receipt, label: name });
        if (name !== remoteName) {
          expect(releaser.updateReleaseAsset).toHaveBeenCalledExactlyOnceWith({
            owner: 'owner',
            repo: 'repo',
            asset_id: receipt.id,
            name: remoteName,
            label: name,
          });
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
