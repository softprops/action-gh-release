import { setFailed, setOutput } from '@actions/core';
import { getOctokit } from '@actions/github';
import { env } from 'process';
import { GitHubReleaser, release, finalizeRelease, type RemoteAsset } from './github';
import { upload, listReleaseAssets, planAssets, validateAssetPaths } from './assets';
import { errorMessage, isTag, parseConfig, paths, unmatchedPatterns, uploadUrl } from './util';
import { requestBudget, uploadQueue } from './upload-queue';

export async function run(): Promise<void> {
  try {
    const config = parseConfig(env);
    if (!config.input_tag_name && !isTag(config.github_ref) && !config.input_draft) {
      throw new Error(`⚠️ GitHub Releases requires a tag`);
    }
    if (config.input_files) {
      const patterns = unmatchedPatterns(config.input_files, config.input_working_directory);
      patterns.forEach((pattern) => {
        if (config.input_fail_on_unmatched_files) {
          throw new Error(`⚠️  Pattern '${pattern}' does not match any files.`);
        } else {
          console.warn(`🤔 Pattern '${pattern}' does not match any files.`);
        }
      });
    }

    const releaser = new GitHubReleaser(getOctokit(config.github_token));
    const budget =
      config.input_files?.length && !config.input_preserve_order ? requestBudget() : undefined;
    const sizes = new Map<string, number>();
    const files = config.input_files?.length
      ? paths(config.input_files, config.input_working_directory, sizes)
      : [];
    if (config.input_files?.length) {
      validateAssetPaths(files);
      if (files.length === 0) {
        if (config.input_fail_on_unmatched_files) {
          throw new Error(`⚠️ ${config.input_files} does not include a valid file.`);
        } else {
          console.warn(`🤔 ${config.input_files} does not include a valid file.`);
        }
      }
    }
    const releaseResult = await release(config, releaser);
    let rel = releaseResult.release;
    const releaseWasCreated = releaseResult.created;
    const uploadedAssetIds = new Set<number>();
    const digests = new Map<number, string>();
    if (files.length) {
      const targets = planAssets(files, rel.assets, config.input_overwrite_files !== false);
      const receipts = { digests };
      const url = uploadUrl(rel.upload_url);
      await uploadQueue(
        files,
        sizes,
        !!config.input_preserve_order,
        async (path, read) => {
          const asset = await upload(
            config,
            releaser,
            url,
            path,
            targets.get(path),
            rel.id,
            receipts,
            read,
          );
          if (asset?.id !== undefined) uploadedAssetIds.add(asset.id);
        },
        budget,
      );
    }

    console.log('Finalizing release...');
    rel = await finalizeRelease(config, releaser, rel, releaseWasCreated);

    // Draft releases use temporary "untagged-..." URLs for assets.
    // URLs will be changed to correct ones once the release is published.
    console.log('Getting assets list...');
    let assets: RemoteAsset[] = [];
    if (uploadedAssetIds.size > 0) {
      const updatedAssets = await listReleaseAssets(
        config,
        releaser,
        rel,
        uploadedAssetIds,
        digests,
      );
      assets = updatedAssets
        .filter((asset) => uploadedAssetIds.has(asset.id))
        .map((asset) => {
          const { uploader, ...rest } = asset;
          return rest;
        });
    }
    setOutput('assets', assets);

    console.log(`🎉 Release ready at ${rel.html_url}`);
    setOutput('url', rel.html_url);
    setOutput('id', rel.id.toString());
    setOutput('created', String(releaseWasCreated && rel.id === releaseResult.release.id));
    setOutput('tag_name', rel.tag_name);
    setOutput('upload_url', rel.upload_url);
    setOutput('body', rel.body ?? '');
  } catch (error: unknown) {
    setFailed(errorMessage(error));
  }
}
