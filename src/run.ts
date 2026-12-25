import { setFailed, setOutput, warning } from '@actions/core';
import { getOctokit } from '@actions/github';
import { env } from 'process';
import { GitHubReleaser, release, finalizeRelease, type RemoteAsset } from './github';
import {
  upload,
  listReleaseAssets,
  missingReceipts,
  planReleaseAssets,
  validateAssetPaths,
  verifyReleaseAsset,
} from './assets';
import {
  errorMessage,
  isTag,
  parseConfig,
  paths,
  releaseBody,
  unmatchedPattern,
  uploadUrl,
} from './util';
import { currentRepository } from './repository';
import { requestBudget, uploadQueue } from './upload-queue';
import { ReplacementGate, replacementLimit } from './replacement';
import { checkDigest } from './upload-transport';

export async function run(): Promise<void> {
  const admission = new ReplacementGate();
  try {
    const config = parseConfig(env);
    if (!config.input_tag_name && !isTag(config.github_ref) && !config.input_draft) {
      const trigger = config.github_ref ? `${config.github_ref} is not a tag` : 'there is no ref';
      throw new Error(
        `⚠️ GitHub Releases requires a tag. tag_name is empty and the ref that triggered this workflow does not supply one: ${trigger}. Set tag_name, or run this step only for tags with "if: github.ref_type == 'tag'". A draft (draft: true) does not need a tag.`,
      );
    }
    // The runner passes the same empty value for an omitted input and an empty expression.
    if (config.input_fail_on_unmatched_files && !config.input_files?.length) {
      // Shared workflows set the flag for steps that legitimately have no files.
      warning(
        'fail_on_unmatched_files is true, but files is empty, so no files are uploaded. If files uses a variable or expression, check its value. A later version will fail here. For a release without files, set fail_on_unmatched_files to false.',
      );
    }
    const sizes = new Map<string, number>();
    const unmatched: string[] = [];
    const directories = new Set<string>();
    const files = config.input_files?.length
      ? paths(config.input_files, config.input_working_directory, sizes, unmatched, directories)
      : [];
    unmatched.forEach((pattern) => {
      const message = unmatchedPattern(pattern, directories.has(pattern));
      if (config.input_fail_on_unmatched_files) {
        throw new Error(`⚠️  ${message}`);
      } else {
        console.warn(`🤔 ${message}`);
      }
    });
    config.input_body = releaseBody(config);

    const releaser = new GitHubReleaser(getOctokit(config.github_token), admission);
    const budget =
      config.input_files?.length && !config.input_preserve_order ? requestBudget() : undefined;
    if (config.input_files?.length) {
      validateAssetPaths(files, false);
      if (files.length === 0) {
        if (config.input_fail_on_unmatched_files) {
          throw new Error(`⚠️ ${config.input_files} does not include a valid file.`);
        } else {
          console.warn(`🤔 ${config.input_files} does not include a valid file.`);
        }
      }
    }
    const releaseResult = await release(config, releaser, undefined, files);
    let rel = releaseResult.release;
    const releaseWasCreated = releaseResult.created;
    const repository = currentRepository(config.github_repository, rel);
    if (repository !== config.github_repository) {
      console.warn(
        `⚠️ Repository ${config.github_repository} is now ${repository}. This run uses the new name. If you set repository, change it to ${repository}.`,
      );
      config.github_repository = repository;
    }
    const uploaded = new Map<number, Pick<RemoteAsset, 'name' | 'size'>>();
    const digests = new Map<number, string>();
    if (files.length) {
      const targets = planReleaseAssets(
        files,
        rel,
        config.input_overwrite_files !== false,
        releaser.renamesAssets,
      );
      if (config.input_overwrite_files !== false)
        admission.authorize(
          config.github_repository,
          rel.id,
          Array.from(targets.values(), (asset) => asset.id),
        );
      const receipts = { digests, originals: new Set(rel.assets.map((asset) => asset.id)) };
      const url = uploadUrl(rel.upload_url);
      await uploadQueue(
        files,
        sizes,
        !!config.input_preserve_order,
        async (path, read) => {
          const target = targets.get(path);
          const asset = await upload(config, releaser, url, path, target, rel.id, receipts, read);
          if (!asset) return;
          const receipt = { name: asset.name, size: asset.size };
          uploaded.set(asset.id, receipt);
          if (target) {
            const digest = digests.get(asset.id);
            let verified = !!digest && checkDigest(asset, digest) === 'verified';
            // With no receipt digest, verify the new ID against the provider
            // before reusing capacity. A small set can use the final listing.
            if (!verified && targets.size > replacementLimit) {
              await verifyReleaseAsset(config, releaser, rel, asset.id, receipt, digests);
              verified = true;
            }
            admission.received(target.id, verified);
          }
        },
        budget,
        admission,
      );
    }

    // Verify the selected release while it is still possible to withhold publication.
    let inventory = uploaded.size
      ? await listReleaseAssets(config, releaser, rel, uploaded, digests)
      : [];
    admission.reconciled();
    console.log('Finalizing release...');
    const before = rel;
    rel = await finalizeRelease(config, releaser, rel, releaseWasCreated);
    if (uploaded.size && rel.id !== before.id)
      throw new Error('Release ID changed after uploading assets');
    if (uploaded.size && before.draft && !rel.draft) {
      // Published URLs must come from the published response, never the draft.
      const incomplete = missingReceipts(rel.assets, uploaded, digests).size > 0;
      const temporary = (asset: RemoteAsset) =>
        uploaded.has(asset.id) &&
        typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.includes('/download/untagged-') &&
        !asset.browser_download_url.includes(`/download/${rel.tag_name}/`);
      inventory =
        incomplete || rel.assets.some(temporary)
          ? await listReleaseAssets(config, releaser, rel, uploaded, digests)
          : rel.assets;
      if (inventory.some(temporary))
        throw new Error('Published release still has temporary asset URLs');
    }
    const assets = inventory
      .filter((asset) => uploaded.has(asset.id))
      .map(({ uploader, ...asset }) => asset);
    setOutput('assets', assets);

    console.log(`🎉 Release ready at ${rel.html_url}`);
    setOutput('url', rel.html_url);
    setOutput('id', rel.id.toString());
    setOutput('created', String(releaseWasCreated && rel.id === releaseResult.release.id));
    setOutput('tag_name', rel.tag_name);
    setOutput('upload_url', rel.upload_url);
    setOutput('body', rel.body ?? '');
  } catch (error: unknown) {
    admission.warnUnresolved();
    setFailed(errorMessage(error));
  }
}
