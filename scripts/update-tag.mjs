import { spawnSync } from 'node:child_process';

function fail(message) {
  console.error(message);
  process.exit(1);
}

function git(args, input) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`git ${args[0]} failed; inspect origin before retrying.`);
  return result.stdout.trimEnd();
}

const [version, commit, expected] = process.argv.slice(2);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
if (
  process.argv.length !== 5 ||
  !/^v3\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
  !oid.test(commit) ||
  !oid.test(expected)
) {
  fail('Usage: npm run updatetag -- v3.X.Y <full-release-commit> <previous-v3-tag-object>');
}

const major = 'refs/tags/v3';
const release = `refs/tags/${version}`;
const pushUrl = git(['remote', 'get-url', '--push', '--all', 'origin']);
if (pushUrl !== git(['remote', 'get-url', 'origin'])) {
  fail('Expected exactly one origin push URL matching the fetch URL.');
}
const releaseObject = git(['show-ref', '--verify', '--hash', release]);

function checkRemote(v3Object) {
  const refs = new Map(
    git(['ls-remote', '--tags', 'origin', major, `${major}^{}`, release, `${release}^{}`])
      .split('\n')
      .map((line) => line.split('\t').reverse()),
  );
  if (refs.get(release) !== releaseObject || refs.get(`${release}^{}`) !== commit) {
    fail(`Expected annotated ${version} (${releaseObject}) on origin at ${commit}.`);
  }
  if (refs.get(major) !== v3Object || !refs.has(`${major}^{}`)) {
    fail(`Expected annotated v3 object ${v3Object} on origin; stop and inspect the remote tags.`);
  }
  return refs.get(`${major}^{}`);
}

function checkTag(object, name, target) {
  const tag = git(['cat-file', 'tag', object]);
  if (!tag.startsWith(`object ${target}\ntype commit\ntag ${name}\n`)) {
    fail(`Expected an annotation named ${name} pointing directly to ${target}.`);
  }
}

const previous = checkRemote(expected);
checkTag(expected, 'v3', previous);
checkTag(releaseObject, version, commit);
if (previous === commit) fail(`v3 already points to ${commit}.`);

// Make the tag object without replacing any local ref, even temporarily.
const tagger = git(['var', 'GIT_COMMITTER_IDENT']);
const next = git(
  ['mktag'],
  `object ${commit}\ntype commit\ntag v3\ntagger ${tagger}\n\n${version}\n`,
);
const result = git([
  'push',
  '--porcelain',
  '--no-follow-tags',
  `--force-with-lease=${major}:${expected}`,
  'origin',
  `${next}:${major}`,
]);
// Git reports an identical concurrent push as up-to-date without checking its lease.
if (/^=\t/m.test(result)) fail('Another publisher already moved v3. Inspect the remote tags.');
if (checkRemote(next) !== commit) fail(`Remote v3 does not peel to ${commit}.`);
console.log(`Verified v3 (${next}) and ${version} (${releaseObject}) at ${commit} on origin.`);
