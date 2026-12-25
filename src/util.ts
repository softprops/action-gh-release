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
  input_fail_on_published_release?: boolean;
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

// Read once, before the first request, so an unreadable file cannot publish empty notes.
// Generated notes fill the release without it.
export const releaseBody = (config: Config): string | undefined => {
  const path = config.input_body_path;
  if (!path) return config.input_body;
  try {
    return readFileSync(path, 'utf8');
  } catch (err: any) {
    const failure = `Failed to read body_path "${path}" (${err?.code ?? 'ERR'}).`;
    if (!config.input_body?.trim() && !config.input_generate_release_notes) {
      throw new Error(
        `⚠️ ${failure} body_path is resolved from the workspace, not from working_directory. Fix the path, or set body as a fallback.`,
        { cause: err },
      );
    }
    warning(
      `${failure} ${config.input_body?.trim() ? "Falling back to 'body' input." : 'The release gets only the generated notes.'}`,
    );
    return config.input_body;
  }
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

// Names one rejected value. All of them are reported together by parseConfig.
const invalidInput = (name: string, raw: string, accepted: string, advice: string): string =>
  // Never print part of a long value: the runner masks only complete secrets.
  `${name} is ${raw.length > 100 ? `${raw.length} characters long` : JSON.stringify(raw)}. Accepted: ${accepted}. ${advice}`;

const parseChoice = <T extends string>(
  env: Env,
  name: string,
  choices: readonly T[],
  problems: string[],
): T | undefined => {
  const raw = env[`INPUT_${name.toUpperCase()}`];
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  const choice = choices.find((candidate) => candidate === value);
  if (!choice) {
    // Say what the value did before, so a fix does not reverse a working setting.
    const before =
      name === 'make_latest'
        ? 'Before v3.2.0 it was ignored; remove the input to keep that.'
        : 'Before v3.2.0 it counted as false; use false to keep that.';
    problems.push(invalidInput(name, raw, choices.join(', '), before));
  }
  return choice;
};

const parseRepository = (env: Env, problems: string[]): string => {
  const raw = env.INPUT_REPOSITORY;
  if (!raw) return env.GITHUB_REPOSITORY || '';
  // "." and ".." are path segments, not names. Names such as ".github" are valid.
  if (!/^[\w-][\w.-]*\/(?!\.\.?$)[\w.-]+$/.test(raw)) {
    problems.push(
      invalidInput(
        'repository',
        raw,
        'owner/name',
        'Example: repository: https://github.com/owner/name -> repository: owner/name',
      ),
    );
  }
  return raw;
};

export const parseConfig = (env: Env): Config => {
  const problems: string[] = [];
  const parseBoolean = (name: string): boolean | undefined => {
    const choice = parseChoice(env, name, ['true', 'false'], problems);
    return choice === undefined ? undefined : choice === 'true';
  };
  const config: Config = {
    github_token: parseToken(env),
    github_ref: env.GITHUB_REF || '',
    github_repository: parseRepository(env, problems),
    input_name: env.INPUT_NAME,
    input_tag_name: normalizeTagName(env.INPUT_TAG_NAME?.trim()),
    input_body: env.INPUT_BODY,
    input_body_path: env.INPUT_BODY_PATH,
    input_files: parseInputFiles(env.INPUT_FILES || ''),
    input_working_directory: env.INPUT_WORKING_DIRECTORY || undefined,
    input_overwrite_files: parseBoolean('overwrite_files'),
    input_draft: parseBoolean('draft'),
    input_preserve_order: parseBoolean('preserve_order'),
    input_prerelease: parseBoolean('prerelease'),
    input_fail_on_unmatched_files: parseBoolean('fail_on_unmatched_files') ?? false,
    input_fail_on_published_release: parseBoolean('fail_on_published_release') ?? false,
    input_target_commitish: env.INPUT_TARGET_COMMITISH || undefined,
    input_discussion_category_name: env.INPUT_DISCUSSION_CATEGORY_NAME || undefined,
    input_generate_release_notes: parseBoolean('generate_release_notes') ?? false,
    input_previous_tag: env.INPUT_PREVIOUS_TAG?.trim() || undefined,
    input_append_body: parseBoolean('append_body') ?? false,
    input_make_latest: parseChoice(env, 'make_latest', ['true', 'false', 'legacy'], problems),
  };
  if (problems.length) {
    throw new Error(`⚠️ Unsupported input values:\n${problems.join('\n')}`);
  }
  return config;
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
  directories?: Set<string>,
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
      } else if (info.isDirectory()) directories?.add(pattern);
    } catch {
      // Ignore matches that can no longer be read.
    }
  }
}

// Walk each pattern once. Optionally collect sizes, the patterns without a file
// and the patterns that matched a directory.
export const paths = (
  patterns: string[],
  cwd?: string,
  sizes?: Map<string, number>,
  unmatched?: string[],
  directories?: Set<string>,
): string[] => {
  const files = new Set<string>();
  for (const pattern of patterns) {
    let matched = false;
    for (const file of patternFiles(pattern, cwd, sizes, directories)) {
      matched = true;
      files.add(file);
    }
    if (!matched) unmatched?.push(pattern);
  }
  return [...files];
};

export const unmatchedPattern = (pattern: string, directory: boolean): string => {
  const message = `Pattern '${pattern}' does not match any files`;
  if (!directory) return `${message}.`;
  // A pattern that is already recursive found no file at any depth.
  if (/(^|[\\/])\*\*([\\/]\*)?[\\/]*$/.test(pattern)) return `${message}, only empty directories.`;
  return `${message}, only directories, which cannot be uploaded. Use '${pattern.replace(/[\\/]+$/, '')}/**' to upload the files inside, or archive the directory and upload the archive.`;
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
