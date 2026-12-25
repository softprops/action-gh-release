import {
  errorMessage,
  expandHomePattern,
  isTag,
  normalizeFilePattern,
  normalizeGlobPattern,
  normalizeTagName,
  parseConfig,
  parseInputFiles,
  paths,
  releaseBody,
  storedAssetName,
  uploadUrl,
  type Config,
} from '../src/util';

import { assert, describe, expect, it } from 'vitest';

describe('util', () => {
  describe('uploadUrl', () => {
    it('strips template', () => {
      assert.equal(
        uploadUrl(
          'https://uploads.github.com/repos/octocat/Hello-World/releases/1/assets{?name,label}',
        ),
        'https://uploads.github.com/repos/octocat/Hello-World/releases/1/assets',
      );
    });

    it('leaves a URL without a template unchanged', () => {
      assert.equal(
        uploadUrl('https://uploads.github.com/repos/octocat/Hello-World/releases/1/assets'),
        'https://uploads.github.com/repos/octocat/Hello-World/releases/1/assets',
      );
    });
  });

  describe('errorMessage', () => {
    it.each([
      [new Error('failed'), 'failed'],
      [{ message: 'failed' }, 'failed'],
      ['failed', 'failed'],
      [42, '42'],
      [null, 'Unknown error'],
      [undefined, 'Unknown error'],
    ])('normalizes unknown thrown values', (error, expected) => {
      expect(errorMessage(error)).toBe(expected);
    });
  });
  describe('parseInputFiles', () => {
    it('parses empty strings', () => {
      assert.deepStrictEqual(parseInputFiles(''), []);
    });
    it('parses comma-delimited strings', () => {
      assert.deepStrictEqual(parseInputFiles('foo,bar'), ['foo', 'bar']);
    });
    it('parses newline and comma-delimited (and then some)', () => {
      assert.deepStrictEqual(parseInputFiles('foo,bar\nbaz,boom,\n\ndoom,loom '), [
        'foo',
        'bar',
        'baz',
        'boom',
        'doom',
        'loom',
      ]);
    });
    it('handles globs with brace groups containing commas', () => {
      assert.deepStrictEqual(parseInputFiles('./**/*.{exe,deb,tar.gz}\nfoo,bar'), [
        './**/*.{exe,deb,tar.gz}',
        'foo',
        'bar',
      ]);
    });
    it('handles single-line brace pattern correctly', () => {
      assert.deepStrictEqual(parseInputFiles('./**/*.{exe,deb,tar.gz}'), [
        './**/*.{exe,deb,tar.gz}',
      ]);
    });
  });
  describe('releaseBody', () => {
    it('uses input body', () => {
      assert.equal(
        'foo',
        releaseBody({
          github_ref: '',
          github_repository: '',
          github_token: '',
          input_body: 'foo',
          input_body_path: undefined,
          input_draft: false,
          input_prerelease: false,
          input_preserve_order: undefined,
          input_files: [],
          input_overwrite_files: undefined,
          input_name: undefined,
          input_tag_name: undefined,
          input_target_commitish: undefined,
          input_discussion_category_name: undefined,
          input_generate_release_notes: false,
          input_make_latest: undefined,
        }),
      );
    });
    it('uses input body path', () => {
      assert.equal(
        'bar',
        releaseBody({
          github_ref: '',
          github_repository: '',
          github_token: '',
          input_body: undefined,
          input_body_path: '__tests__/release.txt',
          input_draft: false,
          input_prerelease: false,
          input_preserve_order: undefined,
          input_files: [],
          input_overwrite_files: undefined,
          input_name: undefined,
          input_tag_name: undefined,
          input_target_commitish: undefined,
          input_discussion_category_name: undefined,
          input_generate_release_notes: false,
          input_make_latest: undefined,
        }),
      );
    });
    it('defaults to body path when both body and body path are provided', () => {
      assert.equal(
        'bar',
        releaseBody({
          github_ref: '',
          github_repository: '',
          github_token: '',
          input_body: 'foo',
          input_body_path: '__tests__/release.txt',
          input_draft: false,
          input_prerelease: false,
          input_preserve_order: undefined,
          input_files: [],
          input_overwrite_files: undefined,
          input_name: undefined,
          input_tag_name: undefined,
          input_target_commitish: undefined,
          input_discussion_category_name: undefined,
          input_generate_release_notes: false,
          input_make_latest: undefined,
        }),
      );
    });
    it('falls back to body when body_path is missing', () => {
      assert.equal(
        releaseBody({
          github_ref: '',
          github_repository: '',
          github_token: '',
          input_body: 'fallback-body',
          input_body_path: '__tests__/does-not-exist.txt',
          input_draft: false,
          input_prerelease: false,
          input_files: [],
          input_overwrite_files: undefined,
          input_preserve_order: undefined,
          input_name: undefined,
          input_tag_name: undefined,
          input_target_commitish: undefined,
          input_discussion_category_name: undefined,
          input_generate_release_notes: false,
          input_make_latest: undefined,
        }),
        'fallback-body',
      );
    });
    it('returns undefined when body_path is missing and body is not provided', () => {
      assert.equal(
        releaseBody({
          github_ref: '',
          github_repository: '',
          github_token: '',
          input_body: undefined,
          input_body_path: '__tests__/does-not-exist.txt',
          input_draft: false,
          input_prerelease: false,
          input_files: [],
          input_overwrite_files: undefined,
          input_preserve_order: undefined,
          input_name: undefined,
          input_tag_name: undefined,
          input_target_commitish: undefined,
          input_discussion_category_name: undefined,
          input_generate_release_notes: false,
          input_make_latest: undefined,
        }),
        undefined,
      );
    });
  });
  describe('strict inputs', () => {
    const booleans = [
      ['draft', undefined],
      ['prerelease', undefined],
      ['preserve_order', undefined],
      ['overwrite_files', undefined],
      ['fail_on_unmatched_files', false],
      ['generate_release_notes', false],
      ['append_body', false],
    ] as const;
    const parse = (name: string, value?: string) =>
      parseConfig(value === undefined ? {} : { [`INPUT_${name.toUpperCase()}`]: value })[
        `input_${name}` as keyof Config
      ];
    const rejection = (env: Record<string, string>): string => {
      try {
        parseConfig(env);
      } catch (error) {
        return errorMessage(error);
      }
      throw new Error('parseConfig accepted the inputs');
    };

    describe.each(booleans)('%s', (name, omitted) => {
      it.each([undefined, ''])('keeps its default for %j', (value) => {
        expect(parse(name, value)).toBe(omitted);
      });
      it.each(['true', 'True', 'TRUE', ' true ', '\ttRuE\r\n'])('accepts %j', (value) => {
        expect(parse(name, value)).toBe(true);
      });
      it.each(['false', 'False', 'FALSE', ' false\n'])('accepts %j', (value) => {
        expect(parse(name, value)).toBe(false);
      });
      it.each(['yes', 'no', 'on', '1', '0', 'truee', 'null', 'legacy', ' ', '\n'])(
        'rejects %j',
        (value) => {
          expect(rejection({ [`INPUT_${name.toUpperCase()}`]: value })).toBe(
            `⚠️ Unsupported input values:\n${name} is ${JSON.stringify(value)}. Accepted: true, false. Example: ${name}: 'yes' -> ${name}: true`,
          );
        },
      );
    });

    it.each([
      [undefined, undefined],
      ['', undefined],
      ['true', 'true'],
      ['True', 'true'],
      [' FALSE ', 'false'],
      ['Legacy\n', 'legacy'],
    ])('reads make_latest %j as %j', (value, expected) => {
      expect(parse('make_latest', value)).toBe(expected);
    });
    it.each(['yes', 'semver', '1', ' '])('rejects make_latest %j', (value) => {
      expect(rejection({ INPUT_MAKE_LATEST: value })).toContain(
        `make_latest is ${JSON.stringify(value)}. Accepted: true, false, legacy. Example: `,
      );
    });

    it.each(['owner/name', 'my-org/.github', 'user_company/a.b-c_d', '-old-/1'])(
      'accepts repository %j',
      (value) => {
        const env = { INPUT_REPOSITORY: value, GITHUB_REPOSITORY: 'current/repo' };
        expect(parseConfig(env).github_repository).toBe(value);
      },
    );
    it.each([undefined, ''])('uses the current repository for %j', (value) => {
      const env = { INPUT_REPOSITORY: value, GITHUB_REPOSITORY: 'current/repo' };
      expect(parseConfig(env).github_repository).toBe('current/repo');
    });
    it.each([
      'name',
      'https://github.com/owner/name',
      'github.com/owner/name',
      'git@github.com:owner/name',
      'owner/name/',
      '/owner/name',
      'owner/',
      'owner/name/releases',
      'owner/name#readme',
      'owner/..',
      '../name',
      'owner name/repo',
      ' owner/name',
      'owner/name\n',
      ' ',
    ])('rejects repository %j', (value) => {
      expect(rejection({ INPUT_REPOSITORY: value, GITHUB_REPOSITORY: 'current/repo' })).toContain(
        `repository is ${JSON.stringify(value)}. Accepted: owner/name. Example: `,
      );
    });

    it('reports every unsupported value in one error', () => {
      const lines = rejection({
        INPUT_REPOSITORY: 'name',
        INPUT_DRAFT: 'yes',
        INPUT_PRERELEASE: 'true',
        INPUT_APPEND_BODY: '1',
        INPUT_MAKE_LATEST: 'newest',
      }).split('\n');
      expect(
        lines
          .slice(1)
          .map((line) => line.split(' ')[0])
          .sort(),
      ).toEqual(['append_body', 'draft', 'make_latest', 'repository']);
    });

    it('bounds and escapes an unsupported value', () => {
      expect(rejection({ INPUT_DRAFT: `x\n::error::y` }).split('\n')).toHaveLength(2);
      const long = rejection({ INPUT_DRAFT: 'secret'.repeat(50) });
      expect(long).toContain('draft is 300 characters long');
      expect(long).not.toContain('secret');
    });
  });

  describe('parseConfig', () => {
    const baseParsedConfig = {
      github_ref: '',
      github_repository: '',
      github_token: '',
      input_working_directory: undefined,
      input_append_body: false,
      input_body: undefined,
      input_body_path: undefined,
      input_draft: undefined,
      input_prerelease: undefined,
      input_preserve_order: undefined,
      input_files: [],
      input_overwrite_files: undefined,
      input_name: undefined,
      input_tag_name: undefined,
      input_fail_on_unmatched_files: false,
      input_target_commitish: undefined,
      input_discussion_category_name: undefined,
      input_generate_release_notes: false,
      input_previous_tag: undefined,
      input_make_latest: undefined,
    };

    it('parses basic config', () => {
      assert.deepStrictEqual(
        parseConfig({
          // note: inputs declared in actions.yml, even when declared not required,
          // are still provided by the actions runtime env as empty strings instead of
          // the normal absent env value one would expect. this breaks things
          // as an empty string !== undefined in terms of what we pass to the api
          // so we cover that in a test case here to ensure undefined values are actually
          // resolved as undefined and not empty strings
          INPUT_TARGET_COMMITISH: '',
          INPUT_DISCUSSION_CATEGORY_NAME: '',
        }),
        baseParsedConfig,
      );
    });

    it('treats an empty draft input as omitted', () => {
      assert.strictEqual(parseConfig({ INPUT_DRAFT: '' }).input_draft, undefined);
    });

    it('parses basic config with commitish', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_TARGET_COMMITISH: 'affa18ef97bc9db20076945705aba8c516139abd',
        }),
        {
          ...baseParsedConfig,
          input_target_commitish: 'affa18ef97bc9db20076945705aba8c516139abd',
        },
      );
    });
    it('supports discussion category names', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_DISCUSSION_CATEGORY_NAME: 'releases',
        }),
        {
          ...baseParsedConfig,
          input_discussion_category_name: 'releases',
        },
      );
    });

    it('supports generating release notes', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_GENERATE_RELEASE_NOTES: 'true',
        }),
        {
          ...baseParsedConfig,
          input_generate_release_notes: true,
        },
      );
    });

    it('supports an explicit previous tag for release notes generation', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_PREVIOUS_TAG: '  v1.2.3  ',
        }),
        {
          ...baseParsedConfig,
          input_previous_tag: 'v1.2.3',
        },
      );
    });

    it('prefers token input over GITHUB_TOKEN', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_DRAFT: 'false',
          INPUT_PRERELEASE: 'true',
          INPUT_PRESERVE_ORDER: 'true',
          GITHUB_TOKEN: 'env-token',
          INPUT_TOKEN: 'input-token',
        }),
        {
          ...baseParsedConfig,
          github_token: 'input-token',
          input_draft: false,
          input_prerelease: true,
          input_preserve_order: true,
        },
      );
    });
    it('falls back to GITHUB_TOKEN when token input is empty', () => {
      assert.deepStrictEqual(
        parseConfig({
          GITHUB_TOKEN: 'env-token',
          INPUT_TOKEN: '   ',
        }),
        {
          ...baseParsedConfig,
          github_token: 'env-token',
        },
      );
    });
    it('uses input token as the source of GITHUB_TOKEN by default', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_DRAFT: 'false',
          INPUT_PRERELEASE: 'true',
          INPUT_TOKEN: 'input-token',
        }),
        {
          ...baseParsedConfig,
          github_token: 'input-token',
          input_draft: false,
          input_prerelease: true,
        },
      );
    });
    it('parses basic config with draft and prerelease', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_DRAFT: 'false',
          INPUT_PRERELEASE: 'true',
        }),
        {
          ...baseParsedConfig,
          input_draft: false,
          input_prerelease: true,
        },
      );
    });
    it('parses basic config where make_latest is passed', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_MAKE_LATEST: 'false',
        }),
        {
          ...baseParsedConfig,
          input_make_latest: 'false',
        },
      );
    });
    it('parses basic config with append_body', () => {
      assert.deepStrictEqual(
        parseConfig({
          INPUT_APPEND_BODY: 'true',
        }),
        {
          ...baseParsedConfig,
          input_append_body: true,
        },
      );
    });

    it('normalizes refs/tags-prefixed input_tag_name values', () => {
      expect(parseConfig({ INPUT_TAG_NAME: 'refs/tags/v1.2.3' }).input_tag_name).toBe('v1.2.3');
    });
  });
  describe('isTag', () => {
    it('returns true for tags', async () => {
      assert.equal(isTag('refs/tags/foo'), true);
    });
    it('returns false for other kinds of refs', async () => {
      assert.equal(isTag('refs/heads/master'), false);
    });
  });

  describe('normalizeTagName', () => {
    it('strips refs/tags/ from explicit tag names', () => {
      assert.equal(normalizeTagName('refs/tags/v1.2.3'), 'v1.2.3');
    });

    it('leaves plain tag names unchanged', () => {
      assert.equal(normalizeTagName('v1.2.3'), 'v1.2.3');
    });
  });

  describe('paths', () => {
    it('resolves files given a set of paths', async () => {
      assert.deepStrictEqual(paths(['tests/data/**/*', 'tests/data/does/not/exist/*']), [
        'tests/data/foo/bar.txt',
      ]);
    });

    it('resolves files relative to working_directory', async () => {
      assert.deepStrictEqual(paths(['data/**/*'], 'tests'), ['tests/data/foo/bar.txt']);
    });

    it('keeps the first match for overlapping and repeated patterns', () => {
      assert.deepStrictEqual(paths(['README.md', 'action.yml', 'README.*', 'action.yml']), [
        'README.md',
        'action.yml',
      ]);
    });
  });

  describe('unmatched patterns', () => {
    const unmatched = (patterns: string[], cwd?: string) => {
      const result: string[] = [];
      paths(patterns, cwd, undefined, result);
      return result;
    };

    it('reports patterns without a file, in input order', () => {
      assert.deepStrictEqual(
        unmatched(['none/*', 'tests/data/**/*', 'tests/data/does/not/exist/*', 'none/*']),
        ['none/*', 'tests/data/does/not/exist/*', 'none/*'],
      );
    });

    it('does not count directories or missing literal names as matches', () => {
      assert.deepStrictEqual(unmatched(['tests/dat*', 'tests', 'missing.txt', 'README.md']), [
        'tests/dat*',
        'tests',
        'missing.txt',
      ]);
    });

    it('counts a pattern whose files an earlier pattern already selected', () => {
      assert.deepStrictEqual(unmatched(['README.md', 'README.*']), []);
    });

    it('resolves patterns relative to working_directory', () => {
      assert.deepStrictEqual(unmatched(['data/**/*', 'data/does/not/exist/*'], 'tests'), [
        'data/does/not/exist/*',
      ]);
    });
  });

  describe('normalizeGlobPattern', () => {
    it('preserves posix-style patterns on non-windows platforms', () => {
      assert.equal(normalizeGlobPattern('./dist/**/*.tgz', 'linux'), './dist/**/*.tgz');
    });

    it('normalizes relative windows-style glob patterns', () => {
      assert.equal(
        normalizeGlobPattern('.\\release-assets\\rssguard-*win7.exe', 'win32'),
        './release-assets/rssguard-*win7.exe',
      );
    });

    it('normalizes absolute windows-style glob patterns', () => {
      assert.equal(
        normalizeGlobPattern('D:\\a\\repo\\build\\packages\\*', 'win32'),
        'D:/a/repo/build/packages/*',
      );
    });
  });

  describe('expandHomePattern', () => {
    it('expands a bare tilde to the provided home directory', () => {
      assert.equal(expandHomePattern('~', '/home/runner'), '/home/runner');
    });

    it('expands posix-style tilde paths', () => {
      assert.equal(expandHomePattern('~/release.txt', '/home/runner'), '/home/runner/release.txt');
    });

    it('leaves non-tilde paths unchanged', () => {
      assert.equal(expandHomePattern('./release.txt', '/home/runner'), './release.txt');
    });
  });

  describe('normalizeFilePattern', () => {
    it('expands tilde paths before globbing', () => {
      assert.equal(
        normalizeFilePattern('~/release-assets/*.tgz', 'linux', '/home/runner'),
        '/home/runner/release-assets/*.tgz',
      );
    });

    it('expands tilde paths and normalizes windows separators', () => {
      assert.equal(
        normalizeFilePattern('~\\release-assets\\*.zip', 'win32', 'C:\\Users\\runner'),
        'C:/Users/runner/release-assets/*.zip',
      );
    });
  });

  describe('storedAssetName', () => {
    // Every row was observed on github.com, except where noted in the testbed table.
    it.each([
      ['plain-1.0_x86+a@b.tar.gz', 'plain-1.0_x86+a@b.tar.gz'],
      ['noext', 'noext'],
      ['John William Doe.bla', 'John.William.Doe.bla'],
      ['pkg_1.0~rc1-1_amd64.deb', 'pkg_1.0.rc1-1_amd64.deb'],
      ['a (1).txt', 'a.1.txt'],
      ['a..b.txt', 'a.b.txt'],
      ['a.~.b.txt', 'a.b.txt'],
      ['~a.txt', 'a.txt'],
      ['a.txt~', 'a.txt'],
      ['.a', 'default.a'],
      ['..a', 'default.a'],
      ['.a~b', 'default.a.b'],
      ['~~~', 'default.'],
      ['( ).txt', 'default.txt'],
      ['é.txt', 'e.txt'],
      ['e\u0301.txt', 'e.txt'],
      ['é', 'default.e'],
      ['ßæøłđþÆŒ.txt', 'ssaeoldthAEOE.txt'],
      ['İı.txt', 'Ii.txt'],
      ['ẞ.txt', 'SS.txt'],
      ['ﬁ.txt', 'default.txt'],
      ['Ａ.txt', 'default.txt'],
      ['x–y.txt', 'x.y.txt'],
      ['中文.txt', 'default.txt'],
      ['中文.a.txt', 'a.txt'],
      ['a.中文', 'default.a'],
      ['日本語-1.0.zip', '-1.0.zip'],
      ['é😀~(1).tar.gz', 'e.1.tar.gz'],
    ])('stores %j as %j', (name, stored) => {
      expect(storedAssetName(name)).toBe(stored);
      // A stored name is stable, so a rerun that uses it matches the same asset.
      if (stored !== 'default.') expect(storedAssetName(stored)).toBe(stored);
    });
  });
});
