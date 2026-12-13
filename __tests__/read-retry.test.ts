import { getOctokit } from '@actions/github';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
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
