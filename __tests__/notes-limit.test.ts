import { getOctokit } from '@actions/github';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHubReleaser } from '../src/github';

const releaser = new GitHubReleaser(getOctokit('fixture'));
const prefix = 'a'.repeat(124999);

afterEach(() => vi.restoreAllMocks());

it.each(['x', '🧪'])('retains the last accepted character %s', (last) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const accepted = prefix + last;
  expect(releaser.truncateReleaseNotes(accepted) === accepted).toBe(true);
  expect(warn).not.toHaveBeenCalled();
  expect(releaser.truncateReleaseNotes(accepted + 'x') === accepted).toBe(true);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('125000'));
});

it('does not split a surrogate pair at the previous cutoff', () => {
  const accepted = 'a'.repeat(124998) + '🧪z';
  expect(releaser.truncateReleaseNotes(accepted) === accepted).toBe(true);
});
