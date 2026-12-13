import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

const script = resolve('scripts/update-tag.mjs');
const version = 'v3.1.0';
const major = 'refs/tags/v3';
const release = `refs/tags/${version}`;

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), 'update-tag-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const origin = join(cwd, 'origin.git');
  // Do not inherit a checkout, hooks, URL rewrites, signing settings or credentials.
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Publisher',
    GIT_AUTHOR_EMAIL: 'publisher@example.invalid',
    GIT_COMMITTER_NAME: 'Publisher',
    GIT_COMMITTER_EMAIL: 'publisher@example.invalid',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const remote = (...args: string[]) => git(`--git-dir=${origin}`, ...args);
  git('init', '-q', '-b', 'master');
  git('init', '-q', '--bare', '-b', 'master', origin);
  git('remote', 'add', 'origin', origin);
  git('commit', '-q', '--allow-empty', '-m', 'previous');
  git('tag', '-a', 'v2', '-m', 'frozen');
  git('tag', '-a', 'v3', '-m', 'previous');
  const expected = git('rev-parse', major);
  const previous = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'qualified');
  const commit = git('rev-parse', 'HEAD');
  git('tag', '-a', version, '-m', 'qualified');
  git('push', '-q', 'origin', '--tags');
  const promote = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });
  return { cwd, origin, git, remote, expected, previous, commit, promote };
}

describe('floating v3 promotion', () => {
  it('sends one non-deleting update for the qualified commit, not HEAD or other tags', () => {
    const { origin, git, remote, promote, commit, expected } = repository();
    git('commit', '-q', '--allow-empty', '-m', 'unqualified');
    git('config', 'push.followTags', 'true');
    git('tag', '-a', 'private', '-m', 'unpublished', commit);
    writeFileSync(join(origin, 'hooks/pre-receive'), '#!/bin/sh\ncat >>updates\n', { mode: 0o755 });
    const result = promote(version, commit, expected);
    expect(result.status, result.stderr).toBe(0);
    const next = remote('rev-parse', major);
    expect(readFileSync(join(origin, 'updates'), 'utf8')).toBe(`${expected} ${next} ${major}\n`);
    expect(remote('cat-file', '-p', major)).toContain(`object ${commit}\ntype commit\ntag v3\n`);
    expect(remote('rev-parse', `${major}^{commit}`)).toBe(commit);
    expect(remote('rev-parse', release)).toBe(git('rev-parse', release));
    expect(remote('rev-parse', 'refs/tags/v2')).toBe(git('rev-parse', 'refs/tags/v2'));
    expect(git('rev-parse', major)).toBe(expected);
  });

  it('rejects missing, ambiguous, wrong-major, peeled or mismatched inputs', () => {
    const { remote, promote, commit, previous, expected } = repository();
    for (const args of [
      [],
      [version, commit],
      ['v2.6.2', commit, expected],
      [version, 'HEAD', expected],
      [version, commit, previous],
      [version, previous, expected],
    ]) {
      expect(promote(...args).status).toBe(1);
      expect(remote('rev-parse', major)).toBe(expected);
    }
  });

  it('rejects lightweight tags even when the supplied IDs match', () => {
    const { git, remote, promote, commit, previous, expected } = repository();
    remote('update-ref', major, previous);
    expect(promote(version, commit, previous).status).toBe(1);
    expect(remote('rev-parse', major)).toBe(previous);
    remote('update-ref', major, expected);
    remote('update-ref', release, commit);
    git('update-ref', release, commit);
    expect(promote(version, commit, expected).status).toBe(1);
    expect(remote('rev-parse', major)).toBe(expected);
  });

  it('rejects a replaced release annotation even at the qualified commit', () => {
    const { remote, promote, commit, expected } = repository();
    remote('tag', '-fa', version, '-m', 'replacement', commit);
    expect(promote(version, commit, expected).status).toBe(1);
    expect(remote('rev-parse', major)).toBe(expected);
  });

  it('preserves a competing v3 annotation written after inspection but before push advertisement', () => {
    const { cwd, git, remote, promote, commit, expected, previous } = repository();
    // A pre-push hook would run after advertisement, when even a plain force push can lose the race.
    writeFileSync(
      join(cwd, 'race'),
      `#!/bin/sh\nset -e\ngit --git-dir="$1" tag -fa v3 -m concurrent ${previous} >&2\nexec git receive-pack "$1"\n`,
    );
    git('config', 'remote.origin.receivepack', 'sh ./race');
    const result = promote(version, commit, expected);
    expect(result.status, result.stderr).toBe(1);
    expect(remote('cat-file', '-p', major)).toContain('\n\nconcurrent');
    expect(remote('rev-parse', `${major}^{commit}`)).toBe(previous);
    expect(git('rev-parse', major)).toBe(expected);
  });

  it('detects a release annotation replaced during the push without rolling back v3', () => {
    const { origin, remote, promote, commit, expected } = repository();
    writeFileSync(
      join(origin, 'hooks/post-receive'),
      `#!/bin/sh\ngit tag -fa ${version} -m concurrent ${commit}\n`,
      { mode: 0o755 },
    );
    const result = promote(version, commit, expected);
    expect(result.status, result.stderr).toBe(1);
    expect(remote('cat-file', '-p', release)).toContain('\n\nconcurrent');
    expect(remote('rev-parse', `${major}^{commit}`)).toBe(commit);
  });
});
