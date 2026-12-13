import { basename } from 'path';
import type { Release, Releaser, UploadResponse, RemoteAsset, AssetMatcher } from './github';
import { alignAssetName, type Config } from './util';
import {
  getErrorStatus,
  getErrorMessage,
  getRequestUrl,
  getResponseData,
  hasValidationErrorCode,
} from './api-errors';
import { readWithBackoff, sleep } from './retry';
import { prepareFile, sendFile, mimeOrDefault } from './upload-transport';
const releaseAssetMatchesName = (name: string, asset: RemoteAsset): boolean =>
  asset.name === name || asset.name === alignAssetName(name) || asset.label === name;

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
  currentAssets: RemoteAsset[],
  releaseId: number,
  replacedAssetIds?: Set<number>,
): Promise<RemoteAsset | null> => {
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
  const prepare = (previous: RemoteAsset | undefined) =>
    prepareFile(path, name, previous, (asset_id) =>
      releaser.deleteReleaseAsset({ owner, repo, release_id: releaseId, asset_id }),
    );
  const maybeRestoreAssetLabel = async (uploadedAsset: RemoteAsset) => {
    if (!uploadedAsset.name || uploadedAsset.name === name || !uploadedAsset.id) {
      return uploadedAsset;
    }

    console.log(`✏️ Restoring asset label to ${name}...`);

    const updateAssetLabel = async (assetId: number) => {
      const { data } = await releaser.updateReleaseAsset({
        owner,
        repo,
        asset_id: assetId,
        name: uploadedAsset.name,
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

  const handleUploadedAsset = async (resp: UploadResponse) => {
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
    return await handleUploadedAsset(
      await sendFile(releaser, config.github_token, endpoint, name, mime, prepared),
    );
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
        return await handleUploadedAsset(
          await sendFile(releaser, config.github_token, endpoint, name, mime, replacement),
        );
      }
    }

    throw error;
  }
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
): Promise<RemoteAsset[]> => {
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
