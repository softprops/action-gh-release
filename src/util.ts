import * as glob from 'glob';
import { statSync, readFileSync } from 'fs';
import { homedir } from 'os';
import * as pathLib from 'path';
import { warning } from '@actions/core';

export interface Config {
  github_token: string;
  github_ref: string;
  github_repository: string;
  // user provided
  input_name?: string;
  input_tag_name?: string;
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

// What an unrecognized value currently does. It has always meant false.
const falseEffects = {
  draft: 'The release will be published, not kept as a draft.',
  prerelease: 'The release will be a regular release, even if it is a prerelease now.',
  preserve_order: 'Files may be uploaded in parallel.',
  overwrite_files: 'Existing assets will be kept and matching files skipped.',
  fail_on_unmatched_files: 'Patterns that match nothing will only log a message.',
  generate_release_notes: 'Release notes will not be generated.',
  append_body: 'Supplied notes will replace the existing body.',
};

const parseBoolean = (env: Env, name: keyof typeof falseEffects): boolean | undefined => {
  const raw = env[`INPUT_${name.toUpperCase()}`];
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    warnUnrecognized(name, raw, `"true" or "false"`, `treated as false. ${falseEffects[name]}`);
  }
  return value === 'true';
};

const warnUnrecognized = (name: string, raw: string, expected: string, effect: string) => {
  // Never print part of a long value: the runner masks only complete secrets.
  const value = raw.length > 100 ? `${raw.length} characters long` : JSON.stringify(raw);
  warning(
    `Input ${name} is ${value}, not ${expected}. It is ${effect} v3.2.0 will reject this value.`,
  );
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
    input_overwrite_files: parseBoolean(env, 'overwrite_files'),
    input_draft: parseBoolean(env, 'draft'),
    input_preserve_order: parseBoolean(env, 'preserve_order'),
    input_prerelease: parseBoolean(env, 'prerelease'),
    input_fail_on_unmatched_files: parseBoolean(env, 'fail_on_unmatched_files') ?? false,
    input_target_commitish: env.INPUT_TARGET_COMMITISH || undefined,
    input_discussion_category_name: env.INPUT_DISCUSSION_CATEGORY_NAME || undefined,
    input_generate_release_notes: parseBoolean(env, 'generate_release_notes') ?? false,
    input_previous_tag: env.INPUT_PREVIOUS_TAG?.trim() || undefined,
    input_append_body: parseBoolean(env, 'append_body') ?? false,
    input_make_latest: parseMakeLatest(env.INPUT_MAKE_LATEST),
  };
};

const parseMakeLatest = (value: string | undefined): 'true' | 'false' | 'legacy' | undefined => {
  if (value === 'true' || value === 'false' || value === 'legacy') {
    return value;
  }
  if (value) {
    warnUnrecognized(
      'make_latest',
      value,
      '"true", "false" or "legacy"',
      "ignored. GitHub's default applies, which can mark this release as latest.",
    );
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

function* patternFiles(
  pattern: string,
  cwd?: string,
  sizes?: Map<string, number>,
): Generator<string> {
  // Explicit basenames need no glob walk. Leave paths, escapes, expansion
  // and metacharacters to glob, including platform-specific normalization.
  const matches = /^[a-z0-9_-][a-z0-9_.-]*$/i.test(pattern)
    ? [pattern]
    : glob.sync(normalizeFilePattern(pattern), { cwd, dot: true, absolute: false });
  for (const match of matches) {
    const file = cwd && !pathLib.isAbsolute(match) ? pathLib.join(cwd, match) : match;
    try {
      const info = statSync(file);
      if (info.isFile()) {
        sizes?.set(file, info.size);
        yield file;
      }
    } catch {
      // Ignore matches that can no longer be read.
    }
  }
}

// Walk each pattern once. Optionally collect sizes and the patterns without a file.
export const paths = (
  patterns: string[],
  cwd?: string,
  sizes?: Map<string, number>,
  unmatched?: string[],
): string[] => {
  const files = new Set<string>();
  for (const pattern of patterns) {
    let matched = false;
    for (const file of patternFiles(pattern, cwd, sizes)) {
      matched = true;
      files.add(file);
    }
    if (!matched) unmatched?.push(pattern);
  }
  return [...files];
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

// Letters GitHub transliterates that do not decompose into a base letter.
const transliterated: Record<string, string> = {
  '×': 'x',
  Æ: 'AE',
  Ð: 'D',
  Ø: 'O',
  Þ: 'Th',
  ß: 'ss',
  æ: 'ae',
  ð: 'd',
  '÷': '?',
  ø: 'o',
  þ: 'th',
  Đ: 'D',
  đ: 'd',
  Ħ: 'H',
  ħ: 'h',
  ı: 'i',
  Ĳ: 'IJ',
  ĳ: 'ij',
  ĸ: 'k',
  Ŀ: 'L',
  ŀ: 'l',
  Ł: 'L',
  ł: 'l',
  ŉ: "'n",
  Ŋ: 'NG',
  ŋ: 'ng',
  Œ: 'OE',
  œ: 'oe',
  Ŧ: 'T',
  ŧ: 't',
  ẞ: 'SS',
};

// The name GitHub stores for an uploaded file. Recorded behavior, checked against
// the consumer testbed's docs/github-asset-names.json. Accented Latin letters lose
// their marks, every other run of characters becomes one dot, and a name reduced
// to its extension gets a default stem.
export const storedAssetName = (assetName: string): string => {
  let name = assetName
    .normalize('NFC')
    .replace(/[\u00c0-\u017e\u1e9e]/g, (c) => transliterated[c] ?? c.normalize('NFD')[0]);
  if (name.startsWith('.')) name = `default${name}`;
  name = name.replace(/[^a-z0-9_+@-]+/gi, '.').replace(/^\.|\.$/g, '');
  return name !== assetName && !name.includes('.') ? `default.${name}` : name;
};
