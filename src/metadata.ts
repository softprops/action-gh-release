import type { Config } from './util';

type ExistingMetadata = {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  target_commitish: string;
  prerelease: boolean;
};

function options(config: Config, tag: string) {
  return {
    tag_name: tag,
    discussion_category_name: config.input_discussion_category_name,
    generate_release_notes: config.input_generate_release_notes,
    make_latest: config.input_make_latest,
    previous_tag_name: config.input_previous_tag,
  };
}

export function planCreation(config: Config, tag: string, body: string | undefined) {
  return {
    ...options(config, tag),
    name: config.input_name || tag,
    body,
    target_commitish: config.input_target_commitish,
    prerelease: config.input_prerelease,
    // Publishing prereleases immediately preserves the prereleased event.
    draft: config.input_prerelease !== true || config.input_draft === true,
  };
}

export function planUpdate(
  config: Config,
  tag: string,
  suppliedBody: string | undefined,
  existing: ExistingMetadata,
) {
  const fields = options(config, tag);
  const name = config.input_name || undefined;
  const oldBody = existing.body || '';
  const prefix = suppliedBody || '';
  let body = prefix || oldBody;
  if (config.input_append_body && prefix && oldBody) body = `${oldBody}\n${prefix}`;
  // Generated notes are added by the API adapter. Never prefix with the previous block by default.
  if (fields.generate_release_notes && !config.input_append_body) body = prefix;
  const prerelease = config.input_prerelease ?? existing.prerelease;
  const target_commitish = config.input_target_commitish || existing.target_commitish;
  if (
    tag === existing.tag_name &&
    (!name || name === existing.name) &&
    body === oldBody &&
    prerelease === existing.prerelease &&
    target_commitish === existing.target_commitish &&
    !fields.generate_release_notes &&
    fields.make_latest === undefined &&
    !fields.discussion_category_name
  )
    return undefined;

  // Leave out draft: sending the state read earlier would unpublish a release
  // that someone published in the meantime.
  return { ...fields, name, body, prerelease, target_commitish };
}

/**
 * Plans the update of a release found only after this run created a duplicate.
 * The duplicate's body already holds any generated notes, so none are requested again.
 */
export function planAdoption(
  config: Config,
  tag: string,
  suppliedBody: string | undefined,
  createdBody: string | null | undefined,
  existing: ExistingMetadata,
) {
  if (!config.input_generate_release_notes) return planUpdate(config, tag, suppliedBody, existing);
  // An update separates generated notes from the text before them with a blank line.
  const separator = config.input_append_body && existing.body && !suppliedBody ? '\n' : '';
  return planUpdate(
    { ...config, input_generate_release_notes: false },
    tag,
    `${separator}${createdBody ?? ''}`,
    existing,
  );
}
