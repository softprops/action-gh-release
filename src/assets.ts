import { basename } from 'path';
import type { Snapshot } from './upload-queue';
import type { Release, Releaser, RemoteAsset, AssetMatcher } from './github';
import { storedAssetName, type Config } from './util';
import { getErrorStatus, getErrorMessage, getResponseData } from './api-errors';
import { readWithBackoff, sleep } from './retry';
import {
  prepareFile,
  sendFile,
  mimeOrDefault,
  checkDigest,
  type UploadedFile,
} from './upload-transport';
// GitHub renames uploads and compares names without regard to case. Servers such
// as Gitea keep them, so distinct files must not collide there.
export function validateAssetPaths(files: readonly string[], renames: boolean) {
  const names = new Map<string, string>();
  for (const file of files) {
    const name = basename(file);
    const stored = renames ? storedAssetName(name) : name;
    const key = renames ? stored.toLowerCase() : stored;
    const other = names.get(key);
    if (other !== undefined) {
      throw new Error(
        `Asset name collision: multiple paths target ${stored} (${other} and ${file}). Rename one of the files.`,
      );
    }
    names.set(key, file);
  }
}

// The release snapshot is the authorization boundary. The stored name identifies
// an original; a label can contradict that match but never replaces it.
export function planAssets(
  files: readonly string[],
  assets: readonly RemoteAsset[],
  overwrite: boolean,
  renames = true,
) {
  const key = (name: string) => (renames ? name.toLowerCase() : name);
  const byName = new Map<string, RemoteAsset | null>();
  const labels = new Map<string, RemoteAsset>();
  const ids = new Set<number>();
  const duplicates = new Set<number>();
  for (const asset of assets) {
    const name = key(asset.name);
    byName.set(name, byName.has(name) ? null : asset);
    if (asset.label) labels.set(asset.label, asset);
    if (ids.has(asset.id)) duplicates.add(asset.id);
    ids.add(asset.id);
  }
  const targets = new Map<string, RemoteAsset>();
  for (const file of files) {
    const name = basename(file);
    const stored = storedAssetName(name);
    const exact = byName.get(key(name));
    const candidate = byName.get(key(stored));
    // Without evidence of renaming, only a matching label ties the stored name to this file.
    const normalized = renames || candidate?.label === name ? candidate : undefined;
    const match = exact ?? normalized;
    // Skipping means "this file is already there". Another file can hold the stored
    // name: its label then normalizes to it, or the name differs in case. A label
    // edited by hand does neither, and a label equal to the filename claims the asset.
    if (match && match.name !== name && match.label !== name) {
      const other =
        match.name !== stored
          ? match.name
          : match.label && storedAssetName(match.label) === match.name
            ? match.label
            : undefined;
      if (other !== undefined) {
        throw new Error(
          `Asset name collision: GitHub would store ${name} as ${stored}, but the release already has ${other} under that name (asset ${match.id}). Rename the file or remove that asset.`,
        );
      }
    }
    if (!overwrite) {
      const skip = match ?? labels.get(name);
      if (skip) targets.set(file, skip);
      continue;
    }
    if (
      exact === null ||
      normalized === null ||
      (exact && normalized && exact !== normalized) ||
      (!match && labels.has(name)) ||
      (match && duplicates.has(match.id)) ||
      (match && match.name !== name && match.name !== stored) ||
      (!exact && normalized?.label && normalized.label !== name)
    ) {
      const found = match ?? labels.get(name);
      const detail = found
        ? ` Found asset ${found.id} named ${found.name}${found.label ? ` with label ${found.label}` : ''}.`
        : '';
      throw new Error(
        `Ambiguous release asset ${name}; refusing to delete.${detail} Check asset names and labels.`,
      );
    }
    if (match) {
      if (!Number.isSafeInteger(match.id) || match.id <= 0)
        throw new Error(`Invalid release asset ID for ${name}; refusing to delete`);
      targets.set(file, match);
    }
  }
  return targets;
}

export function planReleaseAssets(
  files: readonly string[],
  release: Release,
  overwrite: boolean,
  renames?: boolean,
) {
  const targets = planAssets(files, release.assets, overwrite, renames);
  if (release.immutable === true && (overwrite || targets.size !== files.length)) {
    throw new Error(
      `Cannot change assets of immutable release ${release.id}. Use a new draft or skip existing files with overwrite_files: false.`,
    );
  }
  return targets;
}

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
  target: RemoteAsset[] | RemoteAsset | undefined,
  releaseId: number,
  receipts?: { digests: Map<number, string>; originals: ReadonlySet<number> },
  read?: Snapshot,
): Promise<RemoteAsset | null> => {
  const [owner, repo] = config.github_repository.split('/');
  const name = basename(path);
  const currentAsset = Array.isArray(target)
    ? planAssets([path], target, config.input_overwrite_files !== false).get(path)
    : target;
  if (currentAsset && config.input_overwrite_files === false) {
    console.log(`Asset ${name} already exists and overwrite_files is false...`);
    return null;
  }
  const mime = mimeOrDefault(path);
  const endpoint = new URL(url);
  endpoint.searchParams.append('name', name);
  const findReleaseAsset = async (matches: AssetMatcher) => {
    const attempts = 3;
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
    prepareFile(
      path,
      name,
      previous,
      (asset_id) => releaser.deleteReleaseAsset({ owner, repo, release_id: releaseId, asset_id }),
      read,
    );
  const maybeRestoreAssetLabel = async (uploadedAsset: RemoteAsset, digest: string) => {
    if (!uploadedAsset.name || uploadedAsset.name === name || !uploadedAsset.id) {
      return uploadedAsset;
    }

    console.log(`✏️ Restoring asset label to ${name}...`);

    const updateAssetLabel = async () => {
      const { data } = await releaser.updateReleaseAsset({
        owner,
        repo,
        asset_id: uploadedAsset.id,
        name: uploadedAsset.name,
        label: name,
      });
      return data.id === uploadedAsset.id ? data : uploadedAsset;
    };

    try {
      return await updateAssetLabel();
    } catch (error: unknown) {
      const errorStatus = getErrorStatus(error);

      if (errorStatus === 404 && releaseId !== undefined) {
        // A label is optional; an observed content mismatch is not.
        const visible = await findReleaseAsset((asset) => asset.id === uploadedAsset.id).catch(
          () => undefined,
        );
        if (visible) {
          checkDigest(visible, digest);
          return updateAssetLabel().catch(() => {
            console.warn(`Could not restore the label for asset ${uploadedAsset.id}`);
            return uploadedAsset;
          });
        }
      }

      console.warn(`error updating release asset label for ${name}: ${error}`);
      return uploadedAsset;
    }
  };

  const handleUploadedAsset = async ({ response: resp, digest }: UploadedFile) => {
    const json = resp.data;
    if (resp.status !== 201) {
      throw new Error(
        `Failed to upload release asset ${name}. received status code ${
          resp.status
        }\n${json.message}\n${JSON.stringify(json.errors)}`,
      );
    }
    if (
      !Number.isSafeInteger(json.id) ||
      json.id <= 0 ||
      typeof json.name !== 'string' ||
      !json.name ||
      (json.name !== name && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(name)) ||
      json.id === currentAsset?.id ||
      receipts?.originals.has(json.id) ||
      receipts?.digests.has(json.id)
    )
      throw new Error(`Invalid upload receipt for ${name}`);
    const size = Buffer.isBuffer(prepared) ? prepared.length : prepared.size;
    validateAsset(json, json.name, size, digest);
    // Reserve the receipt before any asynchronous label work. Another upload
    // cannot use the same ID, even when the bytes or filenames are identical.
    receipts?.digests.set(json.id, digest);
    const assetWithLabel = await maybeRestoreAssetLabel(json, digest);
    if (assetWithLabel !== json) validateAsset(assetWithLabel, json.name, size, digest);
    console.log(`✅ Uploaded ${name}`);
    if (receipts && assetWithLabel.size === undefined) return { ...assetWithLabel, size };
    return assetWithLabel;
  };

  const prepared = await prepare(currentAsset);
  try {
    return await handleUploadedAsset(
      await sendFile(releaser, config.github_token, endpoint, name, mime, prepared),
    );
  } catch (error: unknown) {
    if (isImmutableReleaseAssetUploadFailure(error)) {
      throw new Error(immutableReleaseAssetUploadMessage(name, config.input_prerelease));
    }

    // A 422 is not authorization to delete a newly discovered asset, even
    // when its name matches. The upload stream may also have been consumed.
    throw error;
  }
};

function validateAsset(asset: RemoteAsset, name: string, size: unknown, digest?: string) {
  if (digest) checkDigest(asset, digest);
  if (
    asset.name !== name ||
    (asset.state != null && asset.state !== 'uploaded') ||
    (size !== undefined && asset.size !== undefined && asset.size !== size)
  ) {
    throw new Error(`Invalid release asset ${asset.id}: expected completed upload of ${name}`);
  }
}

type Receipts = ReadonlyMap<number, Pick<RemoteAsset, 'name' | 'size'>>;

export function missingReceipts(
  assets: readonly RemoteAsset[],
  receipts: Receipts,
  digests: ReadonlyMap<number, string>,
) {
  const missing = new Set(receipts.keys());
  for (const asset of assets) {
    const receipt = receipts.get(asset.id);
    if (!receipt) continue;
    validateAsset(asset, receipt.name, receipt.size, digests.get(asset.id));
    if (!missing.delete(asset.id)) throw new Error(`Duplicate release asset ID ${asset.id}`);
  }
  return missing;
}

// Check one receipt against the provider without reading the whole inventory.
// An asset that cannot be read by ID gets the listing and its single refresh.
export const verifyReleaseAsset = async (
  config: Config,
  releaser: Releaser,
  release: Release,
  asset_id: number,
  receipt: Pick<RemoteAsset, 'name' | 'size'>,
  digests: ReadonlyMap<number, string>,
): Promise<void> => {
  const [owner, repo] = config.github_repository.split('/');
  const receipts = new Map([[asset_id, receipt]]);
  const asset = await releaser.getReleaseAsset({
    owner,
    repo,
    release_id: release.id,
    asset_id,
  });
  if (!asset || missingReceipts([asset], receipts, digests).size)
    await listReleaseAssets(config, releaser, release, receipts, digests);
};

// One eventual-consistency refresh for absent IDs only. Never refresh away
// positive evidence that a receipt contradicts the provider's inventory.
export const listReleaseAssets = async (
  config: Config,
  releaser: Releaser,
  release: Release,
  receipts: Receipts,
  digests: ReadonlyMap<number, string>,
  maxRetries: number = 3,
): Promise<RemoteAsset[]> => {
  const [owner, repo] = config.github_repository.split('/');
  const params = { owner, repo, release_id: release.id };
  missingReceipts(release.assets, receipts, digests);
  for (let refreshed = false; ; refreshed = true) {
    const assets = await readWithBackoff(
      () => releaser.listReleaseAssets(params),
      maxRetries,
      'Listing release assets',
    );
    const missing = missingReceipts(assets, receipts, digests);
    if (!missing.size) return assets;
    if (refreshed) {
      throw new Error(
        `Release ${release.id} is missing uploaded asset IDs ${[...missing].join(', ')} after refresh. Verify the inventory before rerunning.`,
      );
    }
    await sleep(1000);
  }
};
