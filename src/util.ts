import * as glob from 'glob';
import { statSync, readFileSync } from 'fs';
import { homedir } from 'os';
import * as pathLib from 'path';

export interface Config {
  github_token: string;
  github_ref: string;
  github_repository: string;
  // user provided
  input_name?: string;
  input_tag_name?: string;
  input_repository?: string;
  input_body?: string;
  input_body_path?: string;
  input_files?: string[];
  input_working_directory?: string;
  input_overwrite_files?: boolean;
  input_draft?: boolean;
  input_preserve_order?: boolean;
  input_prerelease?: boolean;
  input_fail_on_unmatched_files?: boolean;
  input_target_commitish?: string;
  input_discussion_category_name?: string;
  input_generate_release_notes?: boolean;
  input_previous_tag?: string;
  input_append_body?: boolean;
  input_make_latest: 'true' | 'false' | 'legacy' | undefined;
}

export const errorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message;
  }
  if (error === null || error === undefined) {
    return 'Unknown error';
  }
  return String(error);
};

export const uploadUrl = (url: string): string => {
  const templateMarkerPos = url.indexOf('{');
  if (templateMarkerPos > -1) {
    return url.substring(0, templateMarkerPos);
  }
  return url;
};

export const releaseBody = (config: Config): string | undefined => {
  if (config.input_body_path) {
    try {
      const contents = readFileSync(config.input_body_path, 'utf8');
      return contents;
    } catch (err: any) {
      console.warn(
        `⚠️ Failed to read body_path "${config.input_body_path}" (${err?.code ?? 'ERR'}). Falling back to 'body' input.`,
      );
    }
  }
  return config.input_body;
};

type Env = { [key: string]: string | undefined };

const smartSplit = (input: string): string[] => {
  const result: string[] = [];
  let current = '';
  let braceDepth = 0;

  for (const ch of input) {
    if (ch === '{') {
      braceDepth++;
    }
    if (ch === '}') {
      braceDepth--;
    }
    if (ch === ',' && braceDepth === 0) {
      if (current.trim()) {
        result.push(current.trim());
      }
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    result.push(current.trim());
  }
  return result;
};

export const parseInputFiles = (files: string): string[] => {
  return files
    .split(/\r?\n/)
    .flatMap((line) => smartSplit(line))
    .filter((pat) => pat.trim() !== '');
};

const parseToken = (env: Env): string => {
  const inputToken = env.INPUT_TOKEN?.trim();
  if (inputToken) {
    return inputToken;
  }
  return env.GITHUB_TOKEN?.trim() || '';
};

export const parseConfig = (env: Env): Config => {
  return {
    github_token: parseToken(env),
    github_ref: env.GITHUB_REF || '',
    github_repository: env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY || '',
    input_name: env.INPUT_NAME,
    input_tag_name: normalizeTagName(env.INPUT_TAG_NAME?.trim()),
    input_body: env.INPUT_BODY,
    input_body_path: env.INPUT_BODY_PATH,
    input_files: parseInputFiles(env.INPUT_FILES || ''),
    input_working_directory: env.INPUT_WORKING_DIRECTORY || undefined,
    input_overwrite_files: env.INPUT_OVERWRITE_FILES
      ? env.INPUT_OVERWRITE_FILES == 'true'
      : undefined,
    input_draft: env.INPUT_DRAFT ? env.INPUT_DRAFT === 'true' : undefined,
    input_preserve_order: env.INPUT_PRESERVE_ORDER ? env.INPUT_PRESERVE_ORDER == 'true' : undefined,
    input_prerelease: env.INPUT_PRERELEASE ? env.INPUT_PRERELEASE == 'true' : undefined,
    input_fail_on_unmatched_files: env.INPUT_FAIL_ON_UNMATCHED_FILES == 'true',
    input_target_commitish: env.INPUT_TARGET_COMMITISH || undefined,
    input_discussion_category_name: env.INPUT_DISCUSSION_CATEGORY_NAME || undefined,
    input_generate_release_notes: env.INPUT_GENERATE_RELEASE_NOTES == 'true',
    input_previous_tag: env.INPUT_PREVIOUS_TAG?.trim() || undefined,
    input_append_body: env.INPUT_APPEND_BODY == 'true',
    input_make_latest: parseMakeLatest(env.INPUT_MAKE_LATEST),
  };
};

const parseMakeLatest = (value: string | undefined): 'true' | 'false' | 'legacy' | undefined => {
  if (value === 'true' || value === 'false' || value === 'legacy') {
    return value;
  }
  return undefined;
};

export const normalizeGlobPattern = (
  pattern: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform === 'win32') {
    return pattern.replace(/\\/g, '/');
  }
  return pattern;
};

export const expandHomePattern = (pattern: string, homeDirectory: string = homedir()): string => {
  if (pattern === '~') {
    return homeDirectory;
  }
  if (pattern.startsWith('~/') || pattern.startsWith('~\\')) {
    return pathLib.join(homeDirectory, pattern.slice(2));
  }
  return pattern;
};

export const normalizeFilePattern = (
  pattern: string,
  platform: NodeJS.Platform = process.platform,
  homeDirectory: string = homedir(),
): string => {
  return normalizeGlobPattern(expandHomePattern(pattern, homeDirectory), platform);
};

function* patternFiles(pattern: string, cwd?: string): Generator<string> {
  for (const match of glob.sync(normalizeFilePattern(pattern), {
    cwd,
    dot: true,
    absolute: false,
  })) {
    const file = cwd && !pathLib.isAbsolute(match) ? pathLib.join(cwd, match) : match;
    try {
      if (statSync(file).isFile()) yield file;
    } catch {
      // Ignore matches that can no longer be read.
    }
  }
}

export const paths = (patterns: string[], cwd?: string): string[] => {
  const files = new Set<string>();
  for (const pattern of patterns) {
    for (const file of patternFiles(pattern, cwd)) files.add(file);
  }
  return [...files];
};

export const unmatchedPatterns = (patterns: string[], cwd?: string): string[] => {
  return patterns.filter((pattern) => patternFiles(pattern, cwd).next().done);
};

export const isTag = (ref: string): boolean => {
  return ref.startsWith('refs/tags/');
};

export const normalizeTagName = (tag: string | undefined): string | undefined => {
  if (!tag) {
    return tag;
  }
  return isTag(tag) ? tag.replace('refs/tags/', '') : tag;
};

export const alignAssetName = (assetName: string): string => {
  const normalized = assetName.replace(/[ ()]/g, '.');
  return assetName.startsWith('.') ? `default${normalized}` : normalized;
};

export const validateAssetPaths = (files: string[]): void => {
  const names = new Map<string, string>();
  for (const path of files) {
    const name = alignAssetName(pathLib.basename(path));
    const other = names.get(name);
    if (other !== undefined) {
      throw new Error(`Asset name collision: ${other} and ${path} both resolve to ${name}.`);
    }
    names.set(name, path);
  }
};

export const selectAsset = <T extends { id: number; name: string; label?: string | null }>(
  name: string,
  assets: T[],
  overwrite = true,
): T | undefined => {
  const canonical = alignAssetName(name);
  let match: T | undefined;
  for (const asset of assets) {
    if (asset.name !== name && asset.name !== canonical) continue;
    if (
      match ||
      !Number.isSafeInteger(asset.id) ||
      asset.id <= 0 ||
      (overwrite && asset.name !== name && asset.label && asset.label !== name)
    ) {
      throw new Error(`Ambiguous or invalid release asset identity for ${name}.`);
    }
    match = asset;
  }
  if (!match) {
    const labeled = assets.find((asset) => asset.label === name);
    if (!overwrite) return labeled;
    if (labeled) throw new Error(`Ambiguous release asset ${name}; refusing to delete by label.`);
  }
  return match;
};
