import { getOctokit } from '@actions/github';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitHubReleaser } from '../src/github';
import { upload } from '../src/assets';
import type { Config } from '../src/util';

const config: Config = {
  github_token: 'not-a-real-token',
  github_ref: 'refs/tags/v1',
  github_repository: 'owner/repo',
  input_fail_on_unmatched_files: false,
  input_generate_release_notes: false,
  input_append_body: false,
  input_make_latest: undefined,
};
const name = 'shared.txt';
const url = 'https://uploads.example.invalid/repos/owner/repo/releases/1/assets';
type Snapshot = Array<{ id: number; name: string }>;

// A single release enforces unique names and deletes by ID, not by name. Keep the bytes
// independently of the upload receipts so a lost asset cannot satisfy an assertion.
function releaseStore(seed?: string) {
  let nextId = 1;
  const stored = new Map<number, { name: string; bytes: Buffer }>();
  if (seed !== undefined) stored.set(nextId++, { name, bytes: Buffer.from(seed) });
  const inventory = (): Snapshot => [...stored].map(([id, asset]) => ({ id, name: asset.name }));
  const contents = () => [...stored.values()].map(({ bytes }) => bytes);
  const releaser = new GitHubReleaser(getOctokit(config.github_token));
  const list = vi.spyOn(releaser, 'listReleaseAssets').mockImplementation(async () => inventory());
  const remove = vi
    .spyOn(releaser, 'deleteReleaseAsset')
    .mockImplementation(async ({ asset_id }) => {
      if (!stored.delete(asset_id))
        throw Object.assign(new Error('Asset no longer exists'), { status: 404 });
    });
  const post = vi
    .spyOn(releaser, 'uploadReleaseAsset')
    .mockImplementation(async ({ url, data }) => {
      const filename = new URL(url).searchParams.get('name');
      if (filename !== name) throw new Error(`Unexpected asset name: ${filename}`);
      const bytes = Buffer.from(await new Response(data).arrayBuffer());
      if (inventory().some((asset) => asset.name === filename)) {
        throw { status: 422, response: { data: { errors: [{ code: 'already_exists' }] } } };
      }
      const id = nextId++;
      stored.set(id, { name: filename, bytes });
      return { status: 201, data: { id, name: filename } };
    });
  const write = (path: string, snapshot: Snapshot, overwrite: boolean) =>
    upload({ ...config, input_overwrite_files: overwrite }, releaser, url, path, snapshot, 1);
  return { write, inventory, contents, remove, post, list };
}

describe('writers with the same release asset snapshot', () => {
  let dir: string;
  let a: string;
  let b: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'action-gh-release-writers-'));
    a = join(dir, name);
    b = join(dir, 'second', name);
    await mkdir(join(dir, 'second'));
    await writeFile(a, 'first');
    await writeFile(b, 'other');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(['equal', 'different'])(
    'rejects the stale writer and preserves the first upload with %s bytes',
    async (kind) => {
      const store = releaseStore();
      // Both workers read before either writes. Deliver their POSTs in order; no sleeps or scheduler assumptions.
      const snapshot = store.inventory();
      await store.write(a, snapshot, true);
      await expect(store.write(kind === 'equal' ? a : b, snapshot, true)).rejects.toMatchObject({
        status: 422,
      });
      expect(store.post).toHaveBeenCalledTimes(2);
      expect(store.list).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
      expect(store.contents()).toEqual([Buffer.from('first')]);
    },
  );

  it('does not clobber a peer when overwrite is disabled and the original snapshot was empty', async () => {
    const store = releaseStore();
    const snapshot = store.inventory();
    await store.write(a, snapshot, false);
    await expect(store.write(b, snapshot, false)).rejects.toMatchObject({ status: 422 });
    expect(store.post).toHaveBeenCalledTimes(2);
    expect(store.list).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.contents()).toEqual([Buffer.from('first')]);
  });

  it('skips both writers without changing a visible seed when overwrite is disabled', async () => {
    const store = releaseStore('seed');
    const snapshot = store.inventory();
    await expect(store.write(a, snapshot, false)).resolves.toBeNull();
    await expect(store.write(b, snapshot, false)).resolves.toBeNull();
    expect(store.post).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.contents()).toEqual([Buffer.from('seed')]);
  });

  it('does not delete the new asset when a stale seed ID is already gone', async () => {
    const store = releaseStore('seed');
    const snapshot = store.inventory();
    await store.write(a, snapshot, true);
    await expect(store.write(b, snapshot, true)).rejects.toMatchObject({ status: 404 });
    expect(store.remove.mock.calls.map(([params]) => params.asset_id)).toEqual([1, 1]);
    expect(store.list).not.toHaveBeenCalled();
    expect(store.post).toHaveBeenCalledOnce();
    expect(store.contents()).toEqual([Buffer.from('first')]);
  });
});
