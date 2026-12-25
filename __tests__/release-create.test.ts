import { getOctokit } from '@actions/github';
import { createServer, type Server } from 'http';
import { type AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitHubReleaser, release, type Release } from '../src/github';
import { parseConfig, type Config } from '../src/util';

type CapturedRequest = {
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
};

const closeServer = async (server: Server): Promise<void> => {
  server.closeIdleConnections();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
};

describe('a draft without a tag', () => {
  const draft = {
    id: 7,
    tag_name: '',
    name: 'dev nightly',
    body: 'notes',
    draft: true,
    prerelease: false,
    target_commitish: 'main',
    upload_url: '',
    html_url: '',
    assets: [],
  } satisfies Release;
  it.each([
    ['main nightly', '', true],
    ['dev nightly', '', false],
    ['main nightly', 'v1', false],
  ])('named %j with tag %j warns about reuse: %s', async (name, tag, warns) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const existing = { ...draft, tag_name: tag };
    const releaser = {
      getReleaseByTag: vi.fn().mockRejectedValue({ status: 404 }),
      releaseCandidatePages: async function* () {
        yield { data: [existing] };
      },
      updateRelease: vi.fn().mockResolvedValue({ data: { ...existing, name } }),
    } as unknown as GitHubReleaser;
    const config = parseConfig({
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_REF: 'refs/heads/main',
      INPUT_DRAFT: 'true',
      INPUT_NAME: name,
      INPUT_TAG_NAME: tag,
    });
    await expect(release(config, releaser)).resolves.toMatchObject({ created: false });
    const messages = warn.mock.calls.flat().join('\n');
    warn.mockRestore();
    if (warns) expect(messages).toMatch(/updates the existing draft "dev nightly" \(7\)/);
    else expect(messages).toBe('');
  });
});

describe('release mutation transport', () => {
  let server: Server;
  let baseUrl: string;
  const requests: CapturedRequest[] = [];
  const releases = new Map<string, Omit<Release, 'name'> & { name?: string | null }>();
  const routes: string[] = [];
  const postCreateReads: number[] = [];

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      routes.push(`${request.method} ${url.pathname}`);
      const tagMatch = url.pathname.match(/^\/repos\/owner\/remote\/releases\/tags\/(.+)$/);
      if (request.method === 'GET' && tagMatch) {
        const release = releases.get(decodeURIComponent(tagMatch[1]));
        if (release?.tag_name.startsWith('after-post-')) {
          const status = Number(release.tag_name.slice('after-post-'.length));
          postCreateReads.push(status);
          if (status === 429) response.setHeader('retry-after', '120');
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ message: 'post-create lookup denied' }));
          return;
        }
        response.writeHead(release ? 200 : 404, { 'content-type': 'application/json' });
        response.end(JSON.stringify(release ?? { message: 'Not Found' }));
        return;
      }

      if (request.method === 'POST' && url.pathname === '/graphql') {
        const nodes = Array.from(releases.values())
          .filter((r) => !r.tag_name.startsWith('after-post-'))
          .map(({ id, tag_name }) => ({
            databaseId: id,
            tagName: tag_name,
          }));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: {
              repository: {
                releases: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          }),
        );
        return;
      }

      const idMatch = url.pathname.match(/^\/repos\/owner\/remote\/releases\/(\d+)$/);
      if (request.method === 'GET' && idMatch) {
        const release = [...releases.values()].find(({ id }) => id === Number(idMatch[1]));
        response.writeHead(release ? 200 : 404, { 'content-type': 'application/json' });
        response.end(JSON.stringify(release ?? { message: 'Not Found' }));
        return;
      }

      const generateNotes = url.pathname === '/repos/owner/remote/releases/generate-notes';
      if (
        (request.method === 'POST' &&
          (generateNotes || url.pathname === '/repos/owner/remote/releases')) ||
        (request.method === 'PATCH' && idMatch)
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        requests.push({
          path: url.pathname,
          authorization: request.headers.authorization,
          contentType: request.headers['content-type'],
          body,
        });
        const tag = String(body.tag_name);
        if (generateNotes) {
          if (body.previous_tag_name === 'missing') {
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ message: 'Previous tag not found' }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ name: 'Generated title', body: 'Fresh notes' }));
          return;
        }
        if (idMatch) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ...releases.get(tag), ...body }));
          return;
        }
        const createdRelease: Release = {
          id: requests.length,
          upload_url: `http://127.0.0.1/uploads/${requests.length}`,
          html_url: `http://127.0.0.1/releases/${requests.length}`,
          tag_name: tag,
          name: String(body.name),
          body: typeof body.body === 'string' ? body.body : null,
          target_commitish: 'main',
          draft: Boolean(body.draft),
          prerelease: Boolean(body.prerelease),
          assets: [],
        };
        releases.set(tag, createdRelease);
        if (tag === 'lost-long-body') {
          request.socket.destroy();
          return;
        }
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify(createdRelease));
        return;
      }

      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ message: `Unexpected route ${request.method} ${url.pathname}` }),
      );
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await closeServer(server);
  });

  it.each([true, false])(
    'stops before PATCH or creation when generating notes returns 404 (existing: %s)',
    async (existing) => {
      const tag = existing ? 'existing-notes' : 'new-notes';
      if (existing) {
        releases.set(tag, {
          id: 101,
          tag_name: tag,
          name: tag,
          target_commitish: 'main',
          draft: false,
          prerelease: false,
          upload_url: `${baseUrl}/uploads/101`,
          html_url: `${baseUrl}/releases/101`,
          assets: [],
        });
      }
      const config = parseConfig({
        GITHUB_REPOSITORY: 'owner/remote',
        INPUT_TAG_NAME: tag,
        INPUT_GENERATE_RELEASE_NOTES: 'true',
        INPUT_PREVIOUS_TAG: 'missing',
      });
      const releaser = new GitHubReleaser(getOctokit('not-a-real-token', { baseUrl }));
      const start = routes.length;
      await expect(release(config, releaser, 1)).rejects.toMatchObject({
        message: expect.stringMatching(/generat.*release notes.*Previous tag not found/i),
        cause: { status: 404 },
      });
      expect(routes.slice(start)).toEqual([
        `GET /repos/owner/remote/releases/tags/${tag}`,
        ...(existing ? [] : ['POST /graphql']),
        'POST /repos/owner/remote/releases/generate-notes',
      ]);
    },
  );

  it.each([
    [403, 1],
    [429, 1],
    [503, 3],
  ])(
    'does not restart exhausted %i reads after creation',
    async (status, attempts) => {
      const tag = `after-post-${status}`;
      const config = parseConfig({ GITHUB_REPOSITORY: 'owner/remote', INPUT_TAG_NAME: tag });
      const client = new GitHubReleaser(getOctokit('fixture', { baseUrl }));
      const start = routes.length;
      const result = await release(config, client).catch((error: unknown) => error);
      expect(postCreateReads.filter((s) => s === status)).toHaveLength(attempts);
      expect(result).toMatchObject({ status });
      expect(
        routes.slice(start).filter((r) => r === 'POST /repos/owner/remote/releases'),
      ).toHaveLength(1);
      expect(routes.at(-1)).toBe(`GET /repos/owner/remote/releases/tags/${tag}`);
    },
    12000,
  );

  it('compares a lost create receipt with the exact truncated Unicode payload', async () => {
    const body = 'x'.repeat(124999) + '🧪';
    const config = parseConfig({
      GITHUB_REPOSITORY: 'owner/remote',
      INPUT_TAG_NAME: 'lost-long-body',
      INPUT_BODY: body + 'z',
    });
    const client = new GitHubReleaser(getOctokit('fixture', { baseUrl }));
    const start = requests.length;
    const result = await release(config, client, 1);
    expect(requests.slice(start)).toHaveLength(1);
    expect(result.created).toBe(false);
    expect(result.release.body === body).toBe(true);
  });

  it('defaults an unnamed new release to its tag', async () => {
    const config = parseConfig({
      GITHUB_REPOSITORY: 'owner/remote',
      INPUT_TAG_NAME: 'new-release',
      INPUT_NAME: '',
    });
    const releaser = new GitHubReleaser(getOctokit('not-a-real-token', { baseUrl }));
    await release(config, releaser, 1);
    expect(requests.at(-1)).toMatchObject({
      path: '/repos/owner/remote/releases',
      body: { name: 'new-release' },
    });
  });

  it.each([
    { existing: null, input: undefined, target: undefined },
    { existing: undefined, input: undefined, target: undefined },
    { existing: '', input: '', target: undefined },
    { existing: 'Manual title', input: undefined, target: 'new-target' },
    { existing: 'Manual title', input: '', target: undefined },
    { existing: null, input: 'Explicit title', target: undefined },
    { existing: 'Old title', input: 'Explicit title', target: 'new-target' },
  ])('patches only requested titles: %j', async ({ existing, input, target }) => {
    releases.set('latest', {
      id: 73,
      upload_url: 'upload',
      html_url: 'html',
      tag_name: 'latest',
      name: existing,
      body: 'Old notes',
      target_commitish: 'original-target',
      draft: false,
      prerelease: false,
      assets: [],
    });
    const config = parseConfig({
      GITHUB_REPOSITORY: 'owner/remote',
      INPUT_TAG_NAME: 'latest',
      INPUT_NAME: input,
      INPUT_TARGET_COMMITISH: target,
      INPUT_GENERATE_RELEASE_NOTES: 'true',
      INPUT_PREVIOUS_TAG: 'previous',
    });
    const releaser = new GitHubReleaser(getOctokit('not-a-real-token', { baseUrl }));
    const start = requests.length;
    await release(config, releaser, 1);
    const mutations = requests.slice(start);
    expect(mutations).toMatchObject([
      {
        path: '/repos/owner/remote/releases/generate-notes',
        body: { target_commitish: target ?? 'original-target', previous_tag_name: 'previous' },
      },
      {
        path: '/repos/owner/remote/releases/73',
        body: { body: 'Fresh notes', generate_release_notes: false },
      },
    ]);
    const patch = mutations[1].body;
    expect(patch).not.toHaveProperty('previous_tag_name');
    if (target) expect(patch.target_commitish).toBe(target);
    else expect(patch).not.toHaveProperty('target_commitish');
    if (input) expect(patch.name).toBe(input);
    else expect(patch).not.toHaveProperty('name');
  });

  it('serializes user-facing category inputs through the real Octokit request path', async () => {
    const parsedEmptyCategory = parseConfig({
      INPUT_DISCUSSION_CATEGORY_NAME: '',
    }).input_discussion_category_name;
    expect(parsedEmptyCategory).toBeUndefined();

    const cases: Array<{
      name: string;
      categoryProperty: 'absent' | 'present';
      category: string | undefined;
      expectedCategory: string | undefined;
    }> = [
      {
        name: 'absent-category',
        categoryProperty: 'absent',
        category: undefined,
        expectedCategory: undefined,
      },
      {
        name: 'undefined-category',
        categoryProperty: 'present',
        category: undefined,
        expectedCategory: undefined,
      },
      {
        name: 'empty-input-category',
        categoryProperty: 'present',
        category: parsedEmptyCategory,
        expectedCategory: undefined,
      },
      {
        name: 'valid-category',
        categoryProperty: 'present',
        category: 'Announcements',
        expectedCategory: 'Announcements',
      },
    ];

    for (const testCase of cases) {
      const config: Config = {
        github_token: 'not-a-real-token',
        github_ref: 'refs/heads/main',
        github_repository: 'owner/remote',
        input_tag_name: testCase.name,
        input_name: `Release ${testCase.name}`,
        input_files: [],
        input_draft: false,
        input_prerelease: true,
        input_fail_on_unmatched_files: false,
        input_generate_release_notes: false,
        input_append_body: false,
        input_make_latest: undefined,
      };
      if (testCase.categoryProperty === 'present') {
        config.input_discussion_category_name = testCase.category;
      }

      const releaser = new GitHubReleaser(
        getOctokit(config.github_token, {
          baseUrl,
        }),
      );
      await expect(release(config, releaser, 1)).resolves.toMatchObject({
        release: { tag_name: testCase.name },
        created: true,
      });

      const request = requests.at(-1);
      expect(request).toMatchObject({
        path: '/repos/owner/remote/releases',
        authorization: 'token not-a-real-token',
        contentType: 'application/json; charset=utf-8',
        body: {
          tag_name: testCase.name,
          name: `Release ${testCase.name}`,
          draft: false,
          prerelease: true,
          generate_release_notes: false,
        },
      });
      if (testCase.expectedCategory) {
        expect(request?.body.discussion_category_name).toBe(testCase.expectedCategory);
      } else {
        expect(request?.body).not.toHaveProperty('discussion_category_name');
      }
    }
  });
});
