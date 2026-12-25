import { getOctokit } from '@actions/github';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubReleaser, release, type Release } from '../src/github';
import { parseConfig } from '../src/util';

type Row = Omit<Release, 'body'> & { body: string | null };

const base = '/repos/owner/repo/releases';
const row = (fields: Partial<Row>): Row => ({
  id: 1,
  tag_name: '',
  name: null,
  body: null,
  draft: true,
  prerelease: false,
  target_commitish: 'main',
  upload_url: 'upload',
  html_url: 'html',
  assets: [],
  ...fields,
});

// A stateful provider. Rows in `late` become visible only after a create request.
let server: Server;
let releases: Row[];
let late: Row[];
let trace: string[];
let bodies: Record<string, unknown>[];
let graphql: boolean;
let nextId: number;
let respond: (request: string) => number | 'lost' | undefined;

const route = (method: string, path: string, input: Record<string, unknown>): [number, unknown] => {
  const missing: [number, unknown] = [404, { message: 'Not Found' }];
  if (path === '/graphql') {
    if (!graphql) return missing;
    const nodes = releases.map(({ id, tag_name }) => ({ databaseId: id, tagName: tag_name }));
    const pageInfo = { hasNextPage: false, endCursor: null };
    return [200, { data: { repository: { releases: { nodes, pageInfo } } } }];
  }
  if (path === base && method === 'GET') return [200, releases];
  if (path === `${base}/generate-notes`) return [200, { name: 'Generated', body: 'Fresh notes' }];
  if (path === base) {
    const created = row({ ...(input as Partial<Row>), id: nextId++ });
    // The provider reports an empty name as null.
    created.name ||= null;
    releases = [created, ...late, ...releases];
    return [201, created];
  }
  if (path.startsWith(`${base}/tags/`)) {
    const tag = path.slice(`${base}/tags/`.length);
    const found = releases.find(({ draft, tag_name }) => !draft && tag_name === tag);
    return found ? [200, found] : missing;
  }
  const found = releases.find(({ id }) => path === `${base}/${id}`);
  if (!found) return missing;
  if (method === 'DELETE') {
    releases = releases.filter((other) => other !== found);
    return [204, undefined];
  }
  if (method === 'PATCH') Object.assign(found, input);
  return [200, found];
};

beforeEach(async () => {
  [releases, late, trace, bodies, graphql, nextId] = [[], [], [], [], true, 50];
  respond = () => undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { pathname } = new URL(request.url!, 'http://127.0.0.1');
    const input = text ? JSON.parse(text) : {};
    const name = `${request.method} ${pathname.replace(base, '') || '/'}`;
    trace.push(name);
    if (request.method !== 'GET' && pathname !== '/graphql') bodies.push(input);
    const override = respond(name);
    const rejected = typeof override === 'number';
    const [status, data] = rejected
      ? [override, { message: 'rejected' }]
      : route(request.method!, pathname, input);
    response.writeHead(override === 'lost' ? 502 : status, {
      'content-type': 'application/json',
      ...(graphql && { 'x-github-request-id': 'FIXTURE' }),
    });
    response.end(data === undefined ? undefined : JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterEach(() => {
  vi.restoreAllMocks();
  server.close();
  server.closeAllConnections();
});

const run = async (inputs: Record<string, string> = {}, files: string[] = [], attempts = 1) => {
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const releaser = new GitHubReleaser(getOctokit('fixture', { baseUrl }));
  const env = Object.entries(inputs).map(([key, value]) => [`INPUT_${key.toUpperCase()}`, value]);
  const config = parseConfig({
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_REF: 'refs/heads/main',
    ...Object.fromEntries(env),
  });
  trace = [];
  bodies = [];
  return release(config, releaser, attempts, files);
};
const list = 'POST /graphql';
const lookup = 'GET /tags/v1';

describe('a draft without a tag', () => {
  const draft = { draft: 'true' };

  it('keeps the drafts of two workflows apart, including on reruns', async () => {
    const dev = await run({ ...draft, name: 'dev nightly', body: 'dev' });
    const main = await run({ ...draft, name: 'main nightly', body: 'main' });
    expect(trace).toEqual([list, 'GET /50', 'POST /', list, 'GET /51', 'GET /50']);
    expect([dev, main]).toMatchObject([
      { created: true, release: { id: 50 } },
      { created: true, release: { id: 51 } },
    ]);

    await expect(run({ ...draft, name: 'dev nightly', body: 'dev 2' })).resolves.toMatchObject({
      created: false,
      release: { id: 50, body: 'dev 2' },
    });
    expect(trace).toEqual([list, 'GET /51', 'GET /50', 'PATCH /50']);
    await expect(run({ ...draft, name: 'main nightly', body: 'main' })).resolves.toMatchObject({
      created: false,
      release: { id: 51 },
    });
    expect(trace).toEqual([list, 'GET /51', 'GET /50']);
    expect(releases).toMatchObject([
      { id: 51, name: 'main nightly', body: 'main' },
      { id: 50, name: 'dev nightly', body: 'dev 2' },
    ]);
  });

  it.each([null, ''])('reuses an unnamed draft reported with the name %j', async (name) => {
    releases = [row({ id: 7, name: 'dev nightly' }), row({ id: 8, name })];
    for (const inputs of [draft, { ...draft, name: '' }]) {
      await expect(run(inputs)).resolves.toMatchObject({ created: false, release: { id: 8 } });
      expect(trace).toEqual([list, 'GET /7', 'GET /8']);
    }
  });

  it('creates one unnamed draft and reuses it', async () => {
    releases = [row({ id: 7, name: 'dev nightly' })];
    await expect(run(draft)).resolves.toMatchObject({ created: true, release: { id: 50 } });
    await expect(run(draft)).resolves.toMatchObject({ created: false, release: { id: 50 } });
    expect(releases).toHaveLength(2);
  });

  it.each([
    ['nightly', 'nightly', 'nightly', /2 drafts named "nightly" without a tag \(IDs 7, 9\)/],
    [undefined, null, '', /2 drafts without a tag or name \(IDs 7, 9\)/],
  ])('fails without a write when several match %j', async (name, first, second, message) => {
    releases = [
      row({ id: 7, name: first }),
      row({ id: 8, name: 'other' }),
      row({ id: 9, name: second }),
    ];
    await expect(run({ ...draft, ...(name && { name }), body: 'new' })).rejects.toThrow(message);
    const reads = [list, 'GET /7', 'GET /8', 'GET /9'];
    expect(trace).toEqual([...reads, ...reads]);
  });

  it('waits for an overlapping run to remove its duplicate', async () => {
    releases = [row({ id: 7, name: 'nightly' }), row({ id: 9, name: 'nightly' })];
    let listed = 0;
    respond = (request) => {
      if (request === list && ++listed === 2) releases = releases.filter(({ id }) => id !== 9);
      return undefined;
    };
    await expect(run({ ...draft, name: 'nightly' })).resolves.toMatchObject({
      created: false,
      release: { id: 7 },
    });
  });

  it('never crosses over to a release with a tag, or the reverse', async () => {
    releases = [row({ id: 7, name: 'nightly', tag_name: 'v1' })];
    await expect(run({ ...draft, name: 'nightly' })).resolves.toMatchObject({
      created: true,
      release: { id: 50, tag_name: '' },
    });
    releases = releases.filter(({ id }) => id === 50);
    await expect(run({ ...draft, name: 'nightly', tag_name: 'v1' })).resolves.toMatchObject({
      created: true,
      release: { id: 51, tag_name: 'v1' },
    });
    expect(trace).toEqual([lookup, list, 'POST /', lookup, list, 'GET /51']);
  });

  it.each([
    ['other', { created: true, release: { id: 50 } }, [50, 7]],
    ['nightly', { created: false, release: { id: 7 } }, [7]],
  ])('sees a late draft named %j after creating', async (name, result, remaining) => {
    late = [row({ id: 7, name })];
    await expect(run({ ...draft, name: 'nightly' })).resolves.toMatchObject(result);
    expect(releases.map(({ id }) => id)).toEqual(remaining);
  });

  it('keeps its own draft when a concurrent run creates a newer one', async () => {
    late = [row({ id: 60, name: 'nightly' })];
    await expect(run({ ...draft, name: 'nightly' })).resolves.toMatchObject({
      created: true,
      release: { id: 50 },
    });
    expect(trace).toEqual([list, 'POST /', list, 'GET /50', 'GET /60']);
  });

  it('converges on the oldest draft when concurrent runs created several', async () => {
    late = [row({ id: 8, name: 'nightly' }), row({ id: 7, name: 'nightly' })];
    await expect(run({ ...draft, name: 'nightly' })).resolves.toMatchObject({
      created: false,
      release: { id: 7 },
    });
    expect(trace.filter((request) => request.startsWith('DELETE'))).toEqual(['DELETE /50']);
    expect(releases.map(({ id }) => id).sort()).toEqual([7, 8]);
  });

  it.each([
    ['its own unnamed draft', {}, 'applied', { created: false, release: { id: 50 } }],
    ['its own named draft', { name: 'a' }, 'applied', { created: false, release: { id: 50 } }],
    ['only an unrelated draft', { name: 'a' }, 'not applied', undefined],
  ])('after a lost create response finds %s', async (_, inputs, outcome, result) => {
    releases = [row({ id: 7, name: 'dev nightly' })];
    respond = (request) =>
      request === 'POST /' ? (outcome === 'applied' ? 'lost' : 502) : undefined;
    const pending = run({ ...draft, ...inputs });
    if (result) await expect(pending).resolves.toMatchObject(result);
    else await expect(pending).rejects.toThrow('Creating release failed after 1 attempt');
    expect(trace.filter((request) => /^(POST \/$|PATCH|DELETE)/.test(request))).toEqual(['POST /']);
    expect(releases.at(-1)).toMatchObject({ id: 7, name: 'dev nightly' });
  });

  it('replaces a draft that disappeared despite unrelated drafts', async () => {
    releases = [row({ id: 7, name: 'nightly' }), row({ id: 8, name: 'other' })];
    respond = (request) => {
      if (request === 'PATCH /7') releases = releases.filter(({ id }) => id !== 7);
      return undefined;
    };
    await expect(run({ ...draft, name: 'nightly', body: 'new' })).resolves.toMatchObject({
      created: true,
      release: { id: 50, body: 'new' },
    });
    expect(releases.map(({ id }) => id)).toEqual([50, 8]);
  });

  it('rejects generated notes before any request', async () => {
    const inputs = { ...draft, generate_release_notes: 'true' };
    await expect(run(inputs)).rejects.toThrow(/generate_release_notes needs tag_name/);
    expect(trace).toEqual([]);
    await expect(run({ ...inputs, tag_name: 'v1' })).resolves.toMatchObject({
      release: { tag_name: 'v1', body: 'Fresh notes' },
    });
  });

  it('still recognizes a server that keeps filenames', async () => {
    graphql = false;
    const files = ['a/app~1.zip', 'b/app.1.zip'];
    releases = [row({ id: 7, name: 'nightly' })];
    await expect(run({ ...draft, name: 'nightly', body: 'new' }, files)).resolves.toMatchObject({
      release: { id: 7, body: 'new' },
    });
    expect(trace).toEqual([list, 'GET /', 'PATCH /7']);
    graphql = true;
    await expect(run({ ...draft, name: 'nightly' }, files)).rejects.toThrow('name collision');
  });
});

describe('a release with a tag', () => {
  const inputs = { tag_name: 'v1', name: 'One', body: 'notes', draft: 'true' };

  it('keeps its request sequence for create, rerun and update', async () => {
    releases = [row({ id: 7, name: 'One' })];
    await expect(run(inputs)).resolves.toMatchObject({ created: true, release: { id: 50 } });
    expect(trace).toEqual([lookup, list, 'POST /', lookup, list, 'GET /50']);
    await expect(run(inputs)).resolves.toMatchObject({ created: false, release: { id: 50 } });
    expect(trace).toEqual([lookup, list, 'GET /50']);
    await expect(run({ ...inputs, body: 'more' })).resolves.toMatchObject({ created: false });
    expect(trace).toEqual([lookup, list, 'GET /50', 'PATCH /50']);
    releases[0].draft = false;
    await expect(run({ ...inputs, body: 'more' })).resolves.toMatchObject({ created: false });
    expect(trace).toEqual([lookup]);
    expect(releases).toMatchObject([
      { id: 50, body: 'more', draft: false },
      { id: 7, body: null },
    ]);
  });

  it('selects the oldest of several drafts, whatever their names', async () => {
    releases = [row({ id: 9, tag_name: 'v1', name: 'One' }), row({ id: 8, tag_name: 'v1' })];
    await expect(run({ tag_name: 'v1' })).resolves.toMatchObject({ release: { id: 8 } });
    expect(trace).toEqual([lookup, list, 'GET /9', 'GET /8']);
  });
});

describe('an older release that appears only after creating', () => {
  const older = {
    id: 7,
    tag_name: 'v1',
    name: 'Old title',
    body: 'old notes',
    target_commitish: 'old',
  };
  const adopt = [lookup, list, 'POST /', lookup, list, 'GET /50', 'GET /7', 'DELETE /50'];
  const patch = [...adopt, 'PATCH /7'];

  it.each([
    ['name', { name: 'New title' }, { name: 'New title' }],
    ['body', { body: 'new' }, { body: 'new' }],
    ['appended body', { body: 'new', append_body: 'true' }, { body: 'old notes\nnew' }],
    ['prerelease', { prerelease: 'true', draft: 'true' }, { prerelease: true }],
    ['target', { target_commitish: 'new' }, { target_commitish: 'new' }],
    ['latest selection', { make_latest: 'false' }, { make_latest: 'false' }],
    ['discussion', { discussion_category_name: 'News' }, { discussion_category_name: 'News' }],
  ])('gets the requested %s once', async (_, inputs, change) => {
    late = [row(older)];
    const result = await run({ tag_name: 'v1', ...inputs });
    expect(result).toMatchObject({ created: false, release: { ...older, draft: true, ...change } });
    expect(trace).toEqual(patch);
    expect(releases).toHaveLength(1);
    expect(bodies.at(-1)).toMatchObject(change);
    // The draft state may have changed since it was read.
    expect(bodies.at(-1)).not.toHaveProperty('draft');
    // Values that were not requested keep their old state or stay out of the request.
    expect(bodies.at(-1)).toMatchObject('body' in change ? {} : { body: 'old notes' });
    if (!('name' in change)) expect(bodies.at(-1)).not.toHaveProperty('name');
    if (!('target_commitish' in change))
      expect(bodies.at(-1)).not.toHaveProperty('target_commitish');
  });

  it.each([
    ['omitted', {}],
    [
      'equal',
      { name: 'Old title', body: 'old notes', target_commitish: 'old', prerelease: 'false' },
    ],
  ])('is not updated when the inputs are %s', async (_, inputs) => {
    late = [row(older)];
    const result = await run({ tag_name: 'v1', ...inputs });
    expect(result).toMatchObject({ created: false, release: older });
    expect(trace).toEqual(adopt);
  });

  it.each([
    [{}, 'Fresh notes'],
    [{ body: 'new' }, 'new\n\nFresh notes'],
    [{ append_body: 'true' }, 'old notes\n\nFresh notes'],
    [{ append_body: 'true', body: 'new' }, 'old notes\nnew\n\nFresh notes'],
  ])('gets notes generated once, as an earlier find would, with %j', async (inputs, body) => {
    const request = { tag_name: 'v1', generate_release_notes: 'true', ...inputs };
    late = [row(older)];
    await expect(run(request)).resolves.toMatchObject({ created: false, release: { id: 7, body } });
    expect(trace).toEqual([...patch.slice(0, 2), 'POST /generate-notes', ...patch.slice(2)]);

    releases = [row(older)];
    await expect(run(request)).resolves.toMatchObject({ created: false, release: { id: 7, body } });
    expect(trace).toEqual([lookup, list, 'GET /7', 'POST /generate-notes', 'PATCH /7']);
  });

  it('is not updated when a peer already published the same generated notes', async () => {
    late = [row({ ...older, body: 'Fresh notes' })];
    await run({ tag_name: 'v1', generate_release_notes: 'true' });
    expect(trace.filter((request) => request.startsWith('PATCH'))).toEqual([]);
  });

  it.each(['false', 'true'])('stays published with draft: %s', async (draft) => {
    late = [row({ ...older, draft: false })];
    const result = await run({ tag_name: 'v1', name: 'New title', draft });
    expect(result).toMatchObject({ created: false, release: { id: 7, draft: false } });
    expect(trace).toEqual(patch);
    expect(releases).toMatchObject([{ id: 7, name: 'New title', draft: false }]);
  });

  it('plans assets against the adopted release before its update', async () => {
    const files = ['app.zip'];
    const assets = [{ id: 3, name: 'app.zip' }];
    late = [row({ ...older, assets })];
    const result = await run({ tag_name: 'v1', name: 'New title' }, files);
    expect(result.release.assets).toEqual(assets);
    releases = [];
    late = [row({ ...older, draft: false, immutable: true })];
    await expect(run({ tag_name: 'v1', name: 'New title' }, files)).rejects.toThrow(/immutable/);
    expect(trace.filter((request) => request.startsWith('PATCH'))).toEqual([]);
    expect(releases).toMatchObject([{ id: 7, name: 'Old title' }]);
  });

  it.each([403, 404, 422, 500])(
    'is completed by a rerun after its update fails (%i)',
    async (status) => {
      const inputs = { tag_name: 'v1', name: 'New title', body: 'new' };
      late = [row(older)];
      respond = (request) => (request === 'PATCH /7' ? status : undefined);
      await expect(run(inputs, [], 2)).rejects.toMatchObject({ status });
      expect(trace).toEqual(patch);
      expect(releases).toMatchObject([older]);

      late = [];
      respond = () => undefined;
      await expect(run(inputs)).resolves.toMatchObject({
        created: false,
        release: { id: 7, name: 'New title', body: 'new' },
      });
      expect(trace).toEqual([lookup, list, 'GET /7', 'PATCH /7']);
      expect(releases).toHaveLength(1);
    },
  );

  it('is updated even if the duplicate cannot be deleted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    late = [row(older)];
    respond = (request) => (request === 'DELETE /50' ? 403 : undefined);
    const result = await run({ tag_name: 'v1', name: 'New title' });
    expect(result).toMatchObject({ created: false, release: { id: 7, name: 'New title' } });
    expect(trace).toEqual(patch);
  });

  it('gets the requested body as a draft without a tag', async () => {
    late = [row({ id: 7, name: 'nightly', body: 'old' }), row({ id: 8, name: 'other' })];
    const result = await run({ draft: 'true', name: 'nightly', body: 'new' });
    expect(result).toMatchObject({ created: false, release: { id: 7, body: 'new' } });
    expect(trace.slice(-2)).toEqual(['DELETE /50', 'PATCH /7']);
    expect(releases.map(({ id }) => id)).toEqual([7, 8]);
  });
});
