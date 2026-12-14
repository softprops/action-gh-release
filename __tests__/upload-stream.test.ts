import { getOctokit } from '@actions/github';
import { createHash } from 'crypto';
import { once } from 'events';
import { createServer, type Server } from 'http';
import { type AddressInfo } from 'net';
import { mkdtemp, open, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitHubReleaser } from '../src/github';
import { ReplacementGate } from '../src/replacement';
import { upload } from '../src/assets';
import type { Config } from '../src/util';

const openFile = vi.hoisted(() => vi.fn());

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  openFile.mockImplementation(actual.open);
  return { ...actual, open: openFile };
});

type Fixture = {
  name: string;
  path: string;
  size: number;
  digest: string;
  contentType: string;
  bytes?: Buffer;
};

type Receipt = {
  method: string | undefined;
  pathname: string;
  filename: string | null;
  contentLength: string | undefined;
  contentType: string | undefined;
  size: number;
  digest: string;
  chunks: number;
  chunkTypes: string[];
  bytes?: Buffer;
};

const config: Config = {
  github_token: 'not-a-real-token',
  github_ref: 'refs/tags/v1.0.0',
  github_repository: 'owner/repo',
  input_files: [],
  input_fail_on_unmatched_files: false,
  input_generate_release_notes: false,
  input_append_body: false,
  input_make_latest: undefined,
};

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

const expectLastFileHandleClosed = async (): Promise<void> => {
  const result = openFile.mock.results.at(-1);
  expect(result?.type).toBe('return');
  const fileHandle = await result?.value;
  await expect(fileHandle.stat()).rejects.toMatchObject({ code: 'EBADF' });
};

const closeServer = async (server: Server): Promise<void> => {
  server.closeIdleConnections();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
};

const startUploadServer = async (
  responseStatus: (requestIndex: number) => number = () => 201,
): Promise<{ server: Server; uploadUrl: string; receipts: Receipt[] }> => {
  const receipts: Receipt[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    const hash = createHash('sha256');
    const bufferedChunks: Buffer[] = [];
    const chunkTypes: string[] = [];
    let size = 0;
    let chunks = 0;

    for await (const chunk of request) {
      chunkTypes.push(chunk?.constructor?.name || typeof chunk);
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks += 1;
      size += bytes.length;
      hash.update(bytes);
      if (size <= 1024 * 1024) {
        bufferedChunks.push(Buffer.from(bytes));
      }
    }

    receipts.push({
      method: request.method,
      pathname: url.pathname,
      filename: url.searchParams.get('name'),
      contentLength: request.headers['content-length'],
      contentType: request.headers['content-type'],
      size,
      digest: hash.digest('hex'),
      chunks,
      chunkTypes,
      bytes: size <= 1024 * 1024 ? Buffer.concat(bufferedChunks) : undefined,
    });

    const status = responseStatus(receipts.length - 1);
    response.writeHead(status, { 'content-type': 'application/json' });
    const body =
      status === 404
        ? {
            message: 'Not Found',
            documentation_url:
              'https://docs.github.com/rest/releases/assets#update-a-release-asset',
          }
        : { message: 'Validation Failed', errors: [{ code: 'already_exists' }] };
    response.end(
      JSON.stringify(status === 201 ? { id: 123, name: url.searchParams.get('name') } : body),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    uploadUrl: `http://127.0.0.1:${address.port}/repos/owner/repo/releases/1/assets`,
    receipts,
  };
};

describe('release asset upload transport', () => {
  let tempDirectory: string;
  let fixtures: Fixture[];

  beforeAll(async () => {
    tempDirectory = await mkdtemp(join(tmpdir(), 'action-gh-release-upload-'));

    const smallFixtures = [
      {
        name: 'artifact.zip.sha512',
        bytes: Buffer.from(`${'a'.repeat(128)}\n`),
        contentType: 'application/octet-stream',
      },
      {
        name: 'artifact.md5',
        bytes: Buffer.from(`${'b'.repeat(32)}\n`),
        contentType: 'application/octet-stream',
      },
      { name: 'one-byte.txt', bytes: Buffer.from([0x7f]), contentType: 'text/plain' },
      { name: 'empty.bin', bytes: Buffer.alloc(0), contentType: 'application/octet-stream' },
      {
        name: 'binary.bin',
        bytes: Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]),
        contentType: 'application/octet-stream',
      },
    ];

    fixtures = [];
    for (const fixture of smallFixtures) {
      const path = join(tempDirectory, fixture.name);
      await writeFile(path, fixture.bytes);
      fixtures.push({
        ...fixture,
        path,
        size: fixture.bytes.length,
        digest: sha256(fixture.bytes),
      });
    }

    const largePath = join(tempDirectory, 'large.bin');
    const largeHandle = await open(largePath, 'w');
    const largeHash = createHash('sha256');
    const block = Buffer.alloc(64 * 1024);
    for (let index = 0; index < block.length; index += 1) {
      block[index] = index % 251;
    }
    try {
      for (let index = 0; index < 128; index += 1) {
        await largeHandle.write(block);
        largeHash.update(block);
      }
    } finally {
      await largeHandle.close();
    }
    fixtures.push({
      name: 'large.bin',
      path: largePath,
      size: 8 * 1024 * 1024,
      digest: largeHash.digest('hex'),
      contentType: 'application/octet-stream',
    });
  });

  afterAll(async () => {
    await rm(tempDirectory, { recursive: true, force: true });
  });

  it.each([0, 1, 2, 3, 4, 5])(
    'uploads fixture %i through the real Octokit request path',
    async (fixtureIndex) => {
      const fixture = fixtures[fixtureIndex];
      const { server, uploadUrl, receipts } = await startUploadServer();
      const releaser = new GitHubReleaser(getOctokit(config.github_token));
      openFile.mockClear();

      try {
        await expect(upload(config, releaser, uploadUrl, fixture.path, [], 1)).resolves.toEqual({
          id: 123,
          name: fixture.name,
        });

        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          method: 'POST',
          pathname: '/repos/owner/repo/releases/1/assets',
          filename: fixture.name,
          contentLength: String(fixture.size),
          contentType: fixture.contentType,
          size: fixture.size,
          digest: fixture.digest,
        });
        if (fixture.bytes) {
          expect(receipts[0].bytes).toEqual(fixture.bytes);
        }
        expect(new Set(receipts[0].chunkTypes)).toEqual(
          fixture.size === 0 ? new Set() : new Set(['Buffer']),
        );
        if (fixture.size > 1024 * 1024) {
          expect(receipts[0].chunks).toBeGreaterThan(1);
        }
        await expectLastFileHandleClosed();
      } finally {
        await closeServer(server);
      }
    },
  );

  it.each(['ENOENT', 'EACCES'])(
    'keeps the original asset when open fails with %s',
    async (code) => {
      const file = fixtures[0];
      const releaser = new GitHubReleaser(getOctokit(config.github_token));
      const remove = vi.spyOn(releaser, 'deleteReleaseAsset').mockResolvedValue(undefined);
      openFile.mockRejectedValueOnce(Object.assign(new Error('open failed'), { code }));
      await expect(
        upload(
          config,
          releaser,
          'https://example.invalid',
          file.path,
          [{ id: 9, name: file.name }],
          1,
        ),
      ).rejects.toMatchObject({ code });
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5, Number.NaN])('rejects an invalid replacement ID %s', async (id) => {
    const file = fixtures[0];
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const remove = vi.spyOn(releaser, 'deleteReleaseAsset').mockRejectedValue(new Error('deleted'));
    await expect(
      upload(config, releaser, 'https://example.invalid', file.path, [{ id, name: file.name }], 1),
    ).rejects.toThrow('Invalid release asset ID');
    expect(remove).not.toHaveBeenCalled();
  });

  it('closes the prepared handle and never posts when deletion fails', async () => {
    const file = fixtures[0];
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const failure = Object.assign(new Error('denied'), { status: 403 });
    vi.spyOn(releaser, 'deleteReleaseAsset').mockRejectedValue(failure);
    const post = vi.spyOn(releaser, 'uploadReleaseAsset');
    openFile.mockClear();
    await expect(
      upload(
        config,
        releaser,
        'https://example.invalid',
        file.path,
        [{ id: 9, name: file.name }],
        1,
      ),
    ).rejects.toBe(failure);
    expect(post).not.toHaveBeenCalled();
    await expectLastFileHandleClosed();
  });

  it('propagates a failed replacement POST and closes the handle after deletion', async () => {
    const file = fixtures[0];
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const remove = vi.spyOn(releaser, 'deleteReleaseAsset').mockResolvedValue(undefined);
    const { server, uploadUrl, receipts } = await startUploadServer(() => 500);
    try {
      await expect(
        upload(config, releaser, uploadUrl, file.path, [{ id: 9, name: file.name }], 1),
      ).rejects.toMatchObject({ status: 500 });
      expect(remove).toHaveBeenCalledExactlyOnceWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 1,
        asset_id: 9,
      });
      expect(receipts.map((receipt) => receipt.digest)).toEqual([file.digest]);
      await expectLastFileHandleClosed();
    } finally {
      await closeServer(server);
    }
  });

  it('closes the file without replaying a mid-stream disconnect', async () => {
    const file = fixtures[5];
    const requests: number[] = [];
    const server = createServer((request) => {
      request.once('data', (chunk) => {
        requests.push(chunk.length);
        request.socket.destroy();
      });
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/assets`;
      const releaser = new GitHubReleaser(getOctokit(config.github_token));
      await expect(upload(config, releaser, url, file.path, [], 1)).rejects.toMatchObject({
        status: 500,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toBeLessThan(file.size);
      await expectLastFileHandleClosed();
    } finally {
      await closeServer(server);
    }
  });

  it('closes the file handle when the request fails', async () => {
    const fixture = fixtures[0];
    const { server, uploadUrl } = await startUploadServer(() => 500);
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    openFile.mockClear();

    try {
      await expect(upload(config, releaser, uploadUrl, fixture.path, [], 1)).rejects.toThrow(
        'Validation Failed',
      );
      await expectLastFileHandleClosed();
    } finally {
      await closeServer(server);
    }
  });

  it.each(['verified', 'unavailable', 'mismatch', 'incomplete'])(
    'checks the submitted stream against a %s receipt',
    async (kind) => {
      const file = fixtures[5];
      const releaser = new GitHubReleaser(getOctokit(config.github_token));
      const post = vi.spyOn(releaser, 'uploadReleaseAsset').mockImplementation(async ({ data }) => {
        if (kind !== 'incomplete') {
          if (Buffer.isBuffer(data)) throw new Error('Large upload must stream');
          const reader = data.getReader();
          const hash = createHash('sha256');
          let reads = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            expect(value).toBeInstanceOf(Uint8Array);
            hash.update(value);
            reads++;
          }
          expect(reads).toBeGreaterThan(1);
          expect(hash.digest('hex')).toBe(file.digest);
        }
        const digest =
          kind === 'unavailable'
            ? null
            : `sha256:${kind === 'mismatch' ? '0'.repeat(64) : file.digest}`;
        return { status: 201, data: { id: 123, name: file.name, digest } };
      });
      const pending = upload(config, releaser, 'https://example.invalid', file.path, [], 1);
      if (kind === 'incomplete') await expect(pending).rejects.toThrow('Incomplete upload');
      else if (kind === 'mismatch') await expect(pending).rejects.toThrow('SHA-256 mismatch');
      else await expect(pending).resolves.toMatchObject({ id: 123 });
      expect(post).toHaveBeenCalledOnce();
      await expectLastFileHandleClosed();
    },
  );

  it.each([1, 2, null])(
    'does not scan or delete after a conflict (matching label on page %s)',
    async (matchPage) => {
      const fixture = fixtures[0];
      const pages: number[] = [];
      const deleted: string[] = [];
      const server = createServer((request, response) => {
        const url = new URL(request.url!, `http://${request.headers.host}`);
        if (request.method === 'DELETE') {
          deleted.push(url.pathname);
          response.writeHead(204).end();
          return;
        }
        const page = Number(url.searchParams.get('page') ?? 1);
        pages.push(page);
        if (page < 3) {
          url.searchParams.set('page', String(page + 1));
          response.setHeader('Link', `<${url}>; rel="next"`);
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify([
            { id: page, name: `other-${page}`, label: page === matchPage ? fixture.name : null },
          ]),
        );
      });
      const uploads = await startUploadServer((index) => (index === 0 ? 422 : 201));
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const releaser = new GitHubReleaser(getOctokit(config.github_token, { baseUrl }));
        const result = upload(config, releaser, uploads.uploadUrl, fixture.path, [], 1);
        await expect(result).rejects.toMatchObject({ status: 422 });
        expect(uploads.receipts.map(({ digest }) => digest)).toEqual([fixture.digest]);
        expect(deleted).toEqual([]);
        expect(pages).toEqual([]);
        const inventory = await releaser.listReleaseAssets({
          owner: 'owner',
          repo: 'repo',
          release_id: 1,
        });
        expect(inventory.map(({ id }) => id)).toEqual([1, 2, 3]);
        expect(pages).toEqual([1, 2, 3]);
      } finally {
        await Promise.all([closeServer(server), closeServer(uploads.server)]);
      }
    },
  );

  it('closes the original body without reopening after an already-exists response', async () => {
    const fixture = fixtures[0];
    const { server, uploadUrl, receipts } = await startUploadServer((index) =>
      index === 0 ? 422 : 201,
    );
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const list = vi
      .spyOn(releaser, 'listReleaseAssets')
      .mockResolvedValue([{ id: 9, name: fixture.name }]);
    const deleteReleaseAsset = vi
      .spyOn(releaser, 'deleteReleaseAsset')
      .mockResolvedValue(undefined);
    openFile.mockClear();

    try {
      await expect(upload(config, releaser, uploadUrl, fixture.path, [], 1)).rejects.toMatchObject({
        status: 422,
      });
      expect(receipts.map(({ size }) => size)).toEqual([fixture.size]);
      expect(receipts.map(({ digest }) => digest)).toEqual([fixture.digest]);
      expect(openFile).toHaveBeenCalledOnce();
      expect(list).not.toHaveBeenCalled();
      expect(deleteReleaseAsset).not.toHaveBeenCalled();
      await expectLastFileHandleClosed();
    } finally {
      await closeServer(server);
    }
  });

  it('rejects a replacement POST 404 even if the deleted ID is still listed', async () => {
    const fixture = fixtures[0];
    const { server, uploadUrl, receipts } = await startUploadServer(() => 404);
    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const previous = {
      id: 9,
      name: fixture.name,
      size: fixture.size,
      digest: `sha256:${'0'.repeat(64)}`,
    };
    const list = vi.spyOn(releaser, 'listReleaseAssets').mockResolvedValue([previous]);
    const remove = vi.spyOn(releaser, 'deleteReleaseAsset').mockResolvedValue(undefined);

    try {
      await expect(
        upload(config, releaser, uploadUrl, fixture.path, [previous], 1),
      ).rejects.toMatchObject({
        status: 404,
      });
      expect(list).not.toHaveBeenCalled();
      expect(receipts.map(({ method }) => method)).toEqual(['POST']);
      expect(remove).toHaveBeenCalledExactlyOnceWith({
        owner: 'owner',
        repo: 'repo',
        release_id: 1,
        asset_id: 9,
      });
      await expectLastFileHandleClosed();
    } finally {
      await closeServer(server);
    }
  });

  it.each([404, 422])(
    'does not repeat deletion after a replacement POST returns %i',
    async (status) => {
      const fixture = fixtures[0];
      const { server, uploadUrl, receipts } = await startUploadServer((index) =>
        index === 0 ? status : 201,
      );
      const releaser = new GitHubReleaser(getOctokit(config.github_token));
      // A later conflict can belong to a different writer. Its asset is not ours to delete.
      const list = vi
        .spyOn(releaser, 'listReleaseAssets')
        .mockResolvedValue([{ id: 10, name: fixture.name }]);
      const remove = vi.spyOn(releaser, 'deleteReleaseAsset').mockResolvedValue(undefined);

      try {
        await expect(
          upload(config, releaser, uploadUrl, fixture.path, [{ id: 9, name: fixture.name }], 1),
        ).rejects.toMatchObject({
          status,
        });
        expect(list).not.toHaveBeenCalled();
        expect(receipts.map(({ method }) => method)).toEqual(['POST']);
        await expectLastFileHandleClosed();
        expect(remove.mock.calls.map(([asset]) => asset.asset_id)).toEqual([9]);
      } finally {
        await closeServer(server);
      }
    },
  );

  it('repairs a normalized label only on the uploaded ID found on a later page', async () => {
    const asset = { id: 31, name: 'default.config' };
    const patches: string[] = [];
    const pages: number[] = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, `http://${req.headers.host}`);
      for await (const _chunk of req) {
        // Drain the upload or PATCH body before replying.
      }
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        res.writeHead(201).end(JSON.stringify(asset));
      } else if (req.method === 'PATCH') {
        patches.push(url.pathname);
        if (patches.length === 1) res.writeHead(404).end('{"message":"not visible"}');
        else res.end(JSON.stringify({ ...asset, label: '.config' }));
      } else {
        const page = Number(url.searchParams.get('page') ?? 1);
        pages.push(page);
        if (page < 3) {
          url.searchParams.set('page', String(page + 1));
          res.setHeader('Link', `<${url}>; rel="next"`);
        }
        res.end(JSON.stringify([page === 2 ? asset : { ...asset, id: 32, label: '.config' }]));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const gate = new ReplacementGate();
      const api = new GitHubReleaser(getOctokit(config.github_token, { baseUrl }), gate);
      const result = await upload(
        config,
        api,
        `${baseUrl}/assets`,
        '.config',
        [],
        1,
        undefined,
        async () => Buffer.from('config'),
      );
      expect(result).toEqual({ ...asset, label: '.config' });
      expect(patches).toEqual(Array(2).fill('/repos/owner/repo/releases/assets/31'));
      expect(pages).toEqual([1, 2]);
      expect(gate.closed).toBe(false);
    } finally {
      await closeServer(server);
    }
  });

  it('admits a release-scoped fallback after a GitHub 404 without closing the replacement gate', async () => {
    const requests: Array<{
      method: string | undefined;
      pathname: string;
      authorization: string | undefined;
    }> = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      requests.push({
        method: request.method,
        pathname: url.pathname,
        authorization: request.headers.authorization,
      });

      if (url.pathname === '/repos/owner/repo/releases/assets/9') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ message: 'page not found' }));
        return;
      }
      if (url.pathname === '/repos/owner/repo/releases/1/assets/9') {
        response.writeHead(204);
        response.end();
        return;
      }

      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: 'unexpected route' }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const gate = new ReplacementGate();
    gate.authorize(config.github_repository, 1, [9]);
    const releaser = new GitHubReleaser(
      getOctokit(config.github_token, {
        baseUrl: `http://127.0.0.1:${address.port}`,
      }),
      gate,
    );

    try {
      await expect(
        releaser.deleteReleaseAsset({
          owner: 'owner',
          repo: 'repo',
          release_id: 1,
          asset_id: 9,
        }),
      ).resolves.toBeUndefined();
      expect(gate.closed).toBe(false);
      expect(requests).toEqual([
        {
          method: 'DELETE',
          pathname: '/repos/owner/repo/releases/assets/9',
          authorization: 'token not-a-real-token',
        },
        {
          method: 'DELETE',
          pathname: '/repos/owner/repo/releases/1/assets/9',
          authorization: 'token not-a-real-token',
        },
      ]);
    } finally {
      await closeServer(server);
    }
  });
});
