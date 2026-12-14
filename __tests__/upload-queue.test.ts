import { getOctokit } from '@actions/github';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { upload } from '../src/assets';
import { GitHubReleaser } from '../src/github';
import { uploadQueue } from '../src/upload-queue';
import { parseConfig, paths } from '../src/util';

const config = parseConfig({ GITHUB_REPOSITORY: 'owner/repo', INPUT_TOKEN: 'fixture' });

describe('upload queue', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'release-queue-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('admits sidecars behind blocked streams and drains both queues before rejecting', async () => {
    const large = Array.from({ length: 20 }, (_, i) => `${i}.bin`);
    const names = [...large, 'checksum', 'metadata'];
    const stream = Promise.withResolvers<void>();
    const small = Promise.withResolvers<void>();
    const started: string[] = [];
    const done = vi.fn();
    const result = uploadQueue(
      names,
      new Map([
        ['checksum', 20],
        ['metadata', 12],
      ]),
      false,
      async (path, read) => {
        started.push(path);
        if (read) await small.promise;
        else await stream.promise;
      },
      Promise.resolve(16),
    ).catch(done);
    await Promise.resolve();
    expect(started).toContain('checksum');
    expect(started).toContain('0.bin');
    const count = started.length;
    small.reject(new Error('limited'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    stream.resolve();
    await result;
    expect(done).toHaveBeenCalledWith(new Error('limited'));
    expect(started).toHaveLength(count);
    expect(count).toBeLessThan(names.length);
  });

  it('lends the sidecar slot to a stream before the other streams finish', async () => {
    const names = [...Array.from({ length: 8 }, (_, i) => `binary-${i}`), 'sum'];
    const blocked = Promise.withResolvers<void>();
    const started: string[] = [];
    const result = uploadQueue(
      names,
      new Map([['sum', 2]]),
      false,
      async (name) => {
        started.push(name);
        if (name !== 'sum') await blocked.promise;
      },
      Promise.resolve(8),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toContain('sum');
    expect(started).toContain('binary-7');
    blocked.resolve();
    await result;
  });

  it.each([429, 422])(
    'holds destructive capacity through a failed replacement POST (HTTP %i)',
    async (status) => {
      const api = new GitHubReleaser(getOctokit('fixture'));
      const files = Array.from({ length: 24 }, (_, i) => join(dir, `${i}.txt`));
      await Promise.all(files.map((file) => writeFile(file, 'original')));
      const sizes = new Map(files.map((path) => [path, 8]));
      const assets = files.map((_, i) => ({ id: i + 1, name: `${i}.txt` }));
      const deleted = new Set<number>();
      const list = vi.spyOn(api, 'listReleaseAssets').mockResolvedValue(assets);
      const remove = vi
        .spyOn(api, 'deleteReleaseAsset')
        .mockImplementation(async ({ asset_id }) => {
          deleted.add(asset_id);
        });
      const pending = Promise.withResolvers<never>();
      const ready = Promise.withResolvers<void>();
      let posted = 0;
      vi.spyOn(api, 'uploadReleaseAsset').mockImplementation(async ({ url }) => {
        const id = 1 + Number.parseInt(new URL(url).searchParams.get('name')!, 10);
        expect(deleted.has(id)).toBe(true);
        if (++posted === 8) ready.resolve();
        return pending.promise;
      });
      const result = uploadQueue(
        files,
        sizes,
        false,
        async (file, read) => {
          await upload(config, api, 'https://example.invalid', file, assets, 1, undefined, read);
        },
        Promise.resolve(24),
      );
      await Promise.race([ready.promise, result]);
      const failure =
        status === 422
          ? { status, response: { data: { errors: [{ code: 'already_exists' }] } } }
          : Object.assign(new Error('throttled'), { status });
      pending.reject(failure);
      await expect(result).rejects.toBe(failure);
      expect(list).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledTimes(8);
      expect(deleted.size).toBe(8);
      expect(posted).toBe(8);
    },
  );

  it('does not convert a snapshot upload conflict into a destructive replacement', async () => {
    const file = join(dir, 'shared.txt');
    await writeFile(file, 'ours');
    const api = new GitHubReleaser(getOctokit('fixture'));
    const list = vi
      .spyOn(api, 'listReleaseAssets')
      .mockResolvedValue([{ id: 9, name: 'shared.txt' }]);
    const remove = vi.spyOn(api, 'deleteReleaseAsset').mockResolvedValue(undefined);
    const conflict = { status: 422, response: { data: { errors: [{ code: 'already_exists' }] } } };
    const post = vi.spyOn(api, 'uploadReleaseAsset').mockRejectedValue(conflict);
    await expect(
      uploadQueue([file], new Map([[file, 4]]), false, async (path, read) => {
        await upload(config, api, 'https://example.invalid', path, [], 1, undefined, read);
      }),
    ).rejects.toBe(conflict);
    expect(post).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps original order across size classes when ordered', async () => {
    const seen: string[] = [];
    let active = 0;
    await uploadQueue(['a', 'b', 'c'], new Map([['b', 1]]), true, async (path) => {
      expect(++active).toBe(1);
      await Promise.resolve();
      seen.push(path);
      active--;
    });
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it.each([0, 1, 16384])(
    'snapshots %i bytes before deleting and posts exactly those bytes',
    async (size) => {
      const name = 'proof.bin';
      const file = join(dir, name);
      const bytes = Buffer.alloc(size, 0xff);
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      await writeFile(file, bytes);
      const sizes = new Map<string, number>();
      const files = paths([name, '*.bin'], dir, sizes);
      const received: Buffer[] = [];
      const lengths: string[] = [];
      const server = createServer(async (req, res) => {
        lengths.push(String(req.headers['content-length']));
        for await (const chunk of req) received.push(chunk);
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ id: 8, name, digest }));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const api = new GitHubReleaser(getOctokit('fixture'));
        const remove = vi
          .spyOn(api, 'deleteReleaseAsset')
          .mockImplementation(async () => writeFile(file, 'changed'));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/assets`;
        await uploadQueue(files, sizes, false, async (path, read) => {
          await expect(
            upload(config, api, url, path, [{ id: 7, name }], 1, undefined, read),
          ).resolves.toEqual({ id: 8, name, digest });
        });
        expect(remove).toHaveBeenCalledOnce();
        expect(lengths).toEqual([String(size)]);
        expect(Buffer.concat(received)).toEqual(bytes);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  it('does not delete if the source has grown past the snapshot bound', async () => {
    const path = join(dir, 'a.txt');
    await writeFile(path, Buffer.alloc(16385));
    const api = new GitHubReleaser(getOctokit('fixture'));
    const remove = vi.spyOn(api, 'deleteReleaseAsset').mockRejectedValue(new Error('deleted'));
    await expect(
      uploadQueue([path], new Map([[path, 1]]), false, async (file, read) => {
        await upload(
          config,
          api,
          'https://example.invalid',
          file,
          [{ name: 'a.txt', id: 7 }],
          1,
          undefined,
          read,
        );
      }),
    ).rejects.toThrow('changed during preparation');
    expect(remove).not.toHaveBeenCalled();
  });
});
