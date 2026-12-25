import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Toolkit from '@actions/github';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Retry from '../src/retry';
import { run } from '../src/run';

const core = vi.hoisted(() => ({ setFailed: vi.fn(), setOutput: vi.fn(), warning: vi.fn() }));
vi.mock('@actions/core', () => core);
// The toolkit reads its base URL when it is loaded, before the fixture has a port.
const api = vi.hoisted(() => ({ baseUrl: '' }));
vi.mock('@actions/github', async (importOriginal) => {
  const actual = await importOriginal<typeof Toolkit>();
  return { ...actual, getOctokit: (token: string) => actual.getOctokit(token, api) };
});

// Skip the pauses between discovery attempts, not the attempts.
vi.mock('../src/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof Retry>()),
  sleep: async () => {},
}));

type Asset = { id: number; name: string; size: number };
type Row = {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  target_commitish: string;
  assets: Asset[];
};

const base = '/repos/owner/repo/releases';
const row = (fields: Partial<Row>): Row => ({
  id: 7,
  tag_name: 'v1',
  name: 'Old',
  body: 'old notes',
  draft: false,
  prerelease: false,
  target_commitish: 'main',
  assets: [],
  ...fields,
});

let dir: string;
let server: Server;
let releases: Row[];
// Rows that become visible only after a create request.
let late: Row[];
// Rows that one of the two discovery reads does not show.
let unlisted: number[];
let untagged: number[];
let trace: string[];
let nextId: number;
// Runs before a request is handled. 'lost' applies it, but answers with a server error.
let respond: (request: string) => number | 'lost' | void;

const route = (method: string, url: URL, body: Buffer): [number, unknown] => {
  const path = url.pathname;
  const input = () => (body.length ? JSON.parse(body.toString()) : {});
  const missing: [number, unknown] = [404, { message: 'Not Found' }];
  const conflict: [number, unknown] = [
    422,
    { message: 'Validation Failed', errors: [{ code: 'already_exists', field: 'tag_name' }] },
  ];
  const view = (release: Row) => ({
    ...release,
    html_url: `https://example.test/releases/${release.id}`,
    upload_url: `${api.baseUrl}${base}/${release.id}/assets{?name,label}`,
  });
  // GitHub allows one published release per tag.
  const taken = (release: Row) =>
    !release.draft &&
    releases.some((r) => r.id !== release.id && !r.draft && r.tag_name === release.tag_name);
  if (path === '/graphql') {
    const nodes = releases
      .filter(({ id }) => !unlisted.includes(id))
      .map(({ id, tag_name }) => ({ databaseId: id, tagName: tag_name }));
    const pageInfo = { hasNextPage: false, endCursor: null };
    return [200, { data: { repository: { releases: { nodes, pageInfo } } } }];
  }
  if (path === base) {
    const created = row({ body: null, ...input(), id: nextId });
    if (taken(created)) return conflict;
    nextId += 1;
    releases = [created, ...late, ...releases];
    late = [];
    return [201, view(created)];
  }
  if (path.startsWith(`${base}/tags/`)) {
    const found = releases.find(
      (r) => !r.draft && !untagged.includes(r.id) && path === `${base}/tags/${r.tag_name}`,
    );
    return found ? [200, view(found)] : missing;
  }
  const [, id, assets] = path.match(/\/releases\/(\d+)(\/assets)?$/) ?? [];
  const found = releases.find((release) => release.id === Number(id));
  if (!found) return missing;
  if (assets) {
    if (method === 'GET') return [200, found.assets];
    const asset = { id: nextId++, name: url.searchParams.get('name')!, size: body.length };
    found.assets.push(asset);
    return [201, asset];
  }
  if (method === 'DELETE') {
    releases = releases.filter((release) => release !== found);
    return [204, undefined];
  }
  if (method === 'PATCH') {
    // As on GitHub, draft: true turns a published release back into a draft.
    const update = { ...found, ...input() };
    if (taken(update)) return conflict;
    Object.assign(found, update);
  }
  return [200, view(found)];
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'published-release-'));
  await writeFile(join(dir, 'app.txt'), 'new bytes');
  [releases, late, unlisted, untagged, trace, nextId] = [[], [], [], [], [], 50];
  respond = () => undefined;
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = new URL(request.url!, 'http://fixture');
    const name = `${request.method} ${url.pathname.replace(base, '') || '/'}`;
    trace.push(name);
    const override = respond(name);
    let [status, data] =
      typeof override === 'number'
        ? [override, { message: 'rejected' }]
        : route(request.method!, url, Buffer.concat(chunks));
    if (override === 'lost') status = 502;
    response.writeHead(status, {
      'content-type': 'application/json',
      'x-github-request-id': 'fixture',
    });
    response.end(status === 204 ? undefined : JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  api.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('INPUT_')) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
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

const strict = { fail_on_published_release: 'true' };

// Runs the step for tag v1 with one file, and returns its error message, if any.
const step = async (inputs: Record<string, string> = strict): Promise<string | undefined> => {
  trace = [];
  vi.clearAllMocks();
  const env: Record<string, string> = {
    GITHUB_REF: 'refs/tags/v1',
    INPUT_TOKEN: 'fixture',
    INPUT_FILES: 'app.txt',
    INPUT_WORKING_DIRECTORY: dir,
  };
  for (const [name, value] of Object.entries(inputs)) {
    env[name === 'ref' ? 'GITHUB_REF' : `INPUT_${name.toUpperCase()}`] = value;
  }
  for (const name of ['DRAFT', 'PRERELEASE', 'NAME', 'BODY', 'FAIL_ON_EXISTING_RELEASE'])
    vi.stubEnv(`INPUT_${name}`, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  await run();
  const message = core.setFailed.mock.calls[0]?.[0];
  // A failed step sets no outputs.
  expect(core.setOutput.mock.calls.length > 0).toBe(message === undefined);
  return message;
};
const mutations = () =>
  trace.filter((request) => !request.startsWith('GET ') && request !== 'POST /graphql');

const list = 'POST /graphql';
const lookup = 'GET /tags/v1';
const complete = ['POST /', 'POST /50/assets', 'PATCH /50'];

describe('fail_on_published_release: true', () => {
  it.each([
    ['release', false, {}],
    ['prerelease', true, {}],
    ['release', false, { draft: 'true', name: 'New', body: 'new' }],
    ['release', false, { prerelease: 'true' }],
  ])('fails on a published %s after one read (%#)', async (kind, prerelease, inputs) => {
    const existing = row({ prerelease, assets: [{ id: 3, name: 'app.txt', size: 1 }] });
    releases = [structuredClone(existing), row({ id: 8, draft: true })];
    const message = await step({ ...strict, ...inputs });
    expect(message).toContain(`tag v1 already has a published ${kind}`);
    expect(message).toContain('https://example.test/releases/7 (ID 7)');
    expect(message).toContain(
      'Use a new tag, or remove fail_on_published_release to update the existing release.',
    );
    expect(trace).toEqual([lookup]);
    expect(releases[0]).toEqual(existing);
  });

  it('fails when only the listing shows the published release', async () => {
    releases = [row({ id: 6, draft: true }), row({})];
    untagged = [7];
    expect(await step()).toContain('(ID 7)');
    expect(mutations()).toEqual([]);
  });

  it('publishes a tag without a release, then fails for the same tag', async () => {
    releases = [row({ tag_name: 'v0' })];
    expect(await step()).toBeUndefined();
    expect(mutations()).toEqual(complete);
    expect(core.setOutput).toHaveBeenCalledWith('created', 'true');
    expect(await step()).toContain('(ID 50)');
    expect(trace).toEqual([lookup]);
    // The next version is not affected.
    expect(await step({ ...strict, tag_name: 'v2' })).toBeUndefined();
  });

  it('finishes its own draft when a failed job runs again', async () => {
    respond = (request) => (request === 'POST /50/assets' ? 500 : undefined);
    expect(await step()).toBeDefined();
    expect(releases).toMatchObject([{ id: 50, draft: true, assets: [] }]);
    respond = () => undefined;
    expect(await step()).toBeUndefined();
    expect(mutations()).toEqual(['POST /50/assets', 'PATCH /50']);
    expect(releases).toMatchObject([{ id: 50, draft: false, assets: [{ name: 'app.txt' }] }]);
  });

  it('supports preparing a draft and publishing it in a later step', async () => {
    expect(await step({ ...strict, draft: 'true' })).toBeUndefined();
    expect(await step({ ...strict, files: '', body: 'final' })).toBeUndefined();
    expect(mutations()).toEqual(['PATCH /50', 'PATCH /50']);
    expect(releases).toMatchObject([{ id: 50, draft: false, body: 'final' }]);
  });

  it('uploads to its own prerelease, but a rerun after a failed upload fails', async () => {
    const inputs = { ...strict, prerelease: 'true' };
    respond = (request) => (request === 'POST /50/assets' ? 500 : undefined);
    expect(await step(inputs)).toBeDefined();
    respond = () => undefined;
    expect(await step(inputs)).toContain('published prerelease');
    expect(mutations()).toEqual([]);

    releases = [];
    nextId = 50;
    expect(await step(inputs)).toBeUndefined();
    expect(mutations()).toEqual(['POST /', 'POST /50/assets']);
  });

  it('can rerun a prerelease that is prepared as a draft', async () => {
    const inputs = { ...strict, prerelease: 'true' };
    respond = (request) => (request === 'POST /50/assets' ? 500 : undefined);
    expect(await step({ ...inputs, draft: 'true' })).toBeDefined();
    respond = () => undefined;
    expect(await step({ ...inputs, draft: 'true' })).toBeUndefined();
    expect(await step({ ...inputs, files: '' })).toBeUndefined();
    expect(mutations()).toEqual(['PATCH /50']);
    expect(releases).toMatchObject([{ id: 50, draft: false, prerelease: true }]);
  });

  it.each([
    ['both reads show', [], []],
    ['only the direct lookup shows', [7], []],
    ['only the listing shows', [], [7]],
  ])('removes only its duplicate when %s a late release', async (_, hidden, missed) => {
    late = [row({})];
    [unlisted, untagged] = [hidden, missed];
    const message = await step({ ...strict, name: 'New', body: 'new' });
    expect(message).toContain('https://example.test/releases/7 (ID 7)');
    expect(message).not.toContain('did not delete');
    expect(mutations()).toEqual(['POST /', 'DELETE /50']);
    expect(releases).toEqual([row({})]);
  });

  it.each([
    ['cannot be deleted', ['POST /', 'DELETE /50'], []],
    ['is not listed yet', ['POST /'], [50]],
  ])('names its duplicate when it %s', async (_, expected, hidden) => {
    late = [row({})];
    unlisted = hidden;
    respond = (request) => (request === 'DELETE /50' ? 403 : undefined);
    const message = await step();
    expect(message).toContain('(ID 7)');
    expect(message).toContain('This run also created release 50 and did not delete it.');
    expect(mutations()).toEqual(expected);
    expect(releases).toContainEqual(row({}));
  });

  it('fails when the create request reports a release that was not visible', async () => {
    respond = (request) => {
      if (request === 'POST /') releases = [row({})];
    };
    expect(await step({ ...strict, prerelease: 'true' })).toContain('(ID 7)');
    expect(mutations()).toEqual(['POST /']);
    expect(releases).toEqual([row({})]);
  });

  it('still reuses a draft that appears after creating', async () => {
    late = [row({ draft: true })];
    expect(await step()).toBeUndefined();
    expect(mutations()).toEqual(['POST /', 'DELETE /50', 'POST /7/assets', 'PATCH /7']);
  });

  it('does not claim a published prerelease after losing the create response', async () => {
    respond = (request) => (request === 'POST /' ? 'lost' : undefined);
    const message = await step({ ...strict, prerelease: 'true' });
    expect(message).toContain('(ID 50)');
    expect(message).toContain('this run may have created it');
    expect(mutations()).toEqual(['POST /']);
  });

  it('continues with a draft after losing the create response', async () => {
    respond = (request) => (request === 'POST /' ? 'lost' : undefined);
    expect(await step()).toBeUndefined();
    expect(mutations()).toEqual(complete);
  });

  it('stops before uploading when someone else published its new draft', async () => {
    respond = (request) => {
      if (request === lookup && releases.length) releases[0].draft = false;
    };
    const message = await step();
    expect(message).toContain('(ID 50). This run created it as a draft, but did not publish it.');
    expect(mutations()).toEqual(['POST /']);
    expect(releases).toMatchObject([{ id: 50, assets: [] }]);
  });

  it('stops before uploading when the update shows that the draft was published', async () => {
    releases = [row({ draft: true })];
    respond = (request) => {
      if (request === 'PATCH /7') releases[0].draft = false;
    };
    const message = await step({ ...strict, body: 'new' });
    expect(message).toContain('It was published while this run was updating it.');
    expect(mutations()).toEqual(['PATCH /7']);
    expect(releases).toMatchObject([{ id: 7, draft: false, assets: [] }]);
  });

  it('leaves a release alone that only the publish request reveals', async () => {
    respond = (request) => {
      if (request === 'PATCH /50') releases.push(row({}));
    };
    expect(await step()).toContain('Could not publish release 50 for tag v1 (HTTP 422)');
    expect(mutations()).toEqual(complete);
    expect(releases).toContainEqual(row({}));
  });

  it.each([
    ['a new release', [], complete],
    ['a reused draft', [row({ id: 50, draft: true })], complete.slice(1)],
  ])('accepts its own publication of %s after losing the response', async (_, rows, expected) => {
    releases = rows;
    nextId = rows.length ? 51 : 50;
    respond = (request) => (request === 'PATCH /50' ? 'lost' : undefined);
    expect(await step()).toBeUndefined();
    expect(mutations()).toEqual(expected);
    expect(trace.at(-1)).toBe('GET /50');
    expect(releases).toMatchObject([{ id: 50, draft: false }]);
  });

  it('has no effect on a draft without a tag', async () => {
    const inputs = { ...strict, draft: 'true', name: 'nightly', ref: 'refs/heads/main' };
    releases = [row({ name: 'nightly' })];
    expect(await step(inputs)).toBeUndefined();
    expect(mutations()).toEqual(['POST /', 'POST /50/assets']);
    expect(await step({ ...inputs, body: 'new', overwrite_files: 'false' })).toBeUndefined();
    expect(mutations()).toEqual(['PATCH /50']);
  });
});

describe('a draft that someone publishes before the update', () => {
  it.each<Record<string, string>>([{}, { draft: 'true' }])(
    'stays published with %j',
    async (inputs) => {
      releases = [row({ draft: true })];
      let published = false;
      let reverted = false;
      respond = (request) => {
        if (published) reverted ||= releases[0].draft;
        else if (request === 'PATCH /7') published = !(releases[0].draft = false);
      };
      expect(await step({ ...inputs, body: 'new' })).toBeUndefined();
      expect([published, reverted]).toEqual([true, false]);
      expect(releases).toMatchObject([{ id: 7, draft: false, body: 'new' }]);
    },
  );
});

describe('fail_on_published_release omitted or false', () => {
  const uploaded = 'GET /7/assets';

  it.each<Record<string, string>>([
    {},
    { fail_on_published_release: '' },
    { fail_on_published_release: 'false' },
  ])('keeps every request with %j', async (inputs) => {
    releases = [row({})];
    expect(await step({ ...inputs, body: 'new' })).toBeUndefined();
    expect(trace).toEqual([lookup, 'PATCH /7', 'POST /7/assets', uploaded]);

    [releases, late, nextId] = [[], [row({})], 50];
    expect(await step({ ...inputs, body: 'new' })).toBeUndefined();
    const found = [lookup, list, 'GET /50', 'GET /7'];
    const adopt = [lookup, list, 'POST /', ...found, 'DELETE /50', 'PATCH /7'];
    expect(trace).toEqual([...adopt, 'POST /7/assets', uploaded]);
  });

  it('sends the same requests as true when there is no published release', async () => {
    expect(await step({})).toBeUndefined();
    const ordinary = trace;
    [releases, nextId] = [[], 50];
    expect(await step()).toBeUndefined();
    expect(trace).toEqual(ordinary);
  });
});
