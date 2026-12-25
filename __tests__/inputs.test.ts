import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Payload = Record<string, unknown>;

describe('inputs through run()', () => {
  let server: Server;
  let run: () => Promise<void>;
  let dir: string;
  let requests: string[];
  let release: Payload;
  let onRequest: () => void;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      onRequest();
      requests.push(`${request.method} ${request.url}`);
      let text = '';
      for await (const chunk of request) text += chunk;
      if (request.method === 'PATCH') Object.assign(release, JSON.parse(text));
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(release));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // @actions/github reads the API URL when it is first imported.
    vi.stubEnv('GITHUB_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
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
    dir = mkdtempSync(join(tmpdir(), 'inputs-'));
    requests = [];
    onRequest = () => undefined;
    // An unpublished release, so an ordinary run ends by publishing it.
    release = {
      id: 7,
      tag_name: 'v1',
      name: 'v1',
      body: '',
      target_commitish: 'main',
      draft: true,
      prerelease: false,
      upload_url: 'unused',
      html_url: 'https://example.test/releases/7',
      assets: [],
    };
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('INPUT_')) vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const act = async (inputs: Record<string, string>) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const env = {
      GITHUB_OUTPUT: output,
      GITHUB_REF: 'refs/tags/v1',
      GITHUB_REPOSITORY: 'owner/repo',
      INPUT_TOKEN: 'fixture',
      ...inputs,
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const exitCode = process.exitCode;
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run();
    // A rejected input must fail the step under test, not the test runner.
    process.exitCode = exitCode;
    const lines = write.mock.calls.map(([text]) => String(text));
    const errors = lines.filter((text) => text.startsWith('::error::'));
    write.mockRestore();
    return {
      errors,
      warnings: [
        ...warn.mock.calls.map(([text]) => String(text)),
        ...lines.filter((text) => text.startsWith('::warning::')),
      ],
      outputs: readFileSync(output, 'utf8'),
    };
  };

  const expectRejected = async (inputs: Record<string, string>, ...texts: string[]) => {
    const { errors, outputs } = await act(inputs);
    expect(errors).toHaveLength(1);
    for (const text of texts) expect(errors[0]).toContain(text);
    expect(outputs).toBe('');
    expect(requests).toEqual([]);
  };

  const expectReleased = async (inputs: Record<string, string>, expected: Payload) => {
    const result = await act(inputs);
    expect(result.errors).toEqual([]);
    expect(release).toMatchObject(expected);
    expect(result.outputs).toContain('https://example.test/releases/7');
    return result;
  };

  it.each([
    'draft',
    'prerelease',
    'preserve_order',
    'overwrite_files',
    'fail_on_unmatched_files',
    'fail_on_published_release',
    'generate_release_notes',
    'append_body',
    'make_latest',
    'repository',
  ])('rejects an unsupported %s before any request', async (name) => {
    await expectRejected({ [`INPUT_${name.toUpperCase()}`]: 'yes' }, `${name} is "yes"`);
  });

  it('rejects several unsupported values with one error', async () => {
    await expectRejected(
      { INPUT_DRAFT: 'yes', INPUT_MAKE_LATEST: 'newest', INPUT_REPOSITORY: 'https://x/owner/repo' },
      'draft is "yes"',
      'make_latest is "newest"',
      'repository is "https://x/owner/repo"',
    );
  });

  it.each<[string, Record<string, string>, Payload]>([
    ['omitted inputs', {}, { draft: false, prerelease: false }],
    ['empty inputs', { INPUT_DRAFT: '', INPUT_MAKE_LATEST: '', INPUT_FILES: '' }, { draft: false }],
    ['a draft', { INPUT_DRAFT: ' True ' }, { draft: true }],
    ['a prerelease', { INPUT_PRERELEASE: 'TRUE' }, { prerelease: true, draft: false }],
    ['make_latest', { INPUT_MAKE_LATEST: ' Legacy' }, { make_latest: 'legacy', draft: false }],
  ])('releases with %s', async (_name, inputs, expected) => {
    await expectReleased(inputs, expected);
  });

  it('releases to another repository', async () => {
    await expectReleased({ INPUT_REPOSITORY: 'other/.github' }, { draft: false });
    for (const request of requests) expect(request).toContain(' /repos/other/.github/releases/');
  });

  it.each<[string, Record<string, string>]>([
    ['omitted', {}],
    ['empty', { INPUT_FILES: '' }],
    ['only separators', { INPUT_FILES: ' \n,\r\n , ' }],
  ])('warns about strict matching when files is %s', async (_name, inputs) => {
    const { warnings } = await expectReleased(
      { INPUT_FAIL_ON_UNMATCHED_FILES: 'true', ...inputs },
      { draft: false },
    );
    expect(warnings).toEqual([expect.stringContaining('files is empty, so no files are uploaded')]);
  });

  it.each<[string, Record<string, string>]>([
    ['without files or the flag', {}],
    ['without files and the flag off', { INPUT_FAIL_ON_UNMATCHED_FILES: 'false', INPUT_FILES: '' }],
    [
      'with a matching file that is already attached',
      {
        INPUT_FAIL_ON_UNMATCHED_FILES: 'true',
        INPUT_FILES: 'README.md',
        INPUT_OVERWRITE_FILES: 'false',
      },
    ],
  ])('releases %s', async (_name, inputs) => {
    release.assets = [{ id: 1, name: 'README.md', size: 1 }];
    await expectReleased(inputs, { draft: false });
  });

  it.each<[string, string, string, Record<string, string>]>([
    ['is missing', 'missing.md', 'ENOENT', {}],
    ['is a directory', '.', 'EISDIR', {}],
    ['is missing and body is blank', 'missing.md', 'ENOENT', { INPUT_BODY: ' \n' }],
  ])('fails when body_path %s', async (_name, file, code, inputs) => {
    const path = join(dir, file);
    await expectRejected(
      { INPUT_BODY_PATH: path, ...inputs },
      `body_path "${path}" (${code})`,
      'resolved from the workspace, not from working_directory',
    );
  });

  it('releases generated notes with a warning when body_path is missing', async () => {
    release.body = 'generated';
    const { warnings } = await expectReleased(
      { INPUT_BODY_PATH: join(dir, 'missing.md'), INPUT_GENERATE_RELEASE_NOTES: 'true' },
      { draft: false, body: 'generated' },
    );
    expect(warnings).toEqual([expect.stringContaining('(ENOENT). The release gets only the')]);
    expect(requests).toContain('POST /repos/owner/repo/releases/generate-notes');
  });

  it('does not look for body_path in working_directory', async () => {
    writeFileSync(join(dir, 'only-here.md'), 'notes');
    await expectRejected(
      { INPUT_BODY_PATH: 'only-here.md', INPUT_WORKING_DIRECTORY: dir },
      'body_path "only-here.md" (ENOENT)',
    );
  });

  it('falls back to body with a warning when body_path is missing', async () => {
    const { warnings } = await expectReleased(
      { INPUT_BODY_PATH: join(dir, 'missing.md'), INPUT_BODY: 'fallback' },
      { draft: false, body: 'fallback' },
    );
    expect(warnings).toEqual([expect.stringContaining("(ENOENT). Falling back to 'body' input.")]);
  });

  it('publishes the notes that body_path held before the first request', async () => {
    const path = join(dir, 'notes.md');
    writeFileSync(path, 'original');
    onRequest = () => rmSync(path, { force: true });
    const { warnings } = await expectReleased(
      { INPUT_BODY_PATH: path, INPUT_BODY: 'unused' },
      { draft: false, body: 'original' },
    );
    expect(warnings).toEqual([]);
  });
});
