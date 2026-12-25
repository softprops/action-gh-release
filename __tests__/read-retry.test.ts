import { getOctokit } from '@actions/github';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { GitHubReleaser } from '../src/github';

it.each([
  [401, {}, 1],
  [403, {}, 1],
  [404, {}, 1],
  [422, {}, 1],
  [429, { 'retry-after': '120' }, 1],
  [403, { 'x-ratelimit-remaining': '0' }, 1],
  [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '4102444800' }, 1],
  [429, {}, 1],
  [429, { 'retry-after': 'invalid' }, 1],
  [403, { 'x-ratelimit-remaining': '0', 'retry-after': '1' }, 2],
  [429, { 'retry-after': '1' }, 2],
  [502, {}, 2],
  [503, {}, 3],
] as const)('handles GET %i with %j in %i attempts', async (status, headers, attempts) => {
  const times: number[] = [];
  const server = createServer((req, res) => {
    times.push(performance.now());
    const fail = times.length === 1 || status === 503;
    res.writeHead(fail ? status : 200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(fail ? { message: 'fixture' } : { id: 17 }));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = new GitHubReleaser(getOctokit('fixture', { baseUrl }));
    const result = client.getReleaseByTag({ owner: 'o', repo: 'r', tag: 'v' });
    if (attempts === 2) await expect(result).resolves.toMatchObject({ data: { id: 17 } });
    else await expect(result).rejects.toMatchObject({ status });
    expect(times).toHaveLength(attempts);
    if (attempts === 2 && status !== 502) expect(times[1] - times[0]).toBeGreaterThanOrEqual(990);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Replies in order and repeats the last reply.
async function withReplies(
  replies: Array<{ status: number; headers?: Record<string, string>; data?: unknown }>,
  use: (client: GitHubReleaser, calls: string[], baseUrl: string) => Promise<void>,
) {
  const calls: string[] = [];
  let baseUrl = '';
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/graphql') return void res.writeHead(404).end();
    calls.push(`${req.method} ${req.url}`);
    const { status, headers, data } = replies[Math.min(calls.length, replies.length) - 1];
    const link = headers?.link?.replace('BASE', baseUrl);
    res.writeHead(status, {
      'content-type': 'application/json',
      ...headers,
      ...(link && { link }),
    });
    res.end(JSON.stringify(data ?? { message: 'fixture' }));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await use(new GitHubReleaser(getOctokit('fixture', { baseUrl })), calls, baseUrl);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('release note generation', () => {
  const params = { owner: 'o', repo: 'r', tag_name: 'v', target_commitish: undefined };
  const notes = { status: 200, data: { name: 'v', body: 'notes' } };

  it.each([
    ['a healthy response', [notes], 1],
    ['a transient failure', [{ status: 502 }, notes], 2],
  ])('returns notes after %s', async (_, replies, count) => {
    await withReplies(replies, async (client, calls) => {
      await expect(client.getReleaseNotes(params)).resolves.toMatchObject({ data: notes.data });
      expect(calls).toEqual(Array(count).fill('POST /repos/o/r/releases/generate-notes'));
    });
  });

  it.each([
    [404, 1],
    [422, 1],
    [429, 1],
    [503, 3],
  ])('reports HTTP %i after %i attempts', async (status, count) => {
    await withReplies([{ status }], async (client, calls) => {
      await expect(client.getReleaseNotes(params)).rejects.toMatchObject({
        message: expect.stringMatching(/^Failed to generate release notes for v: fixture/),
        status,
      });
      expect(calls).toHaveLength(count);
    });
  });
});

describe('REST release listing without GraphQL', () => {
  const params = { owner: 'o', repo: 'r', tag: 'v' };
  const first = 'GET /repos/o/r/releases?per_page=100';
  const second = `${first}&page=2`;
  const one = {
    status: 200,
    headers: { link: `<BASE${second.slice(4)}>; rel="next"` },
    data: [{ id: 1 }],
  };
  const two = { status: 200, data: [{ id: 2 }] };

  it.each([
    ['no page', [one, two], [first, second]],
    ['the first page', [{ status: 502 }, one, two], [first, first, second]],
    ['the second page', [one, { status: 502 }, two], [first, second, second]],
  ])('yields each page once when %s fails', async (_, replies, expected) => {
    await withReplies(replies, async (client, calls) => {
      const pages: unknown[] = [];
      for await (const { data } of client.releaseCandidatePages(params)) pages.push(data);
      expect(pages).toEqual([one.data, two.data]);
      expect(calls).toEqual(expected);
    });
  });

  it.each([
    [404, 1],
    [503, 3],
  ])('fails rather than truncate the listing after HTTP %i', async (status, count) => {
    await withReplies([one, { status }], async (client, calls) => {
      const pages: unknown[] = [];
      const read = async () => {
        for await (const { data } of client.releaseCandidatePages(params)) pages.push(data);
      };
      await expect(read()).rejects.toMatchObject({ status });
      expect(pages).toEqual([one.data]);
      expect(calls).toEqual([first, ...Array(count).fill(second)]);
    });
  });
});
