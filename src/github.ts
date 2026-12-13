import { GitHub } from '@actions/github/lib/utils';
import { open, type FileHandle } from 'fs/promises';
import { lookup } from 'mime-types';
import { basename } from 'path';
import { inspect } from 'node:util';
import { alignAssetName, Config, errorMessage, isTag, normalizeTagName, releaseBody } from './util';

type GitHub = InstanceType<typeof GitHub>;

type UploadChunk = ArrayBuffer | Uint8Array<ArrayBufferLike>;
type UploadBody = ReadableStream<Uint8Array<ArrayBufferLike>>;
type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null ? (value as UnknownRecord) : undefined;

const getErrorStatus = (error: unknown): number | undefined => {
  const errorRecord = asRecord(error);
  if (typeof errorRecord?.status === 'number') {
    return errorRecord.status;
  }

  const response = asRecord(errorRecord?.response);
  return typeof response?.status === 'number' ? response.status : undefined;
};

const getResponseData = (error: unknown): UnknownRecord | undefined => {
  const response = asRecord(asRecord(error)?.response);
  return asRecord(response?.data);
};

const getErrorMessage = (error: unknown): string | undefined => {
  const message = asRecord(error)?.message;
  return typeof message === 'string' ? message : undefined;
};

const getRequestUrl = (error: unknown): string | undefined => {
  const request = asRecord(asRecord(error)?.request);
  return typeof request?.url === 'string' ? request.url : undefined;
};

const getValidationErrors = (error: unknown): unknown[] => {
  const errors = getResponseData(error)?.errors;
  return Array.isArray(errors) ? errors : [];
};

const hasValidationErrorCode = (error: unknown, code: string): boolean =>
  asRecord(getValidationErrors(error)[0])?.code === code;

const fileUploadStream = (fileHandle: FileHandle): UploadBody => {
  const source = fileHandle.readableWebStream() as ReadableStream<UploadChunk>;
  return source.pipeThrough(
    new TransformStream<UploadChunk, Uint8Array<ArrayBufferLike>>({
      transform(chunk, controller) {
        controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      },
    }),
  );
};

export interface Release {
  id: number;
  upload_url: string;
  html_url: string;
  tag_name: string;
  name: string | null;
  body?: string | null | undefined;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  assets: Array<{ id: number; name: string; label?: string | null }>;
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
  draft: boolean | undefined;
  prerelease: boolean | undefined;
  target_commitish: string | undefined;
  discussion_category_name: string | undefined;
  generate_release_notes: boolean | undefined;
  make_latest: 'true' | 'false' | 'legacy' | undefined;
  previous_tag_name?: string;
};

class ReleaseNotesError extends Error {
  readonly status: number | undefined;

  constructor(tag: string, cause: unknown) {
    super(`Failed to generate release notes for ${tag}: ${errorMessage(cause)}`, { cause });
    this.name = 'ReleaseNotesError';
    this.status = getErrorStatus(cause);
  }
}

type CreateReleaseParams = ReleaseMutationParams & { name: string };
type UpdateReleaseParams = ReleaseMutationParams & { release_id: number; name?: string };
class ReleaseCreationError extends Error {
  readonly status = 404;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'ReleaseCreationError';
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
  `Verify that ${owner}/${repo} exists under the expected owner, the token can access it, the repository is selected when using a fine-grained PAT, and the token has Contents: write permission.`;

const releaseCreation404Message = (
  owner: string,
  repo: string,
  discussionCategory: string | undefined,
  error: unknown,
): string => {
  const discussionGuidance = discussionCategory
    ? ` Also verify that Discussions and the requested category "${discussionCategory}" are enabled.`
    : '';

  return `GitHub returned 404 while creating the release. ${repositoryAccessGuidance(owner, repo)}${discussionGuidance} GitHub response: ${errorMessage(error)}`;
};

type AssetMatcher = (asset: { id: number; name: string; label?: string | null }) => boolean;

export interface Releaser {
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

  // Recovery callers need only the first match; implementations may return the full list.
  listReleaseAssets(
    params: { owner: string; repo: string; release_id: number },
    firstMatch?: AssetMatcher,
  ): Promise<Array<{ id: number; name: string; label?: string | null; [key: string]: any }>>;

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
  }): Promise<{ data: any }>;

  uploadReleaseAsset(params: {
    url: string;
    size: number;
    mime: string;
    token: string;
    data: UploadBody;
  }): Promise<{ status: number; data: any }>;
}

export class GitHubReleaser implements Releaser {
  github: GitHub;
  constructor(github: GitHub) {
    this.github = github;
  }

  getRelease(params: {
    owner: string;
    repo: string;
    release_id: number;
  }): Promise<{ data: Release }> {
    return readWithBackoff(() => this.github.rest.repos.getRelease(params));
  }

  getReleaseByTag(params: {
    owner: string;
    repo: string;
    tag: string;
  }): Promise<{ data: Release }> {
    return readWithBackoff(() => this.github.rest.repos.getReleaseByTag(params));
  }

  async getReleaseNotes(params: ReleaseNotesParams): Promise<{
    data: {
      name: string;
      body: string;
    };
  }> {
    try {
      return await this.github.rest.repos.generateReleaseNotes(params);
    } catch (error) {
      throw new ReleaseNotesError(params.tag_name, error);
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
    const limit = 125000;
    if (input.length <= limit) return input;

    // GitHub counts Unicode code points rather than UTF-16 code units.
    let end = 0;
    for (let count = 0; count < limit && end < input.length; count++) {
      end += input.codePointAt(end)! > 0xffff ? 2 : 1;
    }
    if (end === input.length) return input;
    console.warn(`Release notes exceed ${limit} characters; truncating the combined body.`);
    return input.slice(0, end);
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
        yield* this.github.paginate.iterator(
          this.github.rest.repos.listReleases.endpoint.merge({ owner, repo, per_page: 100 }),
        );
        return;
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

  async listReleaseAssets(
    params: { owner: string; repo: string; release_id: number },
    firstMatch?: AssetMatcher,
  ): Promise<Array<{ id: number; name: string; label?: string | null; [key: string]: any }>> {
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
    const { release_id, ...githubParams } = params;
    try {
      await this.github.rest.repos.deleteReleaseAsset(githubParams);
    } catch (error: unknown) {
      if (getErrorStatus(error) !== 404) {
        throw error;
      }

      try {
        await this.github.request(
          'DELETE /repos/{owner}/{repo}/releases/{release_id}/assets/{asset_id}',
          params,
        );
      } catch (fallbackError: unknown) {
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
    await this.github.rest.repos.deleteRelease(params);
  }

  async updateReleaseAsset(params: {
    owner: string;
    repo: string;
    asset_id: number;
    name: string;
    label: string;
  }): Promise<{ data: any }> {
    return await this.github.rest.repos.updateReleaseAsset(params);
  }

  async uploadReleaseAsset(params: {
    url: string;
    size: number;
    mime: string;
    token: string;
    data: UploadBody;
  }): Promise<{ status: number; data: any }> {
    return this.github.request({
      method: 'POST',
      url: params.url,
      headers: {
        'content-length': `${params.size}`,
        'content-type': params.mime,
        authorization: `token ${params.token}`,
      },
      data: params.data,
    });
  }
}

export const mimeOrDefault = (path: string): string => {
  return lookup(path) || 'application/octet-stream';
};

const releaseAssetMatchesName = (
  name: string,
  asset: { name: string; label?: string | null },
): boolean => asset.name === name || asset.name === alignAssetName(name) || asset.label === name;

const isReleaseAssetUpdateNotFound = (error: unknown): boolean => {
  const errorStatus = getErrorStatus(error);
  const requestUrl = getRequestUrl(error);
  const message = getErrorMessage(error);
  const isReleaseAssetRequest =
    typeof requestUrl === 'string' &&
    (/\/releases\/assets\//.test(requestUrl) || /\/releases\/\d+\/assets(?:\?|$)/.test(requestUrl));

  return (
    errorStatus === 404 &&
    (isReleaseAssetRequest ||
      (typeof message === 'string' && message.includes('update-a-release-asset')))
  );
};

const isImmutableReleaseAssetUploadFailure = (error: unknown): boolean => {
  const errorStatus = getErrorStatus(error);
  const message = getResponseData(error)?.message ?? getErrorMessage(error);

  return errorStatus === 422 && /immutable release/i.test(String(message));
};

const immutableReleaseAssetUploadMessage = (
  name: string,
  prerelease: boolean | undefined,
): string =>
  prerelease
    ? `Cannot upload asset ${name} to an immutable release. GitHub only allows asset uploads before a release is published, but draft prereleases publish with the release.published event instead of release.prereleased. If you need prereleases with assets on an immutable-release repository, keep the release as a draft with draft: true, then publish it later from that draft and subscribe downstream workflows to release.published.`
    : `Cannot upload asset ${name} to an immutable release. GitHub only allows asset uploads before a release is published, so upload assets to a draft release before you publish it.`;

export const upload = async (
  config: Config,
  releaser: Releaser,
  url: string,
  path: string,
  currentAssets: Array<{ id: number; name: string; label?: string | null }>,
  releaseId: number,
  replacedAssetIds?: Set<number>,
): Promise<any> => {
  const [owner, repo] = config.github_repository.split('/');
  const name = basename(path);
  const currentAsset = currentAssets.find(
    // GitHub can rewrite uploaded asset names, so compare against both the raw name
    // GitHub returns and the restored label we set when available.
    (currentAsset) => releaseAssetMatchesName(name, currentAsset),
  );
  if (currentAsset && config.input_overwrite_files === false) {
    console.log(`Asset ${name} already exists and overwrite_files is false...`);
    return null;
  }
  const mime = mimeOrDefault(path);
  const endpoint = new URL(url);
  endpoint.searchParams.append('name', name);
  const findReleaseAsset = async (matches: AssetMatcher, attempts: number = 3) => {
    if (releaseId === undefined) {
      return undefined;
    }

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const latestAssets = await releaser.listReleaseAssets(
        { owner, repo, release_id: releaseId },
        matches,
      );
      const latestAsset = latestAssets.find(matches);
      if (latestAsset) {
        return latestAsset;
      }

      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    return undefined;
  };
  // Keep preparation and deletion errors out of POST recovery. A retry opens a fresh handle.
  const prepare = async (previous?: { id: number }) => {
    if (previous && (!Number.isSafeInteger(previous.id) || previous.id <= 0)) {
      throw new Error(`Invalid release asset ID for ${name}; refusing to delete`);
    }
    const fh = await open(path);
    try {
      const info = await fh.stat();
      if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
      if (previous) {
        console.log(`♻️ Deleting previously uploaded asset ${name}...`);
        await releaser.deleteReleaseAsset({
          owner,
          repo,
          release_id: releaseId,
          asset_id: previous.id,
        });
      }
      return { fh, size: info.size };
    } catch (error) {
      await fh.close();
      throw error;
    }
  };
  const uploadAsset = async ({ fh, size }: { fh: FileHandle; size: number }) => {
    try {
      console.log(`⬆️ Uploading ${name}...`);
      return await releaser.uploadReleaseAsset({
        url: endpoint.toString(),
        size,
        mime,
        token: config.github_token,
        data: fileUploadStream(fh),
      });
    } finally {
      await fh.close();
    }
  };

  const maybeRestoreAssetLabel = async (uploadedAsset: {
    id?: number;
    name?: string;
    label?: string | null;
    [key: string]: any;
  }) => {
    if (!uploadedAsset.name || uploadedAsset.name === name || !uploadedAsset.id) {
      return uploadedAsset;
    }

    console.log(`✏️ Restoring asset label to ${name}...`);

    const updateAssetLabel = async (assetId: number) => {
      const { data } = await releaser.updateReleaseAsset({
        owner,
        repo,
        asset_id: assetId,
        name: uploadedAsset.name!,
        label: name,
      });
      return data;
    };

    try {
      return await updateAssetLabel(uploadedAsset.id);
    } catch (error: unknown) {
      const errorStatus = getErrorStatus(error);

      if (errorStatus === 404 && releaseId !== undefined) {
        try {
          const latestAsset = await findReleaseAsset(
            (currentAsset) =>
              currentAsset.id === uploadedAsset.id || currentAsset.name === uploadedAsset.name,
          );
          if (latestAsset) {
            return await updateAssetLabel(latestAsset.id);
          }
        } catch (refreshError) {
          console.warn(`error refreshing release assets for ${name}: ${refreshError}`);
        }
      }

      console.warn(`error updating release asset label for ${name}: ${error}`);
      return uploadedAsset;
    }
  };

  const handleUploadedAsset = async (resp: { status: number; data: any }) => {
    const json = resp.data;
    if (resp.status !== 201) {
      throw new Error(
        `Failed to upload release asset ${name}. received status code ${
          resp.status
        }\n${json.message}\n${JSON.stringify(json.errors)}`,
      );
    }
    const assetWithLabel = await maybeRestoreAssetLabel(json);
    console.log(`✅ Uploaded ${name}`);
    return assetWithLabel;
  };

  const prepared = await prepare(currentAsset);
  try {
    return await handleUploadedAsset(await uploadAsset(prepared));
  } catch (error: unknown) {
    const errorStatus = getErrorStatus(error);

    if (isImmutableReleaseAssetUploadFailure(error)) {
      throw new Error(immutableReleaseAssetUploadMessage(name, config.input_prerelease));
    }

    if (releaseId !== undefined && isReleaseAssetUpdateNotFound(error)) {
      try {
        const latestAsset = await findReleaseAsset((currentAsset) =>
          releaseAssetMatchesName(name, currentAsset),
        );
        if (latestAsset) {
          console.warn(
            `error updating release asset metadata for ${name}: ${error}. Matching asset is present after refresh; continuing...`,
          );
          return latestAsset;
        }
      } catch (refreshError) {
        console.warn(
          `error refreshing release assets after metadata update failure: ${refreshError}`,
        );
      }
    }

    // Handle race conditions across concurrent workflows uploading the same asset.
    if (
      config.input_overwrite_files !== false &&
      errorStatus === 422 &&
      hasValidationErrorCode(error, 'already_exists') &&
      releaseId !== undefined
    ) {
      console.log(
        `⚠️ Asset ${name} already exists (race condition), refreshing assets and retrying once...`,
      );
      const latestAsset = await findReleaseAsset(
        (currentAsset) => releaseAssetMatchesName(name, currentAsset),
        1,
      );
      if (latestAsset) {
        const replacement = await prepare(latestAsset);
        replacedAssetIds?.add(latestAsset.id);
        return await handleUploadedAsset(await uploadAsset(replacement));
      }
    }

    throw error;
  }
};

// Retry only explicitly selected reads. Never replay a stream or mutation through a client hook.
function readDelay(error: unknown, attempt: number): number | undefined {
  const status = getErrorStatus(error);
  const headers = asRecord(asRecord(asRecord(error)?.response)?.headers);
  const after = headers?.['retry-after'];
  const exhausted = headers?.['x-ratelimit-remaining'] === '0';
  const limited = status === 429 || (status === 403 && (exhausted || after !== undefined));
  if (!limited && ![500, 502, 503, 504].includes(status ?? 0)) return;
  const backoff = 250 * 2 ** (attempt - 1);
  if (typeof after === 'string') {
    const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    return Number.isFinite(ms) ? Math.max(ms, backoff) : undefined;
  }
  if (exhausted) {
    const reset = Number(headers?.['x-ratelimit-reset']) * 1000;
    return Number.isFinite(reset) ? Math.max(reset - Date.now(), backoff) : undefined;
  }
  // Without server guidance, avoid hammering a secondary rate limit.
  return limited ? undefined : backoff;
}

async function readWithBackoff<T>(
  read: () => Promise<T>,
  attempts = 3,
  operation?: string,
): Promise<T> {
  const deadline = performance.now() + 10000;
  let cause: unknown;
  let count = 0;
  while (count < attempts) {
    count++;
    try {
      return await read();
    } catch (error) {
      cause = error;
      const delay = readDelay(error, count);
      if (delay === undefined) throw error;
      if (count >= attempts || performance.now() + delay >= deadline) break;
      await sleep(delay);
      if (performance.now() >= deadline) break;
    }
  }
  if (!operation) throw cause;
  throw new RetryExhaustedError(operation, count, getErrorStatus(cause), cause);
}

// Only explicitly retryable failures enter the loop. Permanent errors propagate unchanged.
class RetryFailure {
  constructor(readonly cause: unknown) {}
}

class RetryExhaustedError extends Error {
  constructor(
    readonly operation: string,
    readonly attempts: number,
    readonly status: number | undefined,
    cause: unknown,
  ) {
    const detail = status === undefined ? '' : ` (HTTP ${status})`;
    super(`${operation} failed after ${attempts} attempt${attempts === 1 ? '' : 's'}${detail}.`, {
      cause,
    });
    this.name = 'RetryExhaustedError';
  }

  // Node normally prints the entire cause, including Octokit request and response data.
  [inspect.custom]() {
    return this.stack;
  }
}

async function withRetries<T>(
  operation: string,
  maxAttempts: number,
  run: (remaining: number) => Promise<T | RetryFailure>,
): Promise<T> {
  let attempts = 0;
  let cause: unknown;
  let status: number | undefined;
  while (attempts < maxAttempts) {
    const result = await run(maxAttempts - attempts);
    if (!(result instanceof RetryFailure)) return result;

    attempts++;
    cause = result.cause;
    const code = getErrorStatus(cause);
    status =
      code !== undefined && Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
    if (attempts < maxAttempts) {
      const detail = status === undefined ? '' : ` (HTTP ${status})`;
      console.warn(
        `${operation} failed${detail}; retrying (attempt ${attempts + 1}/${maxAttempts})`,
      );
    }
  }
  throw new RetryExhaustedError(operation, attempts, status, cause);
}

export const release = async (
  config: Config,
  releaser: Releaser,
  maxRetries: number = 3,
): Promise<ReleaseResult> =>
  withRetries('Creating release', maxRetries, (remaining) =>
    releaseAttempt(config, releaser, remaining),
  );

const releaseAttempt = async (
  config: Config,
  releaser: Releaser,
  maxRetries: number,
): Promise<ReleaseResult | RetryFailure> => {
  const [owner, repo] = config.github_repository.split('/');
  const tag =
    normalizeTagName(config.input_tag_name) ||
    (isTag(config.github_ref) ? config.github_ref.replace('refs/tags/', '') : '');

  const discussion_category_name = config.input_discussion_category_name;
  const generate_release_notes = config.input_generate_release_notes;
  const previous_tag_name = config.input_previous_tag;

  if (generate_release_notes && previous_tag_name) {
    console.log(`📝 Generating release notes using previous tag ${previous_tag_name}`);
  }
  let _release: Release | undefined;
  try {
    _release = await findTagFromReleases(releaser, owner, repo, tag, maxRetries);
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

  if (_release === undefined) {
    return await createRelease(
      tag,
      config,
      releaser,
      owner,
      repo,
      discussion_category_name,
      generate_release_notes,
      maxRetries,
      previous_tag_name,
    );
  }

  try {
    const existingRelease = _release;
    console.log(`Found release ${existingRelease.name} (with id=${existingRelease.id})`);

    const release_id = existingRelease.id;
    let target_commitish: string;
    if (
      config.input_target_commitish &&
      config.input_target_commitish !== existingRelease.target_commitish
    ) {
      console.log(
        `Updating commit from "${existingRelease.target_commitish}" to "${config.input_target_commitish}"`,
      );
      target_commitish = config.input_target_commitish;
    } else {
      target_commitish = existingRelease.target_commitish;
    }

    const tag_name = tag;
    const name = config.input_name || undefined;
    const workflowBody = releaseBody(config) || '';
    const existingReleaseBody = existingRelease.body || '';
    let body: string;
    if (config.input_append_body && workflowBody && existingReleaseBody) {
      body = existingReleaseBody + '\n' + workflowBody;
    } else if (generate_release_notes && !config.input_append_body) {
      // The generated block is added later; do not use the old block as its prefix.
      body = workflowBody;
    } else {
      body = workflowBody || existingReleaseBody;
    }

    const prerelease =
      config.input_prerelease !== undefined ? config.input_prerelease : existingRelease.prerelease;

    const make_latest = config.input_make_latest;

    if (
      tag_name === existingRelease.tag_name &&
      (!name || name === existingRelease.name) &&
      body === existingReleaseBody &&
      target_commitish === existingRelease.target_commitish &&
      prerelease === existingRelease.prerelease &&
      !generate_release_notes &&
      make_latest === undefined &&
      !discussion_category_name
    ) {
      console.log(`Release ${tag} metadata is unchanged; skipping the release update`);
      return { release: existingRelease, created: false };
    }

    const release = await releaser.updateRelease(
      {
        owner,
        repo,
        release_id,
        tag_name,
        target_commitish,
        name,
        body,
        draft: existingRelease.draft,
        prerelease,
        discussion_category_name,
        generate_release_notes,
        make_latest,
        previous_tag_name,
      },
      existingRelease.target_commitish,
    );
    return {
      release: release.data,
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
    const matches = await recentReleasesByTag(releaser, owner, repo, tag, {
      requireReadableMatches: true,
    });
    if (matches.length) throw error;

    return await createRelease(
      tag,
      config,
      releaser,
      owner,
      repo,
      discussion_category_name,
      generate_release_notes,
      maxRetries,
      previous_tag_name,
    );
  }
};

/**
 * Finalizes a release by unmarking it as "draft" (if relevant)
 * after all artifacts have been uploaded.
 *
 * @param config - Release configuration as specified by user
 * @param releaser - The GitHub API wrapper for release operations
 * @param release - The existing release to be finalized
 * @param maxRetries - The maximum number of attempts to finalize the release
 */
export const finalizeRelease = async (
  config: Config,
  releaser: Releaser,
  release: Release,
  releaseWasCreated: boolean = false,
  maxRetries: number = 3,
): Promise<Release> => {
  if (config.input_draft === true || release.draft === false) {
    return release;
  }

  const [owner, repo] = config.github_repository.split('/');
  // An interrupted PATCH may already have published the draft. Do not replay it.
  return withRetries('Finalizing release', Math.min(1, maxRetries), async () => {
    try {
      const { data } = await releaser.finalizeRelease({
        owner,
        repo,
        release_id: release.id,
        make_latest: config.input_make_latest,
        discussion_category_name: config.input_discussion_category_name,
      });

      return data;
    } catch (error) {
      if (!releaseWasCreated || !release.draft || !isTagCreationBlockedError(error)) {
        return new RetryFailure(error);
      }

      let deleted = false;
      try {
        console.log(
          `🧹 Deleting draft release ${release.id} for tag ${release.tag_name} because tag creation is blocked by repository rules...`,
        );
        await releaser.deleteRelease({
          owner,
          repo,
          release_id: release.id,
        });
        deleted = true;
      } catch (cleanupError) {
        console.warn(`error deleting orphan draft release ${release.id}: ${cleanupError}`);
      }

      const cleanupResult = deleted
        ? `Deleted draft release ${release.id} to avoid leaving an orphaned draft release.`
        : `Failed to delete draft release ${release.id}; manual cleanup may still be required.`;
      throw new Error(
        `Tag creation for ${release.tag_name} is blocked by repository rules. ${cleanupResult}`,
      );
    }
  });
};

/**
 * Lists assets belonging to a release.
 *
 * @param config - Release configuration as specified by user
 * @param releaser - The GitHub API wrapper for release operations
 * @param release - The existing release to be checked
 * @param uploadedAssetIds - Successful uploads still expected on the release
 * @param maxRetries - The maximum number of attempts to get an initial listing
 */
export const listReleaseAssets = async (
  config: Config,
  releaser: Releaser,
  release: Release,
  uploadedAssetIds: ReadonlySet<number>,
  maxRetries: number = 3,
): Promise<Array<{ id: number; name: string; [key: string]: any }>> => {
  const [owner, repo] = config.github_repository.split('/');
  const params = { owner, repo, release_id: release.id };
  let assets = await readWithBackoff(
    () => releaser.listReleaseAssets(params),
    maxRetries,
    'Listing release assets',
  );
  const missingIds = (listing: ReadonlyArray<{ id: number }>) => {
    const missing = new Set(uploadedAssetIds);
    for (const asset of listing) missing.delete(asset.id);
    return missing;
  };
  if (!missingIds(assets).size) return assets;

  // Allow for eventual consistency without starting another round of request retries.
  await sleep(1000);
  let refreshStatus = 'after refresh';
  try {
    assets = await releaser.listReleaseAssets(params);
  } catch {
    refreshStatus = 'and the refresh failed';
  }
  const missing = missingIds(assets);
  if (missing.size) {
    console.warn(
      `The asset listing for release ${release.id} is missing uploaded IDs ${[...missing].join(', ')} ${refreshStatus}. ` +
        'These assets are omitted from the assets output. Verify the release and check for competing publishers.',
    );
  }
  return assets;
};

/**
 * Finds a release by tag name.
 *
 * Uses the direct getReleaseByTag API for O(1) lookup. Because GitHub does not
 * expose draft releases through that endpoint, a 404 falls back to a bounded
 * scan of recent releases and briefly retries in case the listing is not yet
 * consistent.
 *
 * @param releaser - The GitHub API wrapper for release operations
 * @param owner - The owner of the repository
 * @param repo - The name of the repository
 * @param tag - The tag name to search for
 * @param listingAttempts - The maximum number of listing attempts after a direct 404
 * @returns The release with the given tag name, or undefined if no release with that tag name is found
 */
export async function findTagFromReleases(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  listingAttempts: number = 1,
): Promise<Release | undefined> {
  try {
    const { data: release } = await releaser.getReleaseByTag({ owner, repo, tag });
    return release;
  } catch (error) {
    if (getErrorStatus(error) !== 404) {
      throw error;
    }
  }

  if (listingAttempts <= 0) {
    return undefined;
  }

  const attempts = Math.max(1, listingAttempts);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const recentReleases = await recentReleasesByTag(releaser, owner, repo, tag);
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

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function recentReleasesByTag(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  options?: { requireReadableMatches: boolean },
): Promise<Release[]> {
  const matches: Release[] = [];
  let pages = 0;

  for await (const page of releaser.releaseCandidatePages({ owner, repo, tag, ...options })) {
    matches.push(...page.data.filter((release) => release.tag_name === tag));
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
): Promise<void> {
  if (
    createdRelease.id === canonicalReleaseId ||
    !createdRelease.draft ||
    createdRelease.assets.length > 0
  ) {
    return;
  }

  try {
    console.log(`🧹 Removing duplicate draft release ${createdRelease.id} for tag ${tag}...`);
    await releaser.deleteRelease({
      owner,
      repo,
      release_id: createdRelease.id,
    });
  } catch (error) {
    console.warn(`error deleting duplicate release ${createdRelease.id}: ${error}`);
  }
}

async function canonicalizeCreatedRelease(
  releaser: Releaser,
  owner: string,
  repo: string,
  tag: string,
  createdRelease: Release,
  maxRetries: number,
): Promise<Release> {
  const attempts = Math.max(maxRetries, 1);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let releaseByTag: Release | undefined;
    try {
      releaseByTag = await findTagFromReleases(releaser, owner, repo, tag, 0);
    } catch (error) {
      console.warn(`error reloading release for tag ${tag}: ${error}`);
    }

    let recentReleases: Release[] = [];
    try {
      recentReleases = await recentReleasesByTag(releaser, owner, repo, tag);
    } catch (error) {
      console.warn(`error listing recent releases for tag ${tag}: ${error}`);
    }

    const canonicalRelease = pickCanonicalRelease(recentReleases, releaseByTag);
    if (canonicalRelease) {
      if (canonicalRelease.id !== createdRelease.id) {
        console.log(
          `↪️ Using release ${canonicalRelease.id} for tag ${tag} instead of duplicate draft ${createdRelease.id}`,
        );
      }

      const refreshedCreatedRelease = recentReleases.find(
        (release) => release.id === createdRelease.id,
      );
      if (refreshedCreatedRelease) {
        await cleanupCreatedDuplicateDraftRelease(
          releaser,
          owner,
          repo,
          tag,
          canonicalRelease.id,
          refreshedCreatedRelease,
        );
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
  discussion_category_name: string | undefined,
  generate_release_notes: boolean | undefined,
  maxRetries: number,
  previous_tag_name: string | undefined,
): Promise<ReleaseResult | RetryFailure> {
  const tag_name = tag;
  const name = config.input_name || tag;
  const body = releaseBody(config);
  const prerelease = config.input_prerelease;
  const draft = prerelease === true ? config.input_draft === true : true;
  const target_commitish = config.input_target_commitish;
  const make_latest = config.input_make_latest;
  let commitMessage: string = '';
  if (target_commitish) {
    commitMessage = ` using commit "${target_commitish}"`;
  }
  console.log(`👩‍🏭 Creating new GitHub release for tag ${tag_name}${commitMessage}...`);
  try {
    const createdRelease = await releaser.createRelease({
      owner,
      repo,
      tag_name,
      name,
      body,
      draft,
      prerelease,
      target_commitish,
      discussion_category_name,
      generate_release_notes,
      make_latest,
      previous_tag_name,
    });
    const canonicalRelease = await canonicalizeCreatedRelease(
      releaser,
      owner,
      repo,
      tag_name,
      createdRelease.data,
      maxRetries,
    );
    return {
      release: canonicalRelease,
      created: canonicalRelease.id === createdRelease.data.id,
    };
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
        const found = await findTagFromReleases(releaser, owner, repo, tag, maxRetries);
        if (
          found &&
          found.tag_name === tag &&
          found.name === name &&
          found.draft === draft &&
          found.prerelease === Boolean(prerelease) &&
          !generate_release_notes &&
          (found.body ?? '') === (body ?? '') &&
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
        console.log(
          'Skip retry — your GitHub token/PAT does not have the required permission to create a release',
        );
        throw error;

      case 404:
        const diagnostic = releaseCreation404Message(owner, repo, discussion_category_name, error);
        console.log(`Skip retry — ${diagnostic}`);
        throw new ReleaseCreationError(diagnostic, error);

      case 422:
        console.log('Skip retry - validation failed');
        throw error;
    }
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
