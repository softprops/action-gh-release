import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getOctokit } from '@actions/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planAssets, validateAssetPaths } from '../src/assets';
import { GitHubReleaser, release } from '../src/github';
import { parseConfig } from '../src/util';

const asset = (id: number, name: string, label: string | null = null) => ({ id, name, label });

describe('planAssets with provider filename normalization', () => {
  it.each([
    ['its restored label', [asset(5, 'a.b.txt', 'a~b.txt')]],
    ['no label', [asset(5, 'a.b.txt')]],
    [
      'an unrelated asset sharing the label',
      [asset(4, 'z', 'a~b.txt'), asset(5, 'a.b.txt', 'a~b.txt')],
    ],
  ])('replaces the stored name with %s', (_, assets) => {
    expect(planAssets(['dir/a~b.txt'], assets, true).get('dir/a~b.txt')?.id).toBe(5);
  });

  it.each([
    ['a label for another file', [asset(5, 'a.b.txt', 'a#b.txt')]],
    ['a label on another name', [asset(5, 'other.txt', 'a~b.txt')]],
    ['two stored names', [asset(5, 'a.b.txt', 'a~b.txt'), asset(6, 'a.b.txt')]],
    ['a repeated ID', [asset(5, 'a.b.txt', 'a~b.txt'), asset(5, 'z.txt')]],
    ['a name that differs in case', [asset(5, 'A.b.txt')]],
  ])('refuses %s', (_, assets) => {
    expect(() => planAssets(['a~b.txt'], assets, true)).toThrow(
      /Ambiguous release asset a~b\.txt|GitHub would store a~b\.txt as a\.b\.txt/,
    );
  });

  it.each([
    ['another script', '中文.txt', asset(5, 'default.txt', '한국어.txt')],
    ['other punctuation', 'app (1).zip', asset(5, 'app.1.zip', 'app~1.zip')],
    ['another case', 'app.zip', asset(5, 'App.zip')],
  ])('does not skip or replace a different file from %s', (_, file, existing) => {
    for (const overwrite of [true, false]) {
      expect(() => planAssets([file], [existing], overwrite)).toThrow(/collision|Ambiguous/);
    }
  });

  it.each([null, 'app (1).zip', 'Windows installer'])(
    'skips an existing renamed asset with label %j',
    (label) => {
      const targets = planAssets(['app (1).zip'], [asset(5, 'app.1.zip', label)], false);
      expect(targets.get('app (1).zip')?.id).toBe(5);
    },
  );

  it('skips but never replaces an asset that differs in case and is labeled with the filename', () => {
    const existing = asset(5, 'app.zip', 'App.zip');
    expect(planAssets(['App.zip'], [existing], false).get('App.zip')?.id).toBe(5);
    expect(() => planAssets(['App.zip'], [existing], true)).toThrow(/Ambiguous/);
  });

  it('uses exact names for servers that keep them', () => {
    const assets = [asset(5, 'a~b.txt'), asset(6, 'a.b.txt'), asset(7, 'A.b.txt')];
    const files = ['a~b.txt', 'a.b.txt'];
    const targets = planAssets(files, assets, true, false);
    expect(files.map((file) => targets.get(file)?.id)).toEqual([5, 6]);
    expect(planAssets(['c~d.txt'], [asset(8, 'c.d.txt')], true, false).size).toBe(0);
  });
});

describe('local names that a provider cannot tell apart', () => {
  const pairs = [
    ['a~b.txt', 'x/a.b.txt'],
    ['中文.txt', '한국어.txt'],
    ['App.zip', 'x/app.zip'],
    ['.config', 'default.config'],
  ];

  it.each(pairs)('distinguishes %s and %s only without renaming', (left, right) => {
    expect(() => validateAssetPaths([left, right], true)).toThrow(/collision/);
    expect(() => validateAssetPaths([left, right], false)).not.toThrow();
  });

  describe('before a release mutation', () => {
    let server: Server;
    let baseUrl: string;
    let github: boolean;
    let writes: string[];
    beforeEach(async () => {
      writes = [];
      server = createServer((request, response) => {
        const headers = {
          'content-type': 'application/json',
          ...(github && { 'x-github-request-id': 'fixture' }),
        };
        if (request.method === 'GET') {
          response.writeHead(200, headers);
          response.end(
            JSON.stringify({
              id: 1,
              tag_name: 'v1',
              name: 'v1',
              draft: false,
              body: '',
              assets: [],
            }),
          );
          return;
        }
        writes.push(request.method!);
        response.writeHead(200, headers);
        response.end(JSON.stringify({ id: 1, tag_name: 'v1', name: 'edited', assets: [] }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(() => new Promise((resolve) => server.close(resolve)));

    it.each([true, false])('GitHub response identity: %s', async (identified) => {
      github = identified;
      const releaser = new GitHubReleaser(getOctokit('fixture', { baseUrl }));
      const config = parseConfig({
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_REF: 'refs/tags/v1',
        INPUT_NAME: 'edited',
      });
      const result = release(config, releaser, 1, ['a~b.txt', 'a.b.txt']);
      if (identified) {
        await expect(result).rejects.toThrow(/collision.*a~b\.txt and a\.b\.txt/);
        expect(writes).toEqual([]);
      } else {
        await expect(result).resolves.toMatchObject({ created: false });
        expect(writes).toEqual(['PATCH']);
      }
      expect(releaser.renamesAssets).toBe(identified);
    });
  });
});
