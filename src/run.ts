import { setFailed, setOutput } from '@actions/core';
import { getOctokit } from '@actions/github';
import { env } from 'process';
import { GitHubReleaser, release, finalizeRelease, type RemoteAsset } from './github';
import { upload, listReleaseAssets } from './assets';
import { errorMessage, isTag, parseConfig, paths, unmatchedPatterns, uploadUrl } from './util';

const MAX_CONCURRENT_UPLOADS = 8;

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
    const releaseResult = await release(config, releaser);
    let rel = releaseResult.release;
    const releaseWasCreated = releaseResult.created;
    const uploadedAssetIds = new Set<number>();
    const digests = new Map<number, string>();
    if (config.input_files && config.input_files.length > 0) {
      const files = paths(config.input_files, config.input_working_directory);
      if (files.length === 0) {
        if (config.input_fail_on_unmatched_files) {
          throw new Error(`⚠️ ${config.input_files} does not include a valid file.`);
        } else {
          console.warn(`🤔 ${config.input_files} does not include a valid file.`);
        }
      }
      const replacedAssetIds = new Set<number>();
      const receipts = { replaced: replacedAssetIds, digests };
      const url = uploadUrl(rel.upload_url);
      const limit = config.input_preserve_order ? 1 : MAX_CONCURRENT_UPLOADS;
      let next = 0;
      let failure: { error: unknown } | undefined;
      const worker = async () => {
        try {
          while (!failure && next < files.length) {
            const path = files[next++];
            const asset = await upload(config, releaser, url, path, rel.assets, rel.id, receipts);
            if (asset?.id !== undefined) uploadedAssetIds.add(asset.id);
          }
        } catch (error) {
          // Stop claiming files, but drain active uploads even if the first rejection was undefined.
          failure ??= { error };
        }
      };

      await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));
      if (failure) throw failure.error;
      for (const id of replacedAssetIds) uploadedAssetIds.delete(id);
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
