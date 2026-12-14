import { getOctokit } from '@actions/github';
import { GitHubReleaser } from '../src/github';
import { uploadQueue } from '../src/upload-queue';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { ReplacementGate } from '../src/replacement';

const target = (asset_id: number) => ({ owner: 'owner', repo: 'repo', release_id: 71, asset_id });
const plan = () => {
  const gate = new ReplacementGate();
  gate.authorize('owner/repo', 71, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  return gate;
};

describe('replacement authorization', () => {
  it.each([{ repo: 'other' }, { owner: 'other' }, { release_id: 72 }, { asset_id: 10 }])(
    'rejects a changed target %j before sending',
    async (change) => {
      const gate = plan(),
        send = vi.fn();
      await expect(gate.remove({ ...target(1), ...change }, send)).rejects.toThrow(/unplanned/);
      expect(send).not.toHaveBeenCalled();
    },
  );
  it('does not reauthorize an old ID after a successful replacement', async () => {
    const gate = plan(),
      send = vi.fn().mockResolvedValue(undefined);
    await gate.remove(target(1), send);
    gate.received(1, true);
    await expect(gate.remove(target(1), send)).rejects.toThrow(/unplanned/);
    expect(send).toHaveBeenCalledOnce();
  });
  it('holds unconfirmed uploads against the exposure limit', async () => {
    const gate = plan(),
      send = vi.fn().mockResolvedValue(undefined);
    for (let i = 1; i <= 8; i++) {
      await gate.remove(target(i), send);
      gate.received(i, false);
    }
    await expect(gate.remove(target(9), send)).rejects.toThrow(/unplanned/);
    expect(send).toHaveBeenCalledTimes(8);
  });
  it('a closed gate blocks a queued fallback before dispatch while preserving the response body', async () => {
    const gate = plan();
    const calls: string[] = [];
    const server = createServer((req, res) => {
      calls.push(req.method!);
      res.writeHead(429, { 'retry-after': '120' });
      res.flushHeaders();
      finish.promise.then(() => res.end('slow error'));
    });
    const finish = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/assets/1`;
      const fallback = gate.request('fallback');
      const response = await gate.request('upload').fetch(url, { method: 'POST' });
      await expect(fallback.fetch(url, { method: 'DELETE' })).rejects.toThrow(/suspended/);
      finish.resolve();
      expect(await response.text()).toBe('slow error');
      expect(calls).toEqual(['POST']);
    } finally {
      finish.resolve();
      server.close();
      server.closeAllConnections();
    }
  });
  it('drains a late 404 without sending a fallback or masking the throttled DELETE body', async () => {
    const gate = plan();
    const probe = Promise.withResolvers<void>();
    const body = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    const routes: string[] = [];
    const server = createServer(async (req, res) => {
      routes.push(req.url!);
      if (req.url === '/repos/owner/repo/releases/assets/1') {
        await probe.promise;
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"not found"}');
      } else if (req.url === '/repos/owner/repo/releases/assets/2') {
        res.writeHead(403, { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' });
        res.flushHeaders();
        await body.promise;
        res.end('{"message":"quota exhausted"}');
      } else {
        res.writeHead(204).end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const api = new GitHubReleaser(getOctokit('fixture', { baseUrl }), gate);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = uploadQueue(
      ['1', '2'],
      new Map(),
      false,
      async (path) => {
        try {
          await api.deleteReleaseAsset(target(Number(path)));
        } finally {
          if (path === '1') drained.resolve();
        }
      },
      undefined,
      gate,
    ).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(gate.closed).toBe(true));
      probe.resolve();
      await drained.promise;
      body.resolve();
      expect(await result).toMatchObject({
        status: 403,
        message: expect.stringContaining('quota exhausted'),
      });
      expect(routes.sort()).toEqual([
        '/repos/owner/repo/releases/assets/1',
        '/repos/owner/repo/releases/assets/2',
      ]);
      gate.warnUnresolved();
      expect(warning).not.toHaveBeenCalled();
    } finally {
      probe.resolve();
      body.resolve();
      await result;
      warning.mockRestore();
      server.close();
      server.closeAllConnections();
    }
  });

  it.each(['disconnect', 'timeout'])(
    'keeps a DELETE %s unresolved without retry or fallback',
    async (failure) => {
      const gate = plan();
      const calls: string[] = [];
      const server = createServer((req, res) => {
        calls.push(req.url!);
        if (failure === 'disconnect') res.destroy();
        else res.writeHead(408).end();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const api = new GitHubReleaser(getOctokit('fixture', { baseUrl }), gate);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(api.deleteReleaseAsset(target(2))).rejects.toThrow();
        await expect(api.deleteReleaseAsset(target(3))).rejects.toThrow(/suspended/);
        expect(calls).toEqual(['/repos/owner/repo/releases/assets/2']);
        gate.warnUnresolved();
        expect(warning).toHaveBeenCalledWith(
          expect.stringMatching(/71.*2 \(delete unconfirmed\).*rerunning/),
        );
      } finally {
        warning.mockRestore();
        server.close();
        server.closeAllConnections();
      }
    },
  );

  it('marks a lost DELETE response uncertain and refuses more work', async () => {
    const gate = plan(),
      send = vi.fn().mockRejectedValue(new Error('lost response'));
    await expect(gate.remove(target(2), send)).rejects.toThrow('lost response');
    await expect(gate.remove(target(3), send)).rejects.toThrow(/suspended/);
    expect(send).toHaveBeenCalledOnce();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      gate.warnUnresolved();
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/71.*2 \(delete unconfirmed\).*rerunning/),
      );
    } finally {
      warning.mockRestore();
    }
  });
});
