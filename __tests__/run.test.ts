import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Config } from '../src/util';
import type * as Util from '../src/util';
import type { Release } from '../src/github';
import type * as Assets from '../src/assets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setFailed: vi.fn(),
  setOutput: vi.fn(),
  getOctokit: vi.fn(),
  GitHubReleaser: vi.fn(function () {
    return mocks.releaser;
  }),
  releaser: { getReleaseAsset: vi.fn(), listReleaseAssets: vi.fn() },
  release: vi.fn(),
  finalizeRelease: vi.fn(),
  upload: vi.fn(),
  parseConfig: vi.fn(),
  isTag: vi.fn(),
  paths: vi.fn(),
  uploadUrl: vi.fn(),
}));

vi.mock('@actions/core', () => ({
  setFailed: mocks.setFailed,
  setOutput: mocks.setOutput,
}));

vi.mock('@actions/github', () => ({ getOctokit: mocks.getOctokit }));

vi.mock('../src/github', () => ({
  GitHubReleaser: mocks.GitHubReleaser,
  release: mocks.release,
  finalizeRelease: mocks.finalizeRelease,
}));

vi.mock('../src/assets', async (importOriginal) => ({
  ...(await importOriginal<typeof Assets>()),
  upload: mocks.upload,
}));

vi.mock('../src/util', async (importOriginal) => {
  const actual = await importOriginal<typeof Util>();
  return {
    ...actual,
    parseConfig: mocks.parseConfig,
    isTag: mocks.isTag,
    paths: mocks.paths,
    uploadUrl: mocks.uploadUrl,
  };
});

import { run } from '../src/run';

const baseConfig: Config = {
  github_token: 'token',
  github_ref: 'refs/tags/v1.0.0',
  github_repository: 'owner/repo',
  input_files: [],
  input_draft: false,
  input_prerelease: false,
  input_preserve_order: false,
  input_overwrite_files: true,
  input_fail_on_unmatched_files: false,
  input_generate_release_notes: false,
  input_append_body: false,
  input_make_latest: undefined,
};

const initialRelease: Release = {
  id: 41,
  upload_url: 'https://uploads.example.test/releases/41/assets{?name,label}',
  html_url: 'https://example.test/releases/41',
  tag_name: 'v1.0.0',
  name: 'v1.0.0',
  target_commitish: 'main',
  draft: true,
  prerelease: false,
  assets: [{ id: 1, name: 'existing.zip' }],
};

const finalizedRelease: Release = {
  ...initialRelease,
  html_url: 'https://example.test/releases/published',
  draft: false,
};

const deferred = <T>() => Promise.withResolvers<T>();

describe('run', () => {
  let config: Config;

  beforeEach(() => {
    vi.clearAllMocks();
    config = { ...baseConfig };
    mocks.parseConfig.mockImplementation(() => config);
    mocks.isTag.mockImplementation((ref: string) => ref.startsWith('refs/tags/'));
    mocks.paths.mockReset().mockReturnValue([]);
    mocks.uploadUrl.mockImplementation((url: string) => url.split('{')[0]);
    mocks.getOctokit.mockReturnValue({ name: 'octokit' });
    mocks.release.mockResolvedValue({ release: initialRelease, created: true });
    mocks.finalizeRelease.mockResolvedValue(finalizedRelease);
    mocks.upload.mockResolvedValue(null);
    mocks.releaser.getReleaseAsset.mockResolvedValue(undefined);
    mocks.releaser.listReleaseAssets.mockResolvedValue([]);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['an explicit tag', { github_ref: 'refs/heads/main', input_tag_name: 'v1.0.0' }],
    ['a tag ref', { github_ref: 'refs/tags/v1.0.0', input_tag_name: undefined }],
    [
      'a draft without a tag',
      { github_ref: 'refs/heads/main', input_tag_name: undefined, input_draft: true },
    ],
  ])('accepts %s', async (_name, patch) => {
    config = { ...config, ...patch };

    await run();

    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.setFailed).not.toHaveBeenCalled();
  });

  it('reports the documented tag requirement for a non-tag ref', async () => {
    config = { ...config, github_ref: 'refs/heads/main', input_tag_name: undefined };

    await run();

    expect(mocks.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('⚠️ GitHub Releases requires a tag'),
    );
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('warns once per unmatched pattern in input order and uploads the rest', async () => {
    const actual = await vi.importActual<typeof Util>('../src/util');
    mocks.paths.mockImplementation(actual.paths);
    config = { ...config, input_files: ['dist/*.zip', 'README.md', 'missing.txt', 'dist/*.zip'] };

    await run();

    expect(mocks.paths).toHaveBeenCalledOnce();
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["🤔 Pattern 'dist/*.zip' does not match any files."],
      ["🤔 Pattern 'missing.txt' does not match any files."],
      ["🤔 Pattern 'dist/*.zip' does not match any files."],
    ]);
    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(mocks.upload.mock.calls.map((call) => call[3])).toEqual(['README.md']);
  });

  it('fails with the unmatched input pattern when strict matching is enabled', async () => {
    config = {
      ...config,
      input_files: ['README.md', 'dist/*.zip'],
      input_fail_on_unmatched_files: true,
    };
    const actual = await vi.importActual<typeof Util>('../src/util');
    mocks.paths.mockImplementation(actual.paths);

    await run();

    expect(mocks.setFailed).toHaveBeenCalledWith(
      "⚠️  Pattern 'dist/*.zip' does not match any files.",
    );
    expect(mocks.GitHubReleaser).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it.each([
    [false, 'warns', '🤔 dist/*.zip does not include a valid file.'],
    [true, 'fails', '⚠️ dist/*.zip does not include a valid file.'],
  ])(
    '%s strict matching %s when resolved patterns contain no files',
    async (strict, _verb, message) => {
      config = {
        ...config,
        input_files: ['dist/*.zip'],
        input_fail_on_unmatched_files: strict,
      };

      await run();

      if (strict) {
        expect(mocks.setFailed).toHaveBeenCalledWith(message);
        expect(mocks.finalizeRelease).not.toHaveBeenCalled();
      } else {
        expect(console.warn).toHaveBeenCalledWith(message);
        expect(mocks.finalizeRelease).toHaveBeenCalledOnce();
      }
    },
  );

  it('forwards valid files and the working directory through upload boundaries', async () => {
    config = {
      ...config,
      input_files: ['dist/*.zip'],
      input_working_directory: 'fixture',
    };
    mocks.paths.mockReturnValue(['fixture/dist/action.zip']);
    mocks.upload.mockResolvedValue({ id: 7, name: 'action.zip' });
    mocks.releaser.listReleaseAssets.mockResolvedValue([{ id: 7, name: 'action.zip' }]);

    await run();

    expect(mocks.paths).toHaveBeenCalledWith(
      ['dist/*.zip'],
      'fixture',
      expect.any(Map),
      [],
      expect.any(Set),
    );
    expect(mocks.upload).toHaveBeenCalledWith(
      config,
      mocks.releaser,
      'https://uploads.example.test/releases/41/assets',
      'fixture/dist/action.zip',
      undefined,
      initialRelease.id,
      { digests: expect.any(Map), originals: expect.any(Set) },
      undefined,
    );
  });

  it('starts uploads concurrently by default', async () => {
    config = { ...config, input_files: ['one.zip', 'two.zip'] };
    mocks.paths.mockReturnValue(['one.zip', 'two.zip']);
    mocks.releaser.listReleaseAssets.mockResolvedValue([
      { id: 1, name: 'one.zip' },
      { id: 2, name: 'two.zip' },
    ]);
    const first = deferred<{ id: number }>();
    const second = deferred<{ id: number }>();
    mocks.upload.mockImplementation((_config, _releaser, _url, path) =>
      path === 'one.zip' ? first.promise : second.promise,
    );

    const result = run();
    await Promise.resolve();

    expect(mocks.upload).toHaveBeenCalledTimes(2);
    first.resolve({ id: 1 });
    second.resolve({ id: 2 });
    await result;
  });

  it('bounds active uploads and refills a free slot without waiting for a batch', async () => {
    const files = Array.from({ length: 33 }, (_, i) => `${i}.zip`);
    config = { ...config, input_files: files };
    mocks.paths.mockReturnValue(files);
    const pending = files.map(() => deferred<{ id: number } | null>());
    let started = 0;
    mocks.upload.mockImplementation(() => pending[started++].promise);
    const complete = [
      { id: 7, name: '0.zip' },
      { id: 1, name: 'old' },
      { id: 9, name: '1.zip' },
    ];
    mocks.releaser.listReleaseAssets.mockResolvedValue(complete);
    mocks.finalizeRelease.mockResolvedValue({ ...finalizedRelease, assets: complete });

    const result = run();
    await nextTurn();
    const limit = started;
    expect(limit).toBeGreaterThan(1);
    expect(limit).toBeLessThanOrEqual(16);

    pending[1].resolve(complete[2]);
    await nextTurn();
    expect(started).toBe(limit + 1);
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();

    for (let i = 2; i < pending.length; i++) pending[i].resolve(null);
    await nextTurn();
    expect(mocks.upload.mock.calls.map((call) => call[3])).toEqual(files);
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();

    pending[0].resolve(complete[0]);
    await result;
    expect(mocks.finalizeRelease).toHaveBeenCalledOnce();
    expect(mocks.setOutput).toHaveBeenCalledWith('assets', [complete[0], complete[2]]);
  });

  it.each([
    [new Error('first failure'), 'first failure'],
    [undefined, 'Unknown error'],
  ])('stops scheduling, drains and reports the first rejection: %s', async (reason, message) => {
    const files = Array.from({ length: 33 }, (_, i) => `${i}.zip`);
    config = { ...config, input_files: files };
    mocks.paths.mockReturnValue(files);
    const first = deferred<never>();
    const success = deferred<{ id: number }>();
    const remaining = deferred<never>();
    mocks.upload
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(success.promise)
      .mockReturnValue(remaining.promise);

    const result = run();
    await nextTurn();
    const started = mocks.upload.mock.calls.length;
    expect(started).toBeLessThan(files.length);

    first.reject(reason);
    await nextTurn();
    success.resolve({ id: 7 });
    await nextTurn();
    expect(mocks.upload).toHaveBeenCalledTimes(started);
    expect(mocks.setFailed).not.toHaveBeenCalled();

    remaining.reject(new Error('later failure'));
    await result;
    expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(message);
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.releaser.listReleaseAssets).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('waits for each upload when preserve_order is enabled', async () => {
    config = {
      ...config,
      input_files: ['one.zip', 'two.zip'],
      input_preserve_order: true,
    };
    mocks.paths.mockReturnValue(['one.zip', 'two.zip']);
    mocks.releaser.listReleaseAssets.mockResolvedValue([
      { id: 1, name: 'one.zip' },
      { id: 2, name: 'two.zip' },
    ]);
    const first = deferred<{ id: number }>();
    const second = deferred<{ id: number }>();
    mocks.upload.mockImplementation((_config, _releaser, _url, path) =>
      path === 'one.zip' ? first.promise : second.promise,
    );

    const result = run();
    await Promise.resolve();
    expect(mocks.upload).toHaveBeenCalledTimes(1);

    first.resolve({ id: 1 });
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));

    second.resolve({ id: 2 });
    await result;
  });

  it('keeps an existing draft unpublished until its upload completes', async () => {
    config = {
      ...config,
      input_draft: false,
      input_prerelease: true,
      input_files: ['asset.zip'],
    };
    mocks.release.mockResolvedValue({ release: initialRelease, created: false });
    mocks.paths.mockReturnValue(['asset.zip']);
    const pendingUpload = deferred<{ id: number; name: string }>();
    mocks.upload.mockReturnValue(pendingUpload.promise);
    mocks.releaser.listReleaseAssets.mockResolvedValue([{ id: 7, name: 'asset.zip' }]);

    const result = run();
    await Promise.resolve();

    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();

    pendingUpload.resolve({ id: 7, name: 'asset.zip' });
    await result;

    expect(mocks.finalizeRelease).toHaveBeenCalledWith(
      config,
      mocks.releaser,
      initialRelease,
      false,
    );
  });

  it('uses the selected moving-tag release ID for upload, finalization, and outputs', async () => {
    config = {
      ...config,
      input_tag_name: 'nightly',
      input_draft: false,
      input_prerelease: true,
      input_files: ['nightly.zip'],
    };
    const selectedRelease: Release = {
      ...initialRelease,
      id: 77,
      upload_url: 'https://uploads.example.test/releases/77/assets{?name,label}',
      html_url: 'https://example.test/releases/77',
      tag_name: 'nightly',
      name: 'nightly',
      prerelease: true,
      assets: [
        { id: 5, name: 'other.zip', label: 'nightly.zip' },
        { id: 6, name: 'nightly.zip' },
      ],
    };
    const publishedRelease: Release = {
      ...selectedRelease,
      draft: false,
    };
    mocks.release.mockResolvedValue({ release: selectedRelease, created: false });
    mocks.paths.mockReturnValue(['nightly.zip']);
    mocks.upload.mockResolvedValue({ id: 9, name: 'nightly.zip' });
    mocks.finalizeRelease.mockResolvedValue(publishedRelease);
    mocks.releaser.listReleaseAssets.mockResolvedValue([{ id: 9, name: 'nightly.zip' }]);

    await run();

    expect(mocks.upload).toHaveBeenCalledWith(
      config,
      mocks.releaser,
      'https://uploads.example.test/releases/77/assets',
      'nightly.zip',
      selectedRelease.assets[1],
      77,
      { digests: expect.any(Map), originals: expect.any(Set) },
      undefined,
    );
    expect(mocks.finalizeRelease).toHaveBeenCalledWith(
      config,
      mocks.releaser,
      selectedRelease,
      false,
    );
    expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      release_id: publishedRelease.id,
    });
    expect(mocks.setOutput).toHaveBeenCalledWith('id', '77');
    expect(mocks.setOutput).toHaveBeenCalledWith('url', publishedRelease.html_url);
    expect(mocks.setOutput).toHaveBeenCalledWith('created', 'false');
    expect(mocks.setOutput).toHaveBeenCalledWith('tag_name', 'nightly');
  });

  it.each([
    ['a new draft', true, false, true],
    ['a new published prerelease', false, true, true],
    ['a rerun on a published release', false, false, false],
    ['a canonical draft selected instead of our duplicate', true, false, false],
  ] as const)('reports creation ownership for %s', async (_case, draft, prerelease, created) => {
    config = { ...config, input_draft: draft, input_prerelease: prerelease };
    const selected = { ...initialRelease, draft, prerelease };
    mocks.release.mockResolvedValue({ release: selected, created });
    mocks.finalizeRelease.mockResolvedValue(selected);

    await run();

    expect(mocks.setOutput).toHaveBeenCalledWith('created', String(created));
    expect(mocks.setOutput).toHaveBeenCalledWith('tag_name', 'v1.0.0');
    expect(mocks.releaser.listReleaseAssets).not.toHaveBeenCalled();
  });

  it('reports the final tag when publishing a newly created draft', async () => {
    mocks.finalizeRelease.mockResolvedValue({
      ...initialRelease,
      draft: false,
      tag_name: 'stable',
    });

    await run();

    expect(mocks.setOutput).toHaveBeenCalledWith('created', 'true');
    expect(mocks.setOutput).toHaveBeenCalledWith('tag_name', 'stable');
  });

  it('withholds outputs when publishing switches release IDs despite matching assets', async () => {
    const asset = { id: 7, name: 'asset.zip' };
    config = { ...config, input_files: [asset.name] };
    mocks.paths.mockReturnValue(config.input_files);
    mocks.upload.mockResolvedValue(asset);
    mocks.releaser.listReleaseAssets.mockResolvedValue([asset]);
    mocks.finalizeRelease.mockResolvedValue({ ...finalizedRelease, id: 42, assets: [asset] });

    await run();

    expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/release ID changed/i),
    );
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('stops ordered replacements when delayed inventory contradicts a digestless upload', async () => {
    vi.useFakeTimers();
    const assets = Array.from({ length: 9 }, (_, id) => ({ id: id + 1, name: `${id}.zip` }));
    config = { ...config, input_files: assets.map(({ name }) => name), input_preserve_order: true };
    mocks.paths.mockReturnValue(config.input_files);
    mocks.release.mockResolvedValue({ release: { ...initialRelease, assets }, created: false });
    const receipt = { id: 101, name: assets[0].name };
    mocks.upload.mockImplementation(async (_config, _api, _url, _path, _target, _id, receipts) => {
      receipts.digests.set(receipt.id, `sha256:${'a'.repeat(64)}`);
      return receipt;
    });
    mocks.releaser.listReleaseAssets
      .mockResolvedValueOnce(assets)
      .mockResolvedValue([{ ...receipt, digest: `sha256:${'b'.repeat(64)}` }]);

    const pending = run();
    await vi.runAllTimersAsync();
    await pending;

    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledTimes(2);
    expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/SHA-256 mismatch.*101/),
    );
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('withholds outputs if the final asset refresh fails', async () => {
    config = { ...config, input_files: ['asset.zip'] };
    mocks.paths.mockReturnValue(['asset.zip']);
    mocks.upload.mockResolvedValue({ id: 7 });
    mocks.releaser.listReleaseAssets.mockRejectedValue(new Error('refresh failed'));

    await run();

    expect(mocks.setFailed).toHaveBeenCalledWith('refresh failed');
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it.each(
    [
      [{ id: 7, name: 'other.zip' }],
      [{ id: 7, name: 'asset.zip', state: 'starter' }],
      [{ id: 7, name: 'asset.zip', size: 3 }],
      [
        { id: 7, name: 'asset.zip' },
        { id: 7, name: 'asset.zip' },
      ],
    ].map((listing) => ({ listing })),
  )('does not publish contradictory asset evidence: $listing', async ({ listing }) => {
    config = { ...config, input_files: ['asset.zip'] };
    mocks.paths.mockReturnValue(['asset.zip']);
    mocks.upload.mockResolvedValue({ id: 7, name: 'asset.zip', size: 4 });
    mocks.releaser.listReleaseAssets.mockResolvedValue(listing);
    await run();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringMatching(/asset/i));
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('leaves an existing draft recoverable when an upload fails', async () => {
    config = {
      ...config,
      input_draft: false,
      input_prerelease: true,
      input_files: ['asset.zip'],
    };
    mocks.release.mockResolvedValue({ release: initialRelease, created: false });
    mocks.paths.mockReturnValue(['asset.zip']);
    mocks.upload.mockRejectedValue(new Error('upload failed'));

    await run();

    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.setFailed).toHaveBeenCalledWith('upload failed');
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('finalizes after uploads and outputs only newly uploaded assets without uploader data', async () => {
    config = { ...config, input_files: ['one.zip', 'skipped.zip', 'two.zip'] };
    mocks.paths.mockReturnValue(['one.zip', 'skipped.zip', 'two.zip']);
    mocks.upload
      .mockResolvedValueOnce({ id: 7, name: 'one.zip' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 9, name: 'two.zip' });
    mocks.releaser.listReleaseAssets.mockResolvedValue([
      { id: 1, name: 'existing.zip', uploader: { login: 'someone' } },
      { id: 7, name: 'one.zip', size: 10, label: null, uploader: { login: 'bot' } },
      { id: 9, name: 'two.zip', label: 'Two', extra: { checksum: 'abc' }, uploader: null },
    ]);

    await run();

    expect(mocks.release.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.upload.mock.invocationCallOrder[0],
    );
    expect(mocks.upload.mock.invocationCallOrder[2]).toBeLessThan(
      mocks.finalizeRelease.mock.invocationCallOrder[0],
    );
    expect(mocks.finalizeRelease).toHaveBeenCalledWith(
      config,
      mocks.releaser,
      initialRelease,
      true,
    );
    expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledTimes(2);
    expect(mocks.releaser.listReleaseAssets.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.finalizeRelease.mock.invocationCallOrder[0],
    );
    expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      release_id: finalizedRelease.id,
    });
    expect(mocks.setOutput).toHaveBeenCalledWith('assets', [
      { id: 7, name: 'one.zip', size: 10, label: null },
      { id: 9, name: 'two.zip', label: 'Two', extra: { checksum: 'abc' } },
    ]);
    expect(mocks.setOutput).toHaveBeenCalledWith('url', finalizedRelease.html_url);
    expect(mocks.setOutput).toHaveBeenCalledWith('id', '41');
    expect(mocks.setOutput).toHaveBeenCalledWith('created', 'true');
    expect(mocks.setOutput).toHaveBeenCalledWith('upload_url', finalizedRelease.upload_url);
  });

  it.each([
    ['generated', { input_generate_release_notes: true }, '## Changes\n\n* Fix 🚀\r\n'],
    ['explicit', { input_body: 'local' }, '  API text\n第二行\n'],
    ['appended', { input_append_body: true, input_body: 'new' }, 'old\n\nnew'],
    ['reused', {}, 'existing release notes'],
    ['truncated', { input_body: 'x'.repeat(125001) }, 'x'.repeat(125000)],
    ['empty', { input_body: 'local' }, ''],
    ['null', { input_body: 'local' }, null],
    ['missing', { input_generate_release_notes: true }, undefined],
  ] as const)('outputs the final release body for %s notes', async (kind, inputs, body) => {
    config = { ...config, ...inputs };
    const final = { ...finalizedRelease, body };
    const created = kind !== 'reused' && kind !== 'appended';
    mocks.release.mockResolvedValue({
      release: created ? { ...initialRelease, body: 'before publication' } : final,
      created,
    });
    mocks.finalizeRelease.mockResolvedValue(final);

    await run();

    expect(mocks.setOutput).toHaveBeenCalledWith('body', body ?? '');
  });

  it('outputs an empty asset list and skips refresh when no upload returns an ID', async () => {
    config = { ...config, input_files: ['skipped.zip'] };
    mocks.paths.mockReturnValue(['skipped.zip']);
    mocks.upload.mockResolvedValue(null);

    await run();

    expect(mocks.releaser.listReleaseAssets).not.toHaveBeenCalled();
    expect(mocks.setOutput).toHaveBeenCalledWith('assets', []);
  });

  it('refreshes incomplete listings once and emits final URLs in API order', async () => {
    vi.useFakeTimers();
    config = { ...config, input_files: ['one.zip', 'skipped.zip', 'two.zip'] };
    mocks.paths.mockReturnValue(config.input_files);
    mocks.upload
      .mockResolvedValueOnce({ id: 7, name: 'one.zip', browser_download_url: 'draft-url' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 9, name: 'two.zip' });
    const one = { id: 7, name: 'one.zip', browser_download_url: 'published-url' };
    const two = { id: 9, name: 'two.zip' };
    mocks.releaser.listReleaseAssets
      .mockResolvedValueOnce([{ id: 7, name: 'one.zip' }])
      .mockResolvedValueOnce([two, { ...one, browser_download_url: 'draft-url' }]);
    mocks.finalizeRelease.mockResolvedValue({
      ...finalizedRelease,
      assets: [two, { id: 8, name: 'skipped.zip' }, { ...one, uploader: {} }],
    });

    const result = run();
    await vi.runAllTimersAsync();
    await result;

    expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledTimes(2);
    expect(mocks.setOutput).toHaveBeenCalledWith('assets', [two, one]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
  });

  it.each(['still incomplete', 'unavailable'])(
    'withholds publication and outputs when the refresh is %s',
    async (condition) => {
      vi.useFakeTimers();
      config = { ...config, input_files: ['one.zip', 'two.zip'] };
      mocks.paths.mockReturnValue(config.input_files);
      mocks.upload.mockResolvedValueOnce({ id: 7, name: 'one.zip' }).mockResolvedValueOnce({
        id: 9,
        name: 'two.zip',
      });
      const visible = { id: 7, name: 'one.zip' };
      mocks.releaser.listReleaseAssets.mockResolvedValue([visible, { id: 10, name: 'two.zip' }]);
      if (condition === 'unavailable') {
        mocks.releaser.listReleaseAssets
          .mockResolvedValueOnce([visible])
          .mockRejectedValue(new Error('temporary failure'));
      }

      const result = run();
      await vi.runAllTimersAsync();
      await result;

      expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledTimes(2);
      expect(mocks.setOutput).not.toHaveBeenCalled();
      expect(mocks.finalizeRelease).not.toHaveBeenCalled();
      expect(mocks.setFailed).toHaveBeenCalledWith(
        expect.stringMatching(/missing uploaded asset IDs 9|temporary failure/i),
      );
    },
  );

  it.each([
    ['bar.txt', 'bar.txt', true],
    ['bar.txt', 'bar.txt', false],
  ] as const)(
    'rejects local collisions between %s and %s before release mutation (ordered: %s)',
    async (first, second, ordered) => {
      const dir = await mkdtemp(join(tmpdir(), 'release-collision-'));
      try {
        await mkdir(join(dir, 'other'));
        await writeFile(join(dir, first), 'first');
        await writeFile(join(dir, 'other', second), 'second');
        const { paths } = await vi.importActual<typeof Util>('../src/util');
        mocks.paths.mockImplementation(paths);
        config = {
          ...config,
          input_working_directory: dir,
          input_files: [first, `other/${second}`],
          input_preserve_order: ordered,
        };

        await run();

        expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(/collision|same release asset/i),
        );
        expect(mocks.release).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.finalizeRelease).not.toHaveBeenCalled();
        expect(mocks.setOutput).not.toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('checks every remote match before starting an ordered replacement', async () => {
    config = { ...config, input_files: ['one.zip', 'two.zip'], input_preserve_order: true };
    mocks.paths.mockReturnValue(config.input_files);
    mocks.release.mockResolvedValue({
      release: {
        ...initialRelease,
        assets: [
          { id: 1, name: 'one.zip' },
          { id: 2, name: 'two.zip' },
          { id: 3, name: 'two.zip' },
        ],
      },
      created: false,
    });

    await run();

    expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/ambiguous/i));
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('does not finalize a draft or refresh assets after a replacement conflict', async () => {
    const { upload } = await vi.importActual<typeof Assets>('../src/assets');
    const conflict = Object.assign(new Error('already exists'), {
      status: 422,
      response: { data: { errors: [{ code: 'already_exists' }] } },
    });
    const releaser = {
      getReleaseAsset: vi.fn(),
      listReleaseAssets: vi.fn().mockResolvedValue([{ id: 9, name: 'release.txt' }]),
      deleteReleaseAsset: vi.fn().mockResolvedValue(undefined),
      uploadReleaseAsset: vi.fn().mockRejectedValue(conflict),
    };
    mocks.GitHubReleaser.mockImplementationOnce(function () {
      return releaser;
    });
    mocks.release.mockResolvedValue({
      release: { ...initialRelease, assets: [{ id: 7, name: 'release.txt' }] },
      created: false,
    });
    config = { ...config, input_files: ['__tests__/release.txt'] };
    mocks.paths.mockReturnValue(config.input_files);
    mocks.upload.mockImplementationOnce(upload);

    await run();

    expect(releaser.deleteReleaseAsset).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ asset_id: 7 }),
    );
    expect(releaser.uploadReleaseAsset).toHaveBeenCalledOnce();
    expect(releaser.listReleaseAssets).not.toHaveBeenCalled();
    expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith('already exists');
    expect(mocks.finalizeRelease).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('uploads overlapping ordered paths once each in first-match order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'release-overlap-'));
    try {
      await writeFile(join(dir, 'b.txt'), 'first');
      await writeFile(join(dir, 'a.txt'), 'second');
      const { paths } = await vi.importActual<typeof Util>('../src/util');
      mocks.paths.mockImplementation(paths);
      config = {
        ...config,
        input_working_directory: dir,
        input_files: ['b.txt', '*.txt', 'a.txt'],
        input_preserve_order: true,
      };
      const receipts = [
        { id: 7, name: 'b.txt' },
        { id: 9, name: 'a.txt' },
      ];
      mocks.upload.mockResolvedValueOnce(receipts[0]).mockResolvedValueOnce(receipts[1]);
      mocks.releaser.listReleaseAssets.mockResolvedValue(receipts);
      mocks.finalizeRelease.mockResolvedValue({ ...finalizedRelease, assets: receipts });

      await run();

      expect(mocks.setFailed).not.toHaveBeenCalled();
      expect(mocks.upload.mock.calls.map((call) => call[3])).toEqual([
        join(dir, 'b.txt'),
        join(dir, 'a.txt'),
      ]);
      expect(mocks.releaser.listReleaseAssets).toHaveBeenCalledOnce();
      expect(mocks.setOutput).toHaveBeenCalledWith('assets', receipts);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [new Error('release failed'), 'release failed'],
    ['release failed', 'release failed'],
    [{ message: 'release failed' }, 'release failed'],
    [null, 'Unknown error'],
    [undefined, 'Unknown error'],
  ])('normalizes a thrown value before reporting failure', async (thrown, expected) => {
    mocks.parseConfig.mockImplementation(() => {
      throw thrown;
    });

    await run();

    expect(mocks.setFailed).toHaveBeenCalledWith(expected);
  });
});
