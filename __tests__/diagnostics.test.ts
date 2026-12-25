import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { storedAssetName } from '../src/util';

type Row = Record<string, any>;

describe('diagnostics through run()', () => {
  let server: Server;
  let origin: string;
  let run: () => Promise<void>;
  let dir: string;
  let releases: Row[];
  let nextId: number;
  // Requests as sent. Redirected ones appear again below /repositories/1.
  let trace: string[];
  let respond: (request: string) => [number, Row, Record<string, string>?] | undefined;
  let releaseUrl: (id: number) => string | undefined;

  const read = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };

  const view = (release: Row) => ({
    ...release,
    url: releaseUrl(release.id),
    html_url: `https://example.test/releases/${release.id}`,
    upload_url: `${origin}/upload/${release.id}{?name,label}`,
  });

  const handle = (method: string, path: string, body: Buffer): [number, unknown] => {
    const json = () => JSON.parse(body.toString()) as Row;
    if (path === '/graphql') {
      const nodes = releases.map(({ id, tag_name }) => ({ databaseId: id, tagName: tag_name }));
      const pageInfo = { hasNextPage: false, endCursor: null };
      return [200, { data: { repository: { releases: { nodes, pageInfo } } } }];
    }
    const upload = /^\/upload\/(\d+)\?name=(.+)$/.exec(path);
    if (upload) {
      const asset = {
        id: nextId++,
        name: storedAssetName(decodeURIComponent(upload[2])),
        size: body.length,
        state: 'uploaded',
      };
      releases.find(({ id }) => id === Number(upload[1]))!.assets.push(asset);
      return [201, asset];
    }
    const route = path.replace(/^\/(repos\/owner\/new|repositories\/1)\/releases/, '');
    if (route === path) return [404, { message: 'Not Found' }];
    if (route === '' && method === 'POST') {
      const created = { target_commitish: 'main', ...json(), id: nextId++, assets: [] };
      releases.push(created);
      return [201, view(created)];
    }
    if (route === '/generate-notes') return [200, { name: 'v1', body: 'Fresh notes' }];
    const [, kind, key] = /^\/(?:(tags|assets)\/)?([^/?]+)/.exec(route) ?? [];
    if (kind === 'assets') {
      const owner = releases.find(({ assets }) => assets.some((a: Row) => a.id === Number(key)));
      if (!owner) return [404, { message: 'Not Found' }];
      const asset = owner.assets.find((a: Row) => a.id === Number(key));
      if (method === 'PATCH') return [200, Object.assign(asset, json())];
      owner.assets = owner.assets.filter((a: Row) => a !== asset);
      return [204, undefined];
    }
    const release = releases.find((entry) =>
      kind === 'tags' ? entry.tag_name === key && !entry.draft : entry.id === Number(key),
    );
    if (!release) return [404, { message: 'Not Found' }];
    if (route.includes('/assets')) return [200, release.assets];
    if (method === 'DELETE') {
      releases = releases.filter((entry) => entry !== release);
      return [204, undefined];
    }
    if (method === 'PATCH') Object.assign(release, json());
    return [200, view(release)];
  };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const { method = '', url = '' } = request;
      const body = await read(request);
      const line = `${method} ${url}`;
      trace.push(line);
      const headers = { 'content-type': 'application/json', 'x-github-request-id': 'fixture' };
      const old = '/repos/owner/old/';
      if (url.startsWith(old)) {
        const location = `${origin}/repositories/1/${url.slice(old.length)}`;
        response.writeHead(method === 'GET' ? 301 : 307, { ...headers, location }).end('{}');
        return;
      }
      const [status, data, extra] = respond(line) ?? handle(method, url, body);
      response
        .writeHead(status, { ...headers, ...extra })
        .end(status === 204 ? undefined : JSON.stringify(data));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // @actions/github reads the API URL when it is first imported.
    vi.stubEnv('GITHUB_API_URL', origin);
    vi.resetModules();
    ({ run } = await import('../src/run'));
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diagnostics-'));
    writeFileSync(join(dir, 'app~1.zip'), 'new bytes');
    releases = [];
    nextId = 50;
    respond = () => undefined;
    releaseUrl = (id) => `${origin}/repos/owner/new/releases/${id}`;
    // Do not wait between the polls for a release that does not exist yet.
    const timer = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) =>
      timer(callback, delay === 1000 ? 0 : delay)) as typeof setTimeout);
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('INPUT_')) vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const existing = (values: Row = {}) => ({
    id: 7,
    tag_name: 'v1',
    name: 'v1',
    body: '',
    target_commitish: 'main',
    draft: false,
    prerelease: false,
    assets: [{ id: 8, name: 'app.1.zip', label: 'app~1.zip', size: 3, state: 'uploaded' }],
    ...values,
  });

  const act = async (inputs: Record<string, string> = {}) => {
    trace = [];
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const env = {
      GITHUB_OUTPUT: output,
      GITHUB_REF: 'refs/tags/v1',
      GITHUB_REPOSITORY: 'owner/new',
      INPUT_TOKEN: 'fixture',
      INPUT_WORKING_DIRECTORY: dir,
      ...inputs,
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const exitCode = process.exitCode;
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    log.mockClear();
    warn.mockClear();
    await run();
    // A failed step under test must not fail the test runner.
    process.exitCode = exitCode;
    const errors = write.mock.calls
      .map(([text]) => String(text))
      .filter((text) => text.startsWith('::error::'));
    write.mockRestore();
    const lines = (spy: typeof log) => spy.mock.calls.map(([text]) => String(text));
    return { errors, logs: lines(log), warnings: lines(warn as typeof log) };
  };

  const replace = [
    'GET /repos/owner/new/releases/tags/v1',
    'DELETE /repos/owner/new/releases/assets/8',
    'POST /upload/7?name=app%7E1.zip',
    'PATCH /repos/owner/new/releases/assets/50',
    'GET /repos/owner/new/releases/7/assets?per_page=100',
  ];
  const files = { INPUT_FILES: 'app~1.zip' };

  describe('a renamed repository', () => {
    const renamed = { ...files, INPUT_REPOSITORY: 'owner/old' };

    it('replaces and labels assets under the current name, also on a rerun', async () => {
      releases = [existing()];
      const first = await act(renamed);
      expect(first.errors).toEqual([]);
      expect(first.warnings).toEqual([
        expect.stringMatching(
          /owner\/old is now owner\/new\..*set repository, change it to owner\/new/,
        ),
      ]);
      expect(trace).toEqual([
        'GET /repos/owner/old/releases/tags/v1',
        'GET /repositories/1/releases/tags/v1',
        ...replace.slice(1),
      ]);
      expect(releases[0].assets).toMatchObject([{ id: 50, name: 'app.1.zip', label: 'app~1.zip' }]);

      expect((await act(renamed)).errors).toEqual([]);
      expect(trace).toContain('DELETE /repos/owner/new/releases/assets/50');
      expect(releases[0].assets).toMatchObject([{ id: 51, label: 'app~1.zip' }]);
    });

    it('creates and publishes a release', async () => {
      expect((await act(renamed)).errors).toEqual([]);
      expect(releases).toMatchObject([
        { id: 50, draft: false, assets: [{ id: 51, label: 'app~1.zip' }] },
      ]);
    });

    it('deletes its duplicate draft under the current name', async () => {
      respond = (request) => {
        if (request === 'POST /repositories/1/releases')
          releases.push(existing({ draft: true, assets: [] }));
        return undefined;
      };
      expect((await act({ INPUT_REPOSITORY: 'owner/old' })).errors).toEqual([]);
      expect(trace.filter((line) => line.startsWith('DELETE'))).toEqual([
        'DELETE /repos/owner/new/releases/50',
      ]);
      expect(releases).toMatchObject([{ id: 7, draft: false }]);
    });

    it.each<[string, () => string | undefined]>([
      ['has no url', () => undefined],
      ['is on another host', () => 'https://elsewhere.test/repos/owner/new/releases/7'],
      ['is another release', () => `${origin}/repos/owner/new/releases/9`],
    ])('deletes nothing if the release found %s', async (_name, url) => {
      releases = [existing()];
      releaseUrl = url;
      const { errors } = await act(renamed);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/redirected.*renamed.*set repository to its current name/i);
      expect(trace.filter((line) => line.startsWith('DELETE'))).toEqual([
        'DELETE /repos/owner/old/releases/assets/8',
      ]);
      expect(trace.some((line) => line.startsWith('POST'))).toBe(false);
      expect(releases).toEqual([existing()]);
    });

    it.each(['owner/new', 'Owner/New'])(
      'does not affect the requests or log for the current name %s',
      async (repository) => {
        releases = [existing()];
        const alias = (line: string) => line.replace('/Owner/New/', '/owner/new/');
        respond = (request) => {
          const [method, path] = alias(request).split(' ');
          if (alias(request) === request || method === 'POST') return undefined;
          return handle(method, path, Buffer.from('{}')) as [number, Row];
        };
        const { errors, warnings } = await act({ ...files, INPUT_REPOSITORY: repository });
        expect(errors).toEqual([]);
        expect(warnings).toEqual([]);
        expect(trace.map(alias)).toEqual(replace);
        expect(trace[1]).toContain(repository);
      },
    );
  });

  describe('a missing tag', () => {
    it('names tag_name and the ref that triggered the run', async () => {
      const { errors } = await act({ GITHUB_REF: 'refs/heads/main' });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('GitHub Releases requires a tag');
      expect(errors[0]).toContain('refs/heads/main');
      expect(errors[0]).toContain('Set tag_name');
      expect(trace).toEqual([]);
    });

    it('is not reported when tag_name is set', async () => {
      const { errors } = await act({ GITHUB_REF: 'refs/heads/main', INPUT_TAG_NAME: 'v1' });
      expect(errors).toEqual([]);
      expect(releases).toMatchObject([{ tag_name: 'v1', draft: false }]);
    });
  });

  describe('a denied write', () => {
    const lookup = [
      'GET /repos/owner/new/releases/tags/v1',
      'POST /graphql',
      'GET /repos/owner/new/releases/tags/v1',
    ];
    const denied = 'Resource not accessible by integration';
    const deny = (method: string, status: number, message = denied, headers = {}) => {
      respond = (request) =>
        request.startsWith(`${method} /repos/`) ? [status, { message }, headers] : undefined;
    };
    const writes = () => trace.filter((line) => !line.startsWith('GET') && !/graphql/.test(line));

    it.each([
      ['creating', 403, 'POST', {}],
      ['creating', 404, 'POST', {}],
      ['updating', 403, 'PATCH', { INPUT_NAME: 'New' }],
      ['updating', 404, 'PATCH', { INPUT_NAME: 'New' }],
    ])('explains permissions when %s returns %i', async (action, status, method, inputs) => {
      if (method === 'PATCH') releases = [existing()];
      deny(method, status);
      const { errors } = await act(inputs);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`GitHub returned ${status} while ${action} the release`);
      expect(errors[0]).toContain('permissions: contents: write');
      expect(errors[0]).toMatch(/\.github\/workflows.*github\.token cannot have/);
      expect(errors[0]).toContain(`GitHub response: ${denied}`);
      expect(writes()).toHaveLength(1);
    });

    it.each([403, 404])('explains permissions when publishing returns %i', async (status) => {
      deny('PATCH', status);
      const { errors } = await act();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`Could not publish release 50 for tag v1 (HTTP ${status})`);
      expect(errors[0]).toContain('permissions: contents: write');
      expect(errors[0]).toMatch(/\.github\/workflows.*github\.token cannot have/);
      expect(errors[0]).toContain(`GitHub response: ${denied}`);
      expect(writes()).toHaveLength(2);
    });

    it('explains permissions when generating notes returns 403', async () => {
      deny('POST', 403);
      const { errors } = await act({ INPUT_GENERATE_RELEASE_NOTES: 'true' });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`Failed to generate release notes for v1: ${denied}`);
      expect(errors[0]).toContain('permissions: contents: write');
      expect(writes()).toEqual(['POST /repos/owner/new/releases/generate-notes']);
    });

    it.each([
      ['creating', 'POST', {}],
      ['updating', 'PATCH', { INPUT_NAME: 'New' }],
    ])('asks for a PAT when %s a release in another repository', async (_, method, inputs) => {
      if (method === 'PATCH') releases = [existing()];
      deny(method, 403);
      const { errors } = await act({
        ...inputs,
        GITHUB_REPOSITORY: 'owner/source',
        INPUT_REPOSITORY: 'owner/new',
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/github\.token of owner\/source cannot write to owner\/new/);
      expect(errors[0]).toMatch(/PAT with Contents write access.*token input/);
      expect(errors[0]).not.toContain('permissions: contents: write');
      expect(errors[0]).toContain('former name of owner/source, remove the repository input');
    });

    it.each<[string, string, Record<string, string>]>([
      ['a primary rate limit', 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' }],
      ['a secondary rate limit', 'You have exceeded a secondary rate limit', {}],
      ['an archived repository', 'Repository was archived so is read-only.', {}],
    ])('does not blame permissions for %s', async (_name, message, headers) => {
      deny('POST', 403, message, headers);
      const { errors } = await act();
      expect(errors).toEqual([expect.stringContaining(message)]);
      expect(errors[0]).not.toContain('contents: write');
    });

    it('leaves other failures and an allowed release alone', async () => {
      deny('POST', 422, 'Validation Failed');
      expect((await act()).errors).toEqual([expect.stringMatching(/^::error::Validation Failed/)]);
      respond = () => undefined;
      expect((await act()).errors).toEqual([]);
      expect(trace.slice(0, 2)).toEqual(lookup.slice(0, 2));
      expect(writes()).toEqual([
        'POST /repos/owner/new/releases',
        'PATCH /repos/owner/new/releases/50',
      ]);
    });
  });

  describe('a pattern that matches only directories', () => {
    beforeEach(() => {
      mkdirSync(join(dir, 'dist/sub/empty'), { recursive: true });
      writeFileSync(join(dir, 'dist/sub/app.txt'), 'app');
    });

    it.each([
      ['dist', "'dist/**'"],
      ['dist/', "'dist/**'"],
      ['dist/*', "'dist/*/**'"],
    ])('fails strict matching of %s with a pattern that works', async (pattern, suggestion) => {
      const strict = { INPUT_FAIL_ON_UNMATCHED_FILES: 'true' };
      const { errors } = await act({ ...strict, INPUT_FILES: pattern });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(
        `Pattern '${pattern}' does not match any files, only directories`,
      );
      expect(errors[0]).toContain(suggestion);
      expect(errors[0]).toContain('archive');
      expect(trace).toEqual([]);

      const fixed = await act({ ...strict, INPUT_FILES: suggestion.slice(1, -1) });
      expect(fixed.errors).toEqual([]);
      expect(releases).toMatchObject([{ assets: [{ name: 'app.txt' }] }]);
    });

    it('warns and releases without strict matching', async () => {
      const { errors, warnings } = await act({ INPUT_FILES: 'dist' });
      expect(errors).toEqual([]);
      expect(warnings[0]).toContain("'dist' does not match any files, only directories");
      expect(warnings[0]).toContain("'dist/**'");
    });

    it.each(['dist/sub/**', 'dist/sub/**/*'])('does not extend the recursive %s', async (files) => {
      rmSync(join(dir, 'dist/sub/app.txt'));
      const { warnings } = await act({ INPUT_FILES: files });
      expect(warnings[0]).toContain('only empty directories');
      expect(warnings[0]).not.toContain('to upload the files inside');
    });

    it('does not mention directories when nothing matches', async () => {
      const { warnings } = await act({ INPUT_FILES: 'missing' });
      expect(warnings[0]).toBe("🤔 Pattern 'missing' does not match any files.");
    });
  });

  describe('an existing release', () => {
    const branch = { GITHUB_REF: 'refs/heads/main', INPUT_TAG_NAME: 'v1' };
    const target = { INPUT_TARGET_COMMITISH: 'abc' };
    const updating = expect.stringContaining('Updating target_commitish from "main" to "abc"');
    const ignored = expect.stringMatching(
      /tag v1 already exists.*GitHub ignores target_commitish/i,
    );

    it.each([
      ['an unpublished tag', { draft: true }, { ...branch, ...target }, updating, ignored],
      ['a published release', {}, { ...branch, ...target }, ignored, updating],
      ['a draft for the pushed tag', { draft: true }, target, ignored, updating],
    ])('reports a changed target for %s', async (_name, values, inputs, shown, hidden) => {
      releases = [existing({ assets: [], ...values })];
      const { errors, logs } = await act(inputs);
      expect(errors).toEqual([]);
      expect(logs).toContainEqual(shown);
      expect(logs).not.toContainEqual(hidden);
      expect(releases[0].target_commitish).toBe('abc');
      // A rerun has nothing to change.
      expect((await act(inputs)).logs.join()).not.toContain('target_commitish');
    });

    it('is reported as reused, without extra requests', async () => {
      releases = [existing({ assets: [] })];
      const { errors, logs } = await act();
      expect(errors).toEqual([]);
      expect(logs[0]).toMatch(/Release v1 \(id 7\) already exists.*updates it instead of creating/);
      expect(logs.join()).not.toContain('target_commitish');
      expect(trace).toEqual(['GET /repos/owner/new/releases/tags/v1']);
    });

    it('is not mentioned when a release is created', async () => {
      const { logs } = await act(target);
      expect(logs.join()).not.toMatch(/already exists|ignores target_commitish/);
    });
  });
});
