import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Toolkit from '@actions/github';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../src/run';

const core = vi.hoisted(() => ({ setFailed: vi.fn(), setOutput: vi.fn(), warning: vi.fn() }));
vi.mock('@actions/core', () => core);
// The toolkit reads its base URL when it is loaded, before the fixture has a port.
const api = vi.hoisted(() => ({ baseUrl: '' }));
vi.mock('@actions/github', async (importOriginal) => {
  const actual = await importOriginal<typeof Toolkit>();
  return { ...actual, getOctokit: (token: string) => actual.getOctokit(token, api) };
});

type Asset = { id: number; name: string; size: number };
const base = '/repos/owner/repo/releases';

let dir: string;
let server: Server;
let live: Map<number, Asset>;
let calls: string[];
let nextId: number;
// Original assets deleted but not yet confirmed by a read of their replacement.
let unverified: Set<number>;
let peak: number;
let mode: 'github' | 'proxied-github' | 'gitea' | 'listing-only';
// Overrides reads by ID. Undefined keeps the normal response.
let readById: ((asset: Asset) => { status: number; data?: unknown } | undefined) | undefined;

const count = (prefix: string) => calls.filter((call) => call.startsWith(prefix)).length;
const list = `GET ${base}/71/assets?`;
const byId = `GET ${base}/assets/`;
const scopedById = `GET ${base}/71/assets/`;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'replacement-verify-'));
  calls = [];
  live = new Map();
  unverified = new Set();
  peak = 0;
  nextId = 1000;
  readById = undefined;
  mode = 'github';
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://fixture');
    calls.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = (status: number, data: unknown = { message: 'fixture' }) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(mode === 'github' && { 'x-github-request-id': 'fixture' }),
      });
      res.end(status === 204 ? undefined : JSON.stringify(data));
    };
    if (req.method === 'GET' && url.pathname === `${base}/tags/v1`) {
      const origin = `http://${req.headers.host}`;
      return reply(200, {
        id: 71,
        tag_name: 'v1',
        name: 'v1',
        body: '',
        draft: false,
        prerelease: false,
        target_commitish: 'main',
        html_url: `${origin}/release`,
        upload_url: `${origin}${base}/71/assets{?name,label}`,
        assets: [...live.values()],
      });
    }
    if (url.pathname === `${base}/71/assets`) {
      if (req.method === 'GET') {
        unverified.clear();
        return reply(200, [...live.values()]);
      }
      const name = url.searchParams.get('name')!;
      const asset = { id: nextId++, name, size: Buffer.concat(chunks).length };
      live.set(asset.id, asset);
      return reply(201, asset);
    }
    const [, scope, id] = url.pathname.match(/\/releases\/(71\/)?assets\/(\d+)$/) ?? [];
    const asset = live.get(Number(id));
    if (!asset || (mode === 'gitea') !== !!scope) return reply(404);
    if (req.method === 'DELETE') {
      live.delete(asset.id);
      unverified.add(Number.parseInt(asset.name, 10));
      peak = Math.max(peak, unverified.size);
      return reply(204);
    }
    if (mode === 'listing-only') return reply(404);
    const override = readById?.(asset);
    if (override) return reply(override.status, override.data);
    unverified.delete(Number.parseInt(asset.name, 10));
    return reply(200, asset);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  api.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.clearAllMocks();
  vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
  vi.stubEnv('GITHUB_REF', 'refs/tags/v1');
  vi.stubEnv('INPUT_TOKEN', 'fixture');
  vi.stubEnv('INPUT_FILES', '*.txt');
  vi.stubEnv('INPUT_WORKING_DIRECTORY', dir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

async function replace(files: number) {
  if (!live.size) {
    for (let i = 0; i < files; i++) {
      await writeFile(join(dir, `${i}.txt`), `new ${i}`);
      live.set(i + 1, { id: i + 1, name: `${i}.txt`, size: 1 });
    }
  }
  calls.length = 0;
  await run();
}

// A proxy that drops GitHub's request ID hides the provider until a read succeeds.
it.each([
  ['github', byId, scopedById, 0],
  ['proxied-github', byId, scopedById, 8],
  ['gitea', scopedById, byId, 0],
] as const)(
  'verifies each replacement by ID and lists the inventory once on %s',
  async (provider, supported, unsupported, misses) => {
    mode = provider;
    // The second run replaces the assets of the first.
    for (let attempt = 0; attempt < 2; attempt++) {
      await replace(20);
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(count('POST')).toBe(20);
      expect(count(supported)).toBe(20);
      expect(count(unsupported)).toBeLessThanOrEqual(misses);
      expect(count(list)).toBe(1);
      expect(calls.at(-1)).toMatch(/assets\?per_page=100$/);
      expect(live.size).toBe(20);
      expect([...live.keys()].every((id) => id >= 1000 + attempt * 20)).toBe(true);
      expect(peak).toBeLessThanOrEqual(8);
    }
  },
);

it('uses only the final listing when all replacements fit in the limit', async () => {
  await replace(8);
  expect(core.setFailed).not.toHaveBeenCalled();
  expect(count(byId) + count(scopedById)).toBe(0);
  expect(count(list)).toBe(1);
});

it('falls back to the listing when the server cannot read one asset', async () => {
  mode = 'listing-only';
  await replace(12);
  expect(core.setFailed).not.toHaveBeenCalled();
  expect(count(list)).toBe(13);
  expect(peak).toBeLessThanOrEqual(8);
});

it('retries a transient failure and falls back when a new asset is not visible by ID', async () => {
  const seen = new Set<number>();
  readById = ({ id, name }) => {
    if (seen.has(id)) return undefined;
    seen.add(id);
    return name === '0.txt' ? { status: 502 } : name === '1.txt' ? { status: 404 } : undefined;
  };
  await replace(12);
  expect(core.setFailed).not.toHaveBeenCalled();
  expect(count(byId)).toBe(13);
  expect(count(list)).toBe(2);
});

it.each([
  ['a wrong size', (asset: Asset) => ({ status: 200, data: { ...asset, size: 999 } })],
  ['a wrong name', (asset: Asset) => ({ status: 200, data: { ...asset, name: 'other' } })],
  [
    'a wrong digest',
    (asset: Asset) => ({ status: 200, data: { ...asset, digest: `sha256:${'0'.repeat(64)}` } }),
  ],
  ['a denied read', () => ({ status: 403 })],
])('stops after at most eight deletions on %s', async (_, response) => {
  readById = response;
  await replace(20);
  expect(core.setFailed).toHaveBeenCalledOnce();
  expect(count('DELETE')).toBeLessThanOrEqual(8);
  expect(count(list)).toBe(0);
  expect(core.setOutput).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/unresolved replacement/));
});

it('does not accept another asset returned for the requested ID', async () => {
  readById = (asset) => ({ status: 200, data: { ...asset, id: asset.id + 5000 } });
  await replace(12);
  expect(core.setFailed).not.toHaveBeenCalled();
  // Every ID needs the listing to confirm it.
  expect(count(list)).toBe(13);
});
