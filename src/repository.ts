import { defaults } from '@actions/github/lib/utils';
import type { Release } from './github';

/**
 * GitHub redirects requests for a former repository name, but asset deletions must
 * never follow a redirect. The release that was read names its current repository.
 *
 * Only the owner and name are used, and only from the URL of this release on the
 * configured API. Anything else keeps the given name, so a deletion still fails
 * safely if it is redirected.
 */
export function currentRepository(repository: string, release: Release): string {
  const { url, id } = release;
  const prefix = `${defaults.baseUrl}/repos/`;
  const suffix = `/releases/${id}`;
  if (!url?.startsWith(prefix) || !url.endsWith(suffix)) return repository;
  const current = url.slice(prefix.length, -suffix.length);
  const renamed =
    /^[\w.-]+\/[\w.-]+$/.test(current) && current.toLowerCase() !== repository.toLowerCase();
  return renamed ? current : repository;
}
