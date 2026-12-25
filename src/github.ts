import { GitHub } from '@actions/github/lib/utils';
import { env } from 'node:process';
import type { UploadBody } from './upload-transport';
import { readWithBackoff, sleep, RetryExhaustedError, RetryFailure, withRetries } from './retry';
import {
  asRecord,
  getErrorStatus,
  getValidationErrors,
  hasValidationErrorCode,
  isRateLimited,
} from './api-errors';
import { planAdoption, planCreation, planUpdate } from './metadata';
import { planReleaseAssets, validateAssetPaths } from './assets';
import type { ReplacementGate } from './replacement';
import { currentRepository } from './repository';
import { Config, errorMessage, isTag, normalizeTagName } from './util';

type GitHub = InstanceType<typeof GitHub>;

export interface RemoteAsset extends Record<string, unknown> {
  id: number;
  name: string;
  label?: string | null;
}

export type UploadResponse = { status: number; data: RemoteAsset };

export interface Release {
  id: number;
  url?: string;
  upload_url: string;
  html_url: string;
  tag_name: string;
  name: string | null;
  body?: string | null | undefined;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  assets: RemoteAsset[];
  immutable?: boolean;
  discussion_url?: string;
}

export interface ReleaseResult {
  release: Release;
  created: boolean;
}

type ReleaseMetadataPage = {
  repository: {
    releases: {
      nodes: Array<{ databaseId: number | null; tagName: string } | null>;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

const releaseMetadataQuery = `
  query RecentReleases($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        nodes { databaseId tagName }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

const isRepositoryNotFound = (error: unknown): boolean => {
  const errors = asRecord(error)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((entry) => {
      const detail = asRecord(entry);
      return (
        detail?.type === 'NOT_FOUND' &&
        Array.isArray(detail.path) &&
        detail.path.length === 1 &&
        detail.path[0] === 'repository'
      );
    })
  );
};

type ReleaseNotesParams = {
  owner: string;
  repo: string;
  tag_name: string;
  target_commitish: string | undefined;
  previous_tag_name?: string;
};

type ReleaseMutationParams = {
  owner: string;
  repo: string;
  tag_name: string;
  body: string | undefined;
  draft?: boolean;
  prerelease: boolean | undefined;
  target_commitish: string | undefined;
  discussion_category_name: string | undefined;
  generate_release_notes: boolean | undefined;
  make_latest: 'true' | 'false' | 'legacy' | undefined;
  previous_tag_name?: string;
};

class ReleaseNotesError extends Error {
  readonly status: number | undefined;

  constructor({ owner, repo, tag_name }: ReleaseNotesParams, cause: unknown) {
    const guidance =
      getErrorStatus(cause) === 403 && isPermissionError(cause)
        ? `. ${writeAccessGuidance(owner, repo)}`
        : '';
    super(`Failed to generate release notes for ${tag_name}: ${errorMessage(cause)}${guidance}`, {
      cause,
    });
    this.name = 'ReleaseNotesError';
    this.status = getErrorStatus(cause);
  }
}

type CreateReleaseParams = ReleaseMutationParams & { name: string };
// An update never sends draft, so it cannot revert a publication.
type UpdateReleaseParams = ReleaseMutationParams & {
  release_id: number;
  name?: string;
  draft?: never;
};
class ReleaseWriteError extends Error {
  constructor(
    readonly status: number,
    message: string,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = 'ReleaseWriteError';
  }
}

class ReleaseAccessError extends Error {
  readonly status = 404;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'ReleaseAccessError';
  }
}

const repositoryAccessGuidance = (owner: string, repo: string): string =>
  `Verify that ${owner}/${repo} exists under the expected owner, the token can access it, the repository is selected when using a fine-grained PAT, and the token has Contents: write permission. ${writeAccessGuidance(owner, repo)}`;

// The workflow's own token is limited to its repository, so the remedy differs for another one.
function writeAccessGuidance(owner: string, repo: string): string {
  const target = `${owner}/${repo}`;
  const source = env.GITHUB_REPOSITORY;
  if (!source || source.toLowerCase() === target.toLowerCase())
    return 'If you use github.token, set "permissions: contents: write" on the job.';
  const renamed = source.split('/')[0].toLowerCase() === owner.toLowerCase();
  return `The github.token of ${source} cannot write to ${target}. Pass a PAT with Contents write access to ${target} through the token input.${
    renamed ? ` If ${target} is a former name of ${source}, remove the repository input.` : ''
  }`;
}

const workflowFilesGuidance =
  'If the tagged commit changes files in .github/workflows, GitHub also requires the workflows permission, which github.token cannot have. Pass a PAT with Contents and Workflows write access through the token input.';

// Exclude refusals that a different token would not solve.
function isPermissionError(error: unknown): boolean {
  const status = getErrorStatus(error);
  if (status === 404) return true;
  return status === 403 && !isRateLimited(error) && !/archived/i.test(errorMessage(error));
}

// Adds the likely cause to a denied write. Any other error is returned unchanged.
function writeError(
  action: 'creating' | 'updating',
  owner: string,
  repo: string,
  discussionCategory: string | undefined,
  error: unknown,
): unknown {
  const status = getErrorStatus(error);
  if (status === undefined || !isPermissionError(error)) return error;
  const access =
    status === 404 ? repositoryAccessGuidance(owner, repo) : writeAccessGuidance(owner, repo);
  const discussionGuidance = discussionCategory
    ? ` Also verify that Discussions and the requested category "${discussionCategory}" are enabled.`
    : '';

  return new ReleaseWriteError(
    status,
    `GitHub returned ${status} while ${action} the release. ${access}${discussionGuidance} ${workflowFilesGuidance} GitHub response: ${errorMessage(error)}`,
    error,
  );
}

export type AssetMatcher = (asset: RemoteAsset) => boolean;

export interface Releaser {
  // Known after the first lookup. False for servers that keep uploaded filenames.
  readonly renamesAssets?: boolean;

  getRelease(params: {
    owner: string;
    repo: string;
    release_id: number;
  }): Promise<{ data: Release }>;

  getReleaseByTag(params: { owner: string; repo: string; tag: string }): Promise<{ data: Release }>;

  createRelease(params: CreateReleaseParams): Promise<{ data: Release }>;

  updateRelease(params: UpdateReleaseParams, existingTarget: string): Promise<{ data: Release }>;

  finalizeRelease(params: {
    owner: string;
    repo: string;
    release_id: number;
    make_latest: 'true' | 'false' | 'legacy' | undefined;
    discussion_category_name: string | undefined;
  }): Promise<{ data: Release }>;

  releaseCandidatePages(params: {
    owner: string;
    repo: string;
    tag: string;
    requireReadableMatches?: boolean;
  }): AsyncIterable<{ data: Release[] }>;

  // Undefined when the asset is not visible yet or the server cannot read one asset.
  getReleaseAsset(params: {
    owner: string;
    repo: string;
    release_id: number;
    asset_id: number;
  }): Promise<RemoteAsset | undefined>;

  // Recovery callers need only the first match; implementations may return the full list.
  listReleaseAssets(
    params: { owner: string; repo: string; release_id: number },
    firstMatch?: AssetMatcher,
  ): Promise<RemoteAsset[]>;

  deleteReleaseAsset(params: {
    owner: string;
    repo: string;
    release_id: number;
    asset_id: number;
  }): Promise<void>;

  deleteRelease(params: { owner: string; repo: string; release_id: number }): Promise<void>;

  updateReleaseAsset(params: {
    owner: string;
    repo: string;
    asset_id: number;
    name: string;
    label: string;
  }): Promise<{ data: RemoteAsset }>;

  uploadReleaseAsset(params: {
    url: string;
    size: number;
    mime: string;
    token: string;
    data: UploadBody;
  }): Promise<UploadResponse>;
}

const notesLimit = 125000;

function limitedBody(input: string): string {
  if (input.length <= notesLimit) return input;
  // GitHub counts Unicode code points rather than UTF-16 code units.
  let end = 0;
  for (let count = 0; count < notesLimit && end < input.length; count++) {
    end += input.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return input.slice(0, end);
}

export class GitHubReleaser implements Releaser {
  github: GitHub;
  renamesAssets?: boolean;
  private releaseScopedAssets?: boolean;
  constructor(
    github: GitHub,
    private readonly admission?: ReplacementGate,
  ) {
    this.github = github;
  }

  getRelease(params: {
    owner: string;
    repo: string;
    release_id: number;
  }): Promise<{ data: Release }> {
    return readWithBackoff(() => this.github.rest.repos.getRelease(params));
  }

  async getReleaseByTag(params: {
    owner: string;
    repo: string;
    tag: string;
  }): Promise<{ data: Release }> {
    try {
      const response = await readWithBackoff(() => this.github.rest.repos.getReleaseByTag(params));
      this.observeServer(response.headers);
      return response;
    } catch (error) {
      this.observeServer(asRecord(asRecord(error)?.response)?.headers);
      throw error;
    }
  }

  // GitHub identifies every response. Compatible servers such as Gitea do not.
  private observeServer(headers: unknown) {
    const seen = asRecord(headers);
    if (seen) this.renamesAssets = seen['x-github-request-id'] !== undefined;
  }

  async getReleaseNotes(params: ReleaseNotesParams): Promise<{
    data: {
      name: string;
      body: string;
    };
  }> {
    try {
      // This POST only returns text; GitHub does not save the generated notes.
      return await readWithBackoff(() => this.github.rest.repos.generateReleaseNotes(params));
    } catch (error) {
      throw new ReleaseNotesError(params, error);
    }
  }

  private async prepareReleaseMutation<T extends ReleaseMutationParams>(
    params: T,
  ): Promise<Omit<T, 'previous_tag_name'>> {
    const { previous_tag_name, ...releaseParams } = params;

    if (
      typeof releaseParams.make_latest === 'string' &&
      !['true', 'false', 'legacy'].includes(releaseParams.make_latest)
    ) {
      releaseParams.make_latest = undefined;
    }
    if (releaseParams.generate_release_notes) {
      const releaseNotes = await this.getReleaseNotes({
        owner: releaseParams.owner,
        repo: releaseParams.repo,
        tag_name: releaseParams.tag_name,
        target_commitish: releaseParams.target_commitish,
        previous_tag_name,
      });
      releaseParams.generate_release_notes = false;
      if (releaseParams.body) {
        releaseParams.body = `${releaseParams.body}\n\n${releaseNotes.data.body}`;
      } else {
        releaseParams.body = releaseNotes.data.body;
      }
    }
    releaseParams.body = releaseParams.body
      ? this.truncateReleaseNotes(releaseParams.body)
      : undefined;
    return releaseParams;
  }

  truncateReleaseNotes(input: string): string {
    const body = limitedBody(input);
    if (body !== input) {
      console.warn(`Release notes exceed ${notesLimit} characters; truncating the combined body.`);
    }
    return body;
  }

  async createRelease(params: CreateReleaseParams): Promise<{ data: Release }> {
    return this.github.rest.repos.createRelease(await this.prepareReleaseMutation(params));
  }

  async updateRelease(
    params: UpdateReleaseParams,
    existingTarget: string,
  ): Promise<{ data: Release }> {
    const update = await this.prepareReleaseMutation(params);
    // Note generation needs the resolved target; resending it in the PATCH
    // can require workflow permissions even for an unrelated title change.
    if (update.target_commitish === existingTarget) update.target_commitish = undefined;
    return this.github.rest.repos.updateRelease(update);
  }

  async finalizeRelease(params: {
    owner: string;
    repo: string;
    release_id: number;
    make_latest: 'true' | 'false' | 'legacy' | undefined;
    discussion_category_name: string | undefined;
  }) {
    return await this.github.rest.repos.updateRelease({
      owner: params.owner,
      repo: params.repo,
      release_id: params.release_id,
      draft: false,
      make_latest: params.make_latest,
      discussion_category_name: params.discussion_category_name,
    });
  }

  async *releaseCandidatePages({
    owner,
    repo,
    tag,
    requireReadableMatches,
  }: {
    owner: string;
    repo: string;
    tag: string;
    requireReadableMatches?: boolean;
  }): AsyncIterable<{ data: Release[] }> {
    let cursor: string | null = null;
    do {
      let page: ReleaseMetadataPage;
      try {
        page = await readWithBackoff(() =>
          this.github.graphql<ReleaseMetadataPage>(releaseMetadataQuery, { owner, repo, cursor }),
        );
      } catch (error) {
        // REST-compatible servers such as Gitea may have no GraphQL endpoint.
        if (cursor !== null || ![404, 405, 501].includes(getErrorStatus(error) ?? 0)) {
          throw error;
        }
        // A failed next() keeps its page URL, so a retry never repeats a yielded page.
        const pages = this.github.paginate
          .iterator<Release>(
            this.github.rest.repos.listReleases.endpoint.merge({ owner, repo, per_page: 100 }),
          )
          [Symbol.asyncIterator]();
        while (true) {
          const next = await readWithBackoff(() => pages.next());
          if (next.done) return;
          // Without a tag there is no direct lookup to identify the server.
          if (this.renamesAssets === undefined) this.observeServer(next.value.headers);
          yield next.value;
        }
      }

      if (!page.repository) {
        throw new Error(`Unable to list releases for ${owner}/${repo}`);
      }
      const { nodes, pageInfo } = page.repository.releases;
      const matches: Release[] = [];
      for (const node of nodes) {
        if (node?.tagName !== tag) continue;
        if (node.databaseId === null) throw new Error(`Missing release ID for tag ${tag}`);
        try {
          const { data } = await this.getRelease({
            owner,
            repo,
            release_id: node.databaseId,
          });
          matches.push(data);
        } catch (error) {
          // Another job may have removed this draft since the metadata page was read.
          if (requireReadableMatches || getErrorStatus(error) !== 404) throw error;
        }
      }
      yield { data: matches };
      if (!pageInfo.hasNextPage) return;
      if (!pageInfo.endCursor) throw new Error('Missing release pagination cursor');
      cursor = pageInfo.endCursor;
    } while (true);
  }

  async getReleaseAsset(params: {
    owner: string;
    repo: string;
    release_id: number;
    asset_id: number;
  }): Promise<RemoteAsset | undefined> {
    const { release_id, ...githubParams } = params;
    // Gitea serves assets only below their release. Remember the path that worked.
    const first = this.releaseScopedAssets ?? this.renamesAssets === false;
    for (const scoped of [first, !first]) {
      try {
        const { data } = await readWithBackoff(() =>
          scoped
            ? this.github.request(
                'GET /repos/{owner}/{repo}/releases/{release_id}/assets/{asset_id}',
                params,
              )
            : this.github.rest.repos.getReleaseAsset(githubParams),
        );
        this.releaseScopedAssets = scoped;
        return data;
      } catch (error) {
        if (![404, 405, 501].includes(getErrorStatus(error) ?? 0)) throw error;
      }
    }
    return undefined;
  }

  async listReleaseAssets(
    params: { owner: string; repo: string; release_id: number },
    firstMatch?: AssetMatcher,
  ): Promise<RemoteAsset[]> {
    const route = this.github.rest.repos.listReleaseAssets;
    const options = { ...params, per_page: 100 };
    if (!firstMatch) {
      return this.github.paginate(route, options);
    }
    return this.github.paginate(route, options, ({ data }, done) => {
      const match = data.find(firstMatch);
      if (!match) return [];
      done();
      return [match];
    });
  }

  async deleteReleaseAsset(params: {
    owner: string;
    repo: string;
    release_id: number;
    asset_id: number;
  }): Promise<void> {
    const send = () => this.deleteAssetById(params);
    return this.admission ? this.admission.remove(params, send) : send();
  }

  private async deleteAssetById(params: {
    owner: string;
    repo: string;
    release_id: number;
    asset_id: number;
  }) {
    const { release_id, ...githubParams } = params;
    try {
      await this.github.rest.repos.deleteReleaseAsset({
        ...githubParams,
        ...(this.admission && { request: this.admission.request('delete') }),
      });
    } catch (error: unknown) {
      if (getErrorStatus(error) !== 404) {
        throw error;
      }

      try {
        await this.github.request(
          'DELETE /repos/{owner}/{repo}/releases/{release_id}/assets/{asset_id}',
          { ...params, ...(this.admission && { request: this.admission.request('fallback') }) },
        );
      } catch (fallbackError: unknown) {
        if (this.admission?.isSuspension(fallbackError)) throw fallbackError;
        throw new AggregateError(
          [error, fallbackError],
          `Failed to delete release asset ${params.asset_id}. GitHub endpoint: ${errorMessage(
            error,
          )}; release-scoped endpoint: ${errorMessage(fallbackError)}`,
        );
      }
    }
  }

  async deleteRelease(params: { owner: string; repo: string; release_id: number }): Promise<void> {
    // Never delete through a redirect to a repository that was not checked.
    await this.github.rest.repos.deleteRelease({ ...params, request: { redirect: 'error' } });
  }

  async updateReleaseAsset(params: {
    owner: string;
    repo: string;
    asset_id: number;
    name: string;
    label: string;
  }): Promise<{ data: RemoteAsset }> {
    return await this.github.rest.repos.updateReleaseAsset({
      ...params,
      ...(this.admission && { request: this.admission.request('label') }),
    });
  }

  async uploadReleaseAsset(params: {
    url: string;
    size: number;
    mime: string;
    token: string;
    data: UploadBody;
  }): Promise<UploadResponse> {
    // Fetch computes Content-Length for a snapshot. Supplying it as well
    // duplicates the header. Never let a redirect replay a buffered POST.
    const buffered = Buffer.isBuffer(params.data);
    return this.github.request<RemoteAsset>({
      method: 'POST',
      url: params.url,
      request: this.admission?.request('upload') ?? { redirect: 'error' },
      headers: {
        ...(!buffered && { 'content-length': `${params.size}` }),
        'content-type': params.mime,
        authorization: `token ${params.token}`,
      },
      data: params.data,
    });
  }
}

export const release = async (
  config: Config,
  releaser: Releaser,
  maxRetries: number = 3,
  files: readonly string[] = [],
): Promise<ReleaseResult> => {
  const result = await withRetries('Creating release', maxRetries, (remaining) =>
    releaseAttempt(config, releaser, remaining, files),
  );
  // The response to a metadata update can show that someone else published the draft.
  if (!result.created)
    rejectPublished(config, result.release, ' It was published while this run was updating it.');
  return result;
};

// Uses only what the ordinary reads and responses show. This is a check, not a lock.
function rejectPublished(config: Config, release: Release, note: string = ''): void {
  if (!config.input_fail_on_published_release || release.draft) return;
  const kind = release.prerelease ? 'prerelease' : 'release';
  throw new Error(
    `⚠️ fail_on_published_release is true, but tag ${release.tag_name} already has a published ${kind}: ${release.html_url} (ID ${release.id}).${note} Use a new tag, or remove fail_on_published_release to update the existing release.`,
  );
}

const releaseAttempt = async (
  config: Config,
  releaser: Releaser,
  maxRetries: number,
  files: readonly string[],
): Promise<ReleaseResult | RetryFailure> => {
  const [owner, repo] = config.github_repository.split('/');
  const tag =
    normalizeTagName(config.input_tag_name) ||
    (isTag(config.github_ref) ? config.github_ref.replace('refs/tags/', '') : '');

  if (config.input_generate_release_notes && !tag) {
    throw new Error(
      '⚠️ generate_release_notes needs tag_name: GitHub cannot generate notes for a draft without a tag.',
    );
  }
  if (config.input_generate_release_notes && config.input_previous_tag) {
    console.log(`📝 Generating release notes using previous tag ${config.input_previous_tag}`);
  }
  let _release: Release | undefined;
  try {
    // One listing is enough: a new draft is listed as soon as its create request
    // returns, and a release found only after creating still gets every input.
    _release = await findTagFromReleases(releaser, owner, repo, tag, 1, config.input_name);
  } catch (error) {
    const notFound =
      getErrorStatus(error) === 404 ? '404' : isRepositoryNotFound(error) && 'NOT_FOUND';
    if (notFound) {
      const diagnostic = `GitHub returned ${notFound} while checking existing releases. ${repositoryAccessGuidance(owner, repo)} GitHub response: ${errorMessage(error)}`;
      console.log(`⚠️ ${diagnostic}`);
      throw new ReleaseAccessError(diagnostic, error);
    }
    console.log(`⚠️ Unexpected error fetching GitHub release for tag ${tag}: ${error}`);
    throw error;
  }

  if (_release) rejectPublished(config, _release);

  // Reject names the provider cannot tell apart before creating or editing anything.
  validateAssetPaths(files, releaser.renamesAssets !== false);

  if (_release === undefined) {
    return createRelease(tag, config, releaser, owner, repo, maxRetries, files);
  }

  try {
    const existingRelease = _release;
    console.log(
      `Release ${existingRelease.name || '(unnamed)'} (id ${existingRelease.id}) already exists ${tag ? `for tag ${tag}` : 'as a draft without a tag'}. This run updates it instead of creating a new one.`,
    );

    const update = planUpdate(config, tag, config.input_body, existingRelease);
    return {
      release: await updateExisting(config, releaser, owner, repo, existingRelease, update, files),
      created: false,
    };
  } catch (error) {
    if (error instanceof ReleaseNotesError) throw error;
    if (getErrorStatus(error) !== 404) {
      console.log(`⚠️ Unexpected error updating GitHub release for tag ${tag}: ${error}`);
      throw error;
    }

    // A PATCH 404 can also mean a rejected write. Check the original ID
    // (even for older drafts), then look for a concurrent replacement.
    let original;
    try {
      original = await releaser.getRelease({ owner, repo, release_id: _release.id });
    } catch (lookupError) {
      if (getErrorStatus(lookupError) !== 404) throw lookupError;
    }
    if (original || (await findTagFromReleases(releaser, owner, repo, tag, 0))) throw error;
    const matches = await recentReleasesByTag(releaser, owner, repo, tag, config.input_name, {
      requireReadableMatches: true,
    });
    if (matches.length) throw error;

    return createRelease(tag, config, releaser, owner, repo, maxRetries, files);
  }
};

async function updateExisting(
  config: Config,
  releaser: Releaser,
  owner: string,
  repo: string,
  existingRelease: Release,
  update: Omit<UpdateReleaseParams, 'owner' | 'repo' | 'release_id'> | undefined,
  files: readonly string[],
): Promise<Release> {
  if (!update) {
    console.log(
      `Release ${existingRelease.tag_name} metadata is unchanged; skipping the release update`,
    );
    return existingRelease;
  }

  // Avoid applying unrelated metadata edits when the asset plan is already invalid.
  const overwrite = config.input_overwrite_files !== false;
  const renames = releaser.renamesAssets;
  const planned = files.length
    ? planReleaseAssets(files, existingRelease, overwrite, renames)
    : undefined;
  if (update.target_commitish !== existingRelease.target_commitish) {
    // A published release always has its tag. Only a draft can still create one.
    const { tag_name } = update;
    const ownTag =
      config.github_ref === `refs/tags/${tag_name}` &&
      env.GITHUB_REPOSITORY?.toLowerCase() === `${owner}/${repo}`.toLowerCase();
    console.log(
      existingRelease.draft && !ownTag
        ? `Updating target_commitish from "${existingRelease.target_commitish}" to "${update.target_commitish}". GitHub ignores it if the tag already exists.`
        : `Tag ${tag_name} already exists and is not moved: GitHub ignores target_commitish "${update.target_commitish}" for an existing tag.`,
    );
  }
  let release: { data: Release };
  try {
    release = await releaser.updateRelease(
      { owner, repo, release_id: existingRelease.id, ...update },
      existingRelease.target_commitish,
    );
  } catch (error) {
    if (error instanceof ReleaseNotesError) throw error;
    throw writeError('updating', owner, repo, update.discussion_category_name, error);
  }
  if (planned) {
    if (release.data.id !== existingRelease.id)
      throw new Error('Release ID changed during metadata update');
    const refreshed = planReleaseAssets(files, release.data, overwrite, renames);
    for (const file of files) {
      if (planned.get(file)?.id !== refreshed.get(file)?.id) {
        throw new Error(
          `Release asset identity changed during metadata update: ${file}. Check the inventory before retrying.`,
        );
      }
    }
  }
  return existingRelease.immutable === true ? { ...release.data, immutable: true } : release.data;
}

/**
 * Publishes a draft after all artifacts have been uploaded.
 *
 * @param config - Release configuration as specified by user
 * @param releaser - The GitHub API wrapper for release operations
 * @param release - The existing release to be finalized
 * @param releaseWasCreated - Whether this run created the draft and may remove it
 */
export const finalizeRelease = async (
  config: Config,
  releaser: Releaser,
  release: Release,
  releaseWasCreated: boolean = false,
): Promise<Release> => {
  if (config.input_draft === true || release.draft === false) {
    return release;
  }

  const [owner, repo] = config.github_repository.split('/');
  const params = { owner, repo, release_id: release.id };
  const publish = async () => {
    const { data } = await releaser.finalizeRelease({
      ...params,
      make_latest: config.input_make_latest,
      discussion_category_name: config.input_discussion_category_name,
    });
    // A connection lost inside the body can still resolve, without a release.
    if (data?.id !== release.id || data.draft !== false)
      throw new Error('The response did not confirm the published release');
    return data;
  };

  try {
    return await publish();
  } catch (error) {
    if (isTagCreationBlockedError(error) && releaseWasCreated) {
      return rejectBlockedTag(releaser, owner, repo, release);
    }
    if (!isAmbiguousWrite(error)) {
      const rejected = publicationRejected(owner, repo, release, error);
      if (getErrorStatus(error) !== 422 || isTagCreationBlockedError(error)) throw rejected;
      // GitHub rejects a request that overlaps another run publishing this draft.
      // Accept that result, but never send the request again.
      const current = await observePublication(config, releaser, params, release).catch(() => {
        throw rejected;
      });
      if (current.draft) throw rejected;
      rejectPublished(config, current, ' Another run published it.');
      const unapplied = [
        config.input_make_latest && 'make_latest',
        current.prerelease !== release.prerelease && 'prerelease',
      ].filter(Boolean);
      console.warn(
        `⚠️ Another run published release ${release.id} first.${unapplied.length ? ` The ${unapplied.join(' and ')} setting of this run may not be applied.` : ''} Publish each release from one job, or use a concurrency group.`,
      );
      return current;
    }
    console.warn(
      `⚠️ No confirmation that release ${release.id} was published (${writeOutcome(error)}). Checking its state...`,
    );
  }

  let current = await observePublication(config, releaser, params, release);
  if (!current.draft) return current;

  // Two matching reads show an untouched draft. Publishing is a single state
  // change on this ID, so one more request cannot publish anything else.
  console.log(`Release ${release.id} is still an unchanged draft; publishing it once more...`);
  try {
    return await publish();
  } catch (error) {
    // The first request may have been applied late, even if this one was rejected.
    current = await observePublication(config, releaser, params, release);
    if (!current.draft) return current;
    if (!isAmbiguousWrite(error)) throw publicationRejected(owner, repo, release, error);
    throw new Error(
      `Could not publish release ${release.id} for tag ${release.tag_name}; it is still a draft with its assets uploaded. Rerun this step or publish it from the releases page. Last response: ${writeOutcome(error)}.`,
      { cause: error },
    );
  }
};

// The provider may have applied the write: no response, a timeout or a server error.
function isAmbiguousWrite(error: unknown): boolean {
  const status = getErrorStatus(error);
  return status === undefined || status === 408 || status >= 500;
}

// Server errors can carry unrelated diagnostics. Report the outcome, not the body.
function writeOutcome(error: unknown): string {
  const status = getErrorStatus(error);
  return status !== undefined && asRecord(error)?.response ? `HTTP ${status}` : 'no response';
}

// A client error is definitive, so GitHub's validation message is the useful part.
function publicationRejected(owner: string, repo: string, release: Release, error: unknown): Error {
  const guidance = isPermissionError(error)
    ? ` ${writeAccessGuidance(owner, repo)} ${workflowFilesGuidance}`
    : '';
  const reason = errorMessage(error).replace(/\s+/g, ' ').slice(0, 1000);
  return new Error(
    `Could not publish release ${release.id} for tag ${release.tag_name} (HTTP ${getErrorStatus(error)}).${guidance} GitHub response: ${reason}`,
    { cause: error },
  );
}

/**
 * Reads the release by ID after an unconfirmed publication. Returns it once it is
 * published, or when it is still the same draft on two reads a second apart.
 * Fails when the state cannot be read or no longer matches what this run prepared.
 */
async function observePublication(
  config: Config,
  releaser: Releaser,
  params: { owner: string; repo: string; release_id: number },
  expected: Release,
): Promise<Release> {
  const uncertain = (reason: string, cause?: unknown) =>
    new Error(
      `Publication of release ${expected.id} for tag ${expected.tag_name} is unconfirmed: ${reason}. Inspect the release before rerunning.`,
      { cause },
    );
  for (let attempt = 0; ; attempt++) {
    let current: Release;
    try {
      current = (await releaser.getRelease(params)).data;
    } catch (error) {
      const status = getErrorStatus(error);
      throw uncertain(
        status === 404
          ? 'it no longer exists'
          : `its state could not be read (${writeOutcome(error)})`,
        error,
      );
    }
    const identity = ['id', 'tag_name'] as const;
    const changed = (
      current.draft ? ([...identity, 'target_commitish', 'prerelease'] as const) : identity
    ).find((field) => current[field] !== expected[field]);
    if (changed) throw uncertain(`its ${changed} changed`);
    if (!current.draft) {
      if (config.input_discussion_category_name && !current.discussion_url)
        console.warn(`⚠️ Release ${current.id} was published without a linked discussion.`);
      return current;
    }
    if (attempt > 0) return current;
    await sleep(1000);
  }
}

async function rejectBlockedTag(
  releaser: Releaser,
  owner: string,
  repo: string,
  release: Release,
): Promise<never> {
  let cleanupResult = `Deleted draft release ${release.id} to avoid leaving an orphaned draft release.`;
  try {
    console.log(
      `🧹 Deleting draft release ${release.id} for tag ${release.tag_name} because tag creation is blocked by repository rules...`,
    );
    await releaser.deleteRelease({ owner, repo, release_id: release.id });
  } catch (cleanupError) {
    console.warn(`error deleting orphan draft release ${release.id}: ${cleanupError}`);
    cleanupResult = `Failed to delete draft release ${release.id}; manual cleanup may still be required.`;
  }
  throw new Error(
    `Tag creation for ${release.tag_name} is blocked by repository rules. ${cleanupResult}`,
  );
}

/**
 * Finds a release by tag name.
 *
 * Uses the direct getReleaseByTag API for O(1) lookup. Because GitHub does not
 * expose draft releases through that endpoint, a 404 falls back to a bounded
 * scan of recent releases and briefly retries in case the listing is not yet
 * consistent.
 *
 * Without a tag only the name identifies a draft, so there is no direct lookup
 * and more than one draft with that name is an error.
 *
 * @param releaser - The GitHub API wrapper for release operations
 * @param owner - The owner of the repository
 * @param repo - The name of the repository
 * @param tag - The tag name to search for
 * @param listingAttempts - The maximum number of listing attempts after a direct 404
 * @param name - The release name, which identifies a draft only when the tag is empty
 * @returns The release with the given tag name, or undefined if no release with that tag name is found
 */
export async function findTagFromReleases(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  listingAttempts: number = 1,
  name?: string | null,
): Promise<Release | undefined> {
  if (tag) {
    try {
      const { data: release } = await releaser.getReleaseByTag({ owner, repo, tag });
      return release;
    } catch (error) {
      if (getErrorStatus(error) !== 404) {
        throw error;
      }
    }
  }

  if (listingAttempts <= 0) {
    return undefined;
  }

  const attempts = Math.max(1, listingAttempts);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let recentReleases = await recentReleasesByTag(releaser, owner, repo, tag, name);
    if (!tag && recentReleases.length > 1) {
      // Overlapping runs remove their duplicate drafts within a few requests.
      await sleep(CREATED_RELEASE_DISCOVERY_RETRY_DELAY_MS);
      recentReleases = await recentReleasesByTag(releaser, owner, repo, tag, name);
      if (recentReleases.length > 1) throw ambiguousDrafts(recentReleases);
    }
    const canonicalRelease = pickCanonicalRelease(recentReleases, undefined);
    if (canonicalRelease) {
      return canonicalRelease;
    }

    if (attempt < attempts - 1) {
      await sleep(CREATED_RELEASE_DISCOVERY_RETRY_DELAY_MS);
    }
  }

  return undefined;
}

const CREATED_RELEASE_DISCOVERY_RETRY_DELAY_MS = 1000;
const RECENT_RELEASE_SCAN_PAGES = 2;

function ambiguousDrafts(drafts: Release[]): Error {
  const kind = drafts[0].name ? `named "${drafts[0].name}" without a tag` : 'without a tag or name';
  const ids = drafts.map(({ id }) => id).join(', ');
  return new Error(
    `Found ${drafts.length} drafts ${kind} (IDs ${ids}), so the one to update is unclear. Set tag_name, or delete or rename the extra drafts.`,
  );
}

// Without a tag, only drafts with the same name match. A missing name can be null or empty.
async function recentReleasesByTag(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  name: string | null | undefined,
  options?: { requireReadableMatches: boolean },
): Promise<Release[]> {
  const matches: Release[] = [];
  let pages = 0;

  for await (const page of releaser.releaseCandidatePages({ owner, repo, tag, ...options })) {
    matches.push(
      ...page.data.filter(
        (release) => release.tag_name === tag && (tag || (release.name || '') === (name || '')),
      ),
    );
    pages += 1;

    if (pages >= RECENT_RELEASE_SCAN_PAGES) {
      break;
    }
  }

  return matches;
}

function pickCanonicalRelease(
  releases: Release[],
  releaseByTag: Release | undefined,
): Release | undefined {
  if (releaseByTag && releases.some((release) => release.id === releaseByTag.id)) {
    return releaseByTag;
  }

  if (releases.length === 0) {
    return releaseByTag;
  }

  return [...releases].sort((left, right) => {
    if (left.draft !== right.draft) {
      return Number(left.draft) - Number(right.draft);
    }

    return left.id - right.id;
  })[0];
}

async function cleanupCreatedDuplicateDraftRelease(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  canonicalReleaseId: number,
  createdRelease: Release,
): Promise<boolean> {
  if (
    createdRelease.id === canonicalReleaseId ||
    !createdRelease.draft ||
    createdRelease.assets.length > 0
  ) {
    return false;
  }

  try {
    console.log(`🧹 Removing duplicate draft release ${createdRelease.id} for tag ${tag}...`);
    await releaser.deleteRelease({
      owner,
      repo,
      release_id: createdRelease.id,
    });
    return true;
  } catch (error) {
    console.warn(`error deleting duplicate release ${createdRelease.id}: ${error}`);
    return false;
  }
}

async function canonicalizeCreatedRelease(
  config: Config,
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  createdRelease: Release,
  maxRetries: number,
): Promise<Release> {
  const attempts = Math.max(maxRetries, 1);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // Poll only a successful but still-empty discovery. The adapter already
    // exhausted its read budget or rejected a non-retryable error.
    const releaseByTag = await findTagFromReleases(releaser, owner, repo, tag, 0);
    // Compare names as stored, in case the provider changed the requested one.
    let recentReleases = await recentReleasesByTag(releaser, owner, repo, tag, createdRelease.name);
    if (!tag) {
      // A newer draft belongs to a concurrent run that will adopt ours. Adopting
      // it as well would let both runs delete the draft the other one uses.
      recentReleases = recentReleases.filter(({ id }) => id <= createdRelease.id);
    }

    // Either read alone can show a release that someone else published, even our own draft.
    const published =
      config.input_fail_on_published_release &&
      [releaseByTag, ...recentReleases].find(
        (release) =>
          release && !release.draft && (createdRelease.draft || release.id !== createdRelease.id),
      );
    const canonicalRelease = published || pickCanonicalRelease(recentReleases, releaseByTag);
    if (canonicalRelease) {
      if (canonicalRelease.id !== createdRelease.id && !published) {
        console.log(
          `↪️ Using release ${canonicalRelease.id} for tag ${tag} instead of duplicate draft ${createdRelease.id}`,
        );
      }

      const refreshedCreatedRelease = recentReleases.find(
        (release) => release.id === createdRelease.id,
      );
      const removed =
        !!refreshedCreatedRelease &&
        (await cleanupCreatedDuplicateDraftRelease(
          releaser,
          owner,
          repo,
          tag,
          canonicalRelease.id,
          refreshedCreatedRelease,
        ));
      if (published) {
        const leftover =
          published.id === createdRelease.id
            ? ' This run created it as a draft, but did not publish it.'
            : ` This run also created release ${createdRelease.id} and did not delete it. Delete it if you do not need it.`;
        rejectPublished(config, published, removed ? '' : leftover);
      }
      return canonicalRelease;
    }

    if (attempt < attempts) {
      console.log(
        `Release ${createdRelease.id} is not yet discoverable by tag ${tag}, retrying... (${
          attempts - attempt
        } retries remaining)`,
      );
      await sleep(CREATED_RELEASE_DISCOVERY_RETRY_DELAY_MS);
    }
  }

  console.log(
    `⚠️ Continuing with newly created release ${createdRelease.id} because tag ${tag} is still not discoverable`,
  );
  return createdRelease;
}

async function createRelease(
  tag: string,
  config: Config,
  releaser: Releaser,
  owner: string,
  repo: string,
  maxRetries: number,
  files: readonly string[],
): Promise<ReleaseResult | RetryFailure> {
  const creation = planCreation(config, tag, config.input_body);
  const {
    tag_name,
    target_commitish,
    discussion_category_name,
    name,
    body,
    draft,
    prerelease,
    generate_release_notes,
    make_latest,
  } = creation;
  let commitMessage: string = '';
  if (target_commitish) {
    commitMessage = ` using commit "${target_commitish}"`;
  }
  console.log(`👩‍🏭 Creating new GitHub release for tag ${tag_name}${commitMessage}...`);
  let createdRelease: Release;
  try {
    createdRelease = (await releaser.createRelease({ owner, repo, ...creation })).data;
  } catch (error: unknown) {
    if (error instanceof ReleaseNotesError) throw error;
    const errorStatus = getErrorStatus(error);
    if (errorStatus === 422 && hasValidationErrorCode(error, 'already_exists')) {
      console.log('⚠️ Release already exists (race condition detected).');
      return new RetryFailure(error);
    }
    if (errorStatus === 401 || errorStatus === 429) throw error;
    if (errorStatus !== 403 && errorStatus !== 404 && errorStatus !== 422) {
      // A lost response does not authorize a second POST. Only accept a visible
      // matching result; ownership is uncertain, so never clean it up as ours.
      if (errorStatus !== undefined && errorStatus >= 500 && errorStatus < 600) {
        const found = await findTagFromReleases(releaser, owner, repo, tag, maxRetries, name);
        if (found)
          rejectPublished(
            config,
            found,
            ' The response to the create request was lost, so this run may have created it.',
          );
        if (
          found &&
          found.tag_name === tag &&
          (found.name || '') === name &&
          found.draft === draft &&
          found.prerelease === Boolean(prerelease) &&
          !generate_release_notes &&
          (found.body ?? '') === limitedBody(body ?? '') &&
          (!target_commitish || found.target_commitish === target_commitish) &&
          !discussion_category_name &&
          make_latest === undefined
        ) {
          return { release: found, created: false };
        }
      }
      throw new RetryExhaustedError(
        'Creating release',
        1,
        Number.isInteger(errorStatus) ? errorStatus : undefined,
        error,
      );
    }

    console.log(`⚠️ GitHub release failed with status: ${errorStatus}`);
    console.log(errorMessage(error));
    switch (errorStatus) {
      case 403:
        console.log('Skip retry — GitHub refused to create the release');
        break;

      case 404:
        console.log('Skip retry — GitHub could not find the repository or refused the token');
        break;

      case 422:
        console.log('Skip retry - validation failed');
        break;
    }
    throw writeError('creating', owner, repo, discussion_category_name, error);
  }

  // The duplicate cleanup below deletes by ID, so it needs the current name.
  [owner, repo] = currentRepository(`${owner}/${repo}`, createdRelease).split('/');
  // A failure reconciling a confirmed POST is never a create failure.
  const canonical = await canonicalizeCreatedRelease(
    config,
    releaser,
    owner,
    repo,
    tag_name,
    createdRelease,
    maxRetries,
  );
  if (canonical.id === createdRelease.id) return { release: canonical, created: true };

  // The adopted release predates this request, so it lacks the requested metadata.
  // Our duplicate is already gone: if this fails, a rerun finds only the adopted
  // release and applies the same update. Never create another release here.
  const update = planAdoption(config, tag, config.input_body, createdRelease.body, canonical);
  try {
    return {
      release: await updateExisting(config, releaser, owner, repo, canonical, update, files),
      created: false,
    };
  } catch (error) {
    console.log(
      `⚠️ Release ${canonical.id} for tag ${tag} was found after creating a duplicate, and updating it did not finish. Inspect it before rerunning this step.`,
    );
    throw error;
  }
}

function isTagCreationBlockedError(error: unknown): boolean {
  if (getErrorStatus(error) !== 422) {
    return false;
  }

  return getValidationErrors(error).some((validationError) => {
    const errorRecord = asRecord(validationError);
    return (
      errorRecord?.field === 'pre_receive' &&
      typeof errorRecord.message === 'string' &&
      errorRecord.message.includes('creations being restricted')
    );
  });
}
