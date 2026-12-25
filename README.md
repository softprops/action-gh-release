<div align="center">
  📦 :octocat:
</div>
<h1 align="center">
  action gh-release
</h1>

<p align="center">
   A GitHub Action for creating GitHub Releases on Linux, Windows, and macOS virtual environments
</p>

<div align="center">
  <img src="demo.png"/>
</div>

<div align="center">
  <a href="https://github.com/softprops/action-gh-release/actions">
		<img src="https://github.com/softprops/action-gh-release/actions/workflows/main.yml/badge.svg"/>
	</a>
</div>

<br />

- [🤸 Usage](#-usage)
  - [Workflows](#workflows)
    - [1. Release when a tag is pushed](#1-release-when-a-tag-is-pushed)
    - [2. Build in parallel, publish from one job](#2-build-in-parallel-publish-from-one-job)
    - [3. Create a draft, publish it later](#3-create-a-draft-publish-it-later)
    - [4. Publish to another repository](#4-publish-to-another-repository)
  - [🚥 Limit releases to pushes to tags](#-limit-releases-to-pushes-to-tags)
  - [⬆️ Uploading release assets](#️-uploading-release-assets)
  - [Protect a published release](#protect-a-published-release)
  - [📝 External release notes](#-external-release-notes)
  - [Rolling releases](#rolling-releases)
  - [💅 Customizing](#-customizing)
    - [inputs](#inputs)
    - [outputs](#outputs)
    - [environment variables](#environment-variables)
  - [Permissions](#permissions)

## 🤸 Usage

Copy the workflow that fits, replace its build step, then adjust it with the
[inputs](#inputs). If a release already exists for the tag, the action updates it.

`v2.6.2` is the final `v2` release and is no longer maintained or supported. It
uses the [Node 20 runtime deprecated by GitHub Actions](https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/).
Upgrade to `v3`, which runs on Node 24. If a problem still reproduces on the
latest `v3`, open a new issue with the exact action ref, workflow run URL,
runner, and relevant logs. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

### Workflows

#### 1. Release when a tag is pushed

**When:** one job builds and publishes. The pushed tag becomes the release tag, and a new
release is published only after its files are uploaded. A rerun replaces files with the same
name and regenerates the notes.

**Permissions:** `contents: write`.

```yaml
name: Release
on:
  push:
    tags: ["v*.*.*"]
permissions:
  contents: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Build
        run: mkdir -p dist && echo "$GITHUB_SHA" > dist/Release.txt
      - uses: softprops/action-gh-release@v3
        with:
          files: dist/*
          fail_on_unmatched_files: true
          generate_release_notes: true
```

#### 2. Build in parallel, publish from one job

**When:** several jobs or runners build the files.

**Permissions:** `contents: write` for the publishing job only.

```yaml
name: Release
on:
  push:
    tags: ["v*.*.*"]
permissions:
  contents: read

jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v7
      - name: Build
        shell: bash
        run: mkdir -p dist && echo "$GITHUB_SHA" > "dist/app-$RUNNER_OS.txt"
      - uses: actions/upload-artifact@v7
        with:
          name: app-${{ matrix.os }}
          path: dist/
          if-no-files-found: error

  publish:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      contents: write
    concurrency:
      group: publish-release-${{ github.ref }}
      cancel-in-progress: false
    steps:
      - uses: actions/download-artifact@v8
        with:
          path: dist
          merge-multiple: true
      - uses: softprops/action-gh-release@v3
        with:
          files: dist/*
          fail_on_unmatched_files: true
```

Give every file a distinct name. Without `merge-multiple: true`, each of several artifacts
is a folder, even if its name ends in `.tar.gz` or `.exe`. The action does not upload folders,
so use `files: dist/*/*` in that case.

**Use one publisher per release.** GitHub's [asset API](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset) does not replace file contents atomically. With `overwrite_files: true`, replacement deletes the old asset before uploading the new one. Competing writers can fail or leave no asset, even if one job reports success. Identical contents do not make concurrent uploads safe.

If several workflow runs in the repository can publish the same tag, use the same `concurrency` group in **every** publishing job. Key it on the actual target repository and tag if they differ from the triggering ref. By default only one job can wait, and a newer one cancels it. If more than two runs may overlap and all must publish, add [`queue: max`](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) to the group. Groups do not coordinate across repositories or guarantee order. `preserve_order` orders uploads only within one invocation; `overwrite_files: false` skips a file already seen but is not a lock.

#### 3. Create a draft, publish it later

**When:** someone reviews the release first, or a prerelease has files and the repository
uses immutable releases. Without `draft: true`, a prerelease is published before its files
are uploaded, and an immutable release then refuses them.

**Permissions:** `contents: write`.

```yaml
name: Release
on:
  push:
    tags: ["v*.*.*"]
permissions:
  contents: write

jobs:
  draft:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Build
        run: mkdir -p dist && echo "$GITHUB_SHA" > dist/Release.txt
      - uses: softprops/action-gh-release@v3
        with:
          draft: true
          # Tags such as v1.2.0-beta.1 become prereleases.
          prerelease: ${{ contains(github.ref_name, '-') }}
          files: dist/*
          fail_on_unmatched_files: true

  publish:
    needs: draft
    runs-on: ubuntu-latest
    # Add required reviewers to this environment. Without them, this job starts at once.
    environment: release
    steps:
      - uses: softprops/action-gh-release@v3
```

The `publish` job finds the draft by its tag and publishes it otherwise unchanged. Rerunning
the `draft` job after that updates the published release; it does not become a draft again.

To start another workflow from this release, listen for `release` with `types: [published]`;
`prereleased` does not fire for a published draft. Pass a PAT or GitHub App token as `token`
in the `publish` job, because a release published with the default token starts no workflow.

#### 4. Publish to another repository

**When:** the release belongs in another repository, such as public downloads for private source.

**Permissions:** `contents: read` for the default token, which cannot write to another
repository. Store a PAT with **Contents: write** on the target repository as a secret. For a
GitHub App, create the token with [`actions/create-github-app-token`](https://github.com/actions/create-github-app-token)
and set its `owner` and `repositories` to the target.

```yaml
name: Release
on:
  push:
    tags: ["v*.*.*"]
permissions:
  contents: read

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Build
        run: mkdir -p dist && echo "$GITHUB_SHA" > dist/Release.txt
      - uses: softprops/action-gh-release@v3
        with:
          token: ${{ secrets.RELEASE_TOKEN }}
          repository: my-org/downloads
          tag_name: ${{ github.ref_name }}
          target_commitish: main
          files: dist/*
          fail_on_unmatched_files: true
```

GitHub creates the tag in the target repository, so `target_commitish` must be a branch or
commit that exists **there**. Do not use `github.sha`: it belongs to the source repository.

### 🚥 Limit releases to pushes to tags

If the workflow also runs for branches, add `if: github.ref_type == 'tag'` to the release step.
To release from a branch push, a schedule or `workflow_dispatch`, set `tag_name`. Add
`target_commitish: ${{ github.sha }}` to tag the commit that was built.

### ⬆️ Uploading release assets

List file names or globs in `files`, one per line after a `|`. They are relative to
`working_directory` if you set it:

```yaml
- uses: softprops/action-gh-release@v3
  with:
    working_directory: dist
    files: |
      Release.txt
      checksums/*.txt
      libs/!(*-unshaded).jar
```

- **Quotes:** do not quote patterns after `|`. YAML keeps the quotes, so nothing matches.
- **Exclusions:** `libs/!(*-unshaded).jar` selects every jar except the `-unshaded` ones. A separate `!pattern` line does not exclude anything.
- **Folders:** `dist/*` selects only files directly in `dist`; `dist/**` includes subfolders. Releases have no folders, so pack a directory tree into one archive to keep its structure.
- **Lists from another step:** commas also separate patterns. For a JSON array, use `files: ${{ join(fromJSON(steps.build.outputs.paths), ',') }}`. In an expression, `'\n'` is not a line break. Paths that contain a comma do not work.
- **Windows:** both `\` and `/` path separators are accepted. A backslash is always a separator there, so it cannot escape a character; on Linux and macOS it can. To match a literal `[`, `*` or `?`, put it in brackets: `[[]1].zip` matches `[1].zip` on every platform.

### Protect a published release

By default the action updates a release that already exists for the tag. To protect a
published release, for example when a version was not bumped, set `fail_on_published_release`.
**This needs v3.2.0 or later.** Earlier versions only warn about an unexpected input and still
update the release.

```yaml
- name: Release
  uses: softprops/action-gh-release@v3
  with:
    files: dist/*
    fail_on_published_release: true
```

- If the tag already has a published release, the step fails before it changes or uploads
  anything. **Published prereleases count too.** The error names the release. Use a new tag,
  or remove the input to update that release.
- Drafts do not count. An existing draft for the tag is reused, so you can rerun a job that
  failed before publishing, or prepare a draft with `draft: true` and publish it in a later step.
- A git tag without a release is not a failure.
- After the release is published, every other step, matrix job or rerun that sets this input
  for the same tag fails.
- A draft without a tag is not checked, because it never matches a published release.

**This is a check, not a lock.** If a published release appears only after this run created its
own draft, the action deletes that duplicate draft and fails. If the draft was not deleted,
the error names it. Runs that overlap can still change the same release, so they still need
the `concurrency` group from workflow 2.

**Prereleases with files:** `prerelease: true` publishes first and uploads afterwards. If an
upload fails, a rerun with this input fails too, because the prerelease already exists. Upload
to a draft and publish it afterwards instead, as in workflow 3.

### 📝 External release notes

Write the notes to a file with any tool, then pass it as `body_path`. This example uses the
message of an annotated tag, without its title line. It needs `actions/checkout` v6.0.2 or
later. For a lightweight tag, git returns the commit message instead.

```yaml
- uses: actions/checkout@v7
- run: git tag -l --format='%(contents:body)' "$GITHUB_REF_NAME" > notes.md
- uses: softprops/action-gh-release@v3
  with:
    body_path: notes.md
```

With `generate_release_notes`, set `previous_tag` if GitHub's default comparison range does
not match the release series you want to publish.

```yaml
- uses: softprops/action-gh-release@v3
  with:
    tag_name: stage-2026-03-15
    target_commitish: ${{ github.sha }}
    previous_tag: prod-2026-03-01
    generate_release_notes: true
```

On reruns, `generate_release_notes: true` replaces the existing release body with
fresh notes unless `append_body: true` is set. To keep a manual introduction,
supply it via `body` or `body_path` on each run.

### Rolling releases

For one release that follows a branch, such as `nightly`, move the tag with git first. The
action does not move an existing tag, and GitHub ignores `target_commitish` once the tag exists.

```yaml
- uses: actions/checkout@v7
- name: Move the tag
  run: |
    git tag -f nightly "$GITHUB_SHA"
    git push -f origin refs/tags/nightly
- uses: softprops/action-gh-release@v3
  with:
    tag_name: nightly
    prerelease: true
    files: dist/*
```

- The job needs `contents: write`, and a [`concurrency` group](#2-build-in-parallel-publish-from-one-job) because branch pushes can overlap.
- This does not work with immutable releases: the tag and files are locked, and the tag name cannot be reused even after you delete the release.
- Repository rules can block the force push. Anyone who already fetched the tag needs `git fetch --tags --force`.
- Files with the same name are replaced; all other files stay. To keep only the newest files, or to get a new release date, add this step before the action. The release is missing until the action creates it again:

```yaml
- run: if gh release view nightly; then gh release delete nightly --yes; fi
  env:
    GH_TOKEN: ${{ github.token }}
```

### 💅 Customizing

#### inputs

The following are optional as `step.with` keys

| Name                       | Type    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `body`                     | String  | Text communicating notable changes in this release                                                                                                                                                                                                                                                                                                                                                                                              |
| `body_path`                | String  | Path to load text communicating notable changes in this release. Resolved from the workspace, not `working_directory`. If it cannot be read, `body` or generated notes are used; without either the step fails                                                                                                                                                                                                                                                      |
| `draft`                    | Boolean | Keep the release as a draft. Defaults to false. When reusing an existing draft release, set this to true to keep it draft; omit it to publish after upload.                                                                                                                                                                                                                                                                                 |
| `prerelease`               | Boolean | Indicator of whether or not is a prerelease                                                                                                                                                                                                                                                                                                                                                                                                     |
| `preserve_order`           | Boolean | Upload assets sequentially in the provided order. This controls the action's upload behavior, but it does not control the final asset ordering that GitHub may display on the release page or return from the Releases API.                                                                                                                                                                                                                 |
| `files`                    | String  | Globs of paths to assets to upload for release, separated by newlines or commas. Overlapping globs upload each matched path once, at its first match. Directories are not uploaded: use `dist/**` for the files inside `dist`, or archive it first. Put a glob metacharacter in brackets to match it literally: `[[]1].zip` matches `[1].zip`. `~/...` expands to the runner home directory. On Windows, both `\` and `/` separators are accepted. GitHub may normalize raw asset filenames that contain special characters; the action restores the asset label when possible, but the final download name remains GitHub-controlled. |
| `working_directory`        | String  | Base directory to resolve `files` globs against. Use this when release assets live under a subdirectory. If omitted, the action resolves `files` from `${{ github.workspace }}`.                                                                                                                                                                                                                                                          |
| `overwrite_files`          | Boolean | Indicator of whether files should be overwritten when they already exist. Defaults to true                                                                                                                                                                                                                                                                                                                                                      |
| `name`                     | String  | Name of the release. defaults to tag name                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tag_name`                 | String  | Tag for the release. Defaults to the tag that triggered the workflow. Set it for any other trigger, such as a branch push, a schedule or `workflow_dispatch`. The tag does not have to exist: GitHub creates it when the release is published. `refs/tags/<name>` values are normalized to `<name>`.                                                                                                                                                                                                                                                                                                                                                |
| `fail_on_unmatched_files`  | Boolean | Indicator of whether to fail if any of the `files` globs match nothing. Warns if `files` is empty. Defaults to false                                                                                                                                                                                                                                                                                                                                                                        |
| `fail_on_published_release` | Boolean | Fail before changing or uploading anything if the tag already has a published release, including a published prerelease. An existing draft is still reused. This is not a lock for overlapping runs. Defaults to false, which updates the existing release. Needs v3.2.0 or later. See [Protect a published release](#protect-a-published-release) |
| `repository`               | String  | Name of a target repository in `<owner>/<repo>` format. Defaults to GITHUB_REPOSITORY env variable. If the repository was renamed, the action warns and uses its current name                                                                                                                                                                                                                                                                                                                                              |
| `target_commitish`         | String  | Commitish value that determines where the Git tag is created from. Can be any branch or commit SHA. Defaults to repository default branch. GitHub ignores it if the tag already exists. When creating a new tag for an older commit, `github.token` may not have permission to create the ref; use a PAT or another token with sufficient contents permissions if you hit `403 Resource not accessible by integration`.                                                                 |
| `token`                    | String  | Authorized GitHub token or PAT. Defaults to `${{ github.token }}` when omitted. Pass a PAT here: a `GITHUB_TOKEN` environment variable is ignored unless this input is `""`. A composite action that wraps this one should omit the input or pass `${{ inputs.token \|\| github.token }}`.                                                                                                                                                  |
| `discussion_category_name` | String  | If specified, a discussion of the specified category is created and linked to the release. The value must be a category that already exists in the repository. For more information, see ["Managing categories for discussions in your repository."](https://docs.github.com/en/discussions/managing-discussions-for-your-community/managing-categories-for-discussions-in-your-repository)                                                     |
| `generate_release_notes`   | Boolean | Whether to automatically generate the name and body for this release. If name is specified, the specified name will be used; otherwise, a name will be automatically generated. If body is specified, the body will be pre-pended to the automatically generated notes. See the [GitHub docs for this feature](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes) for more information |
| `previous_tag`             | String  | Optional. When `generate_release_notes` is enabled, use this tag as GitHub's `previous_tag_name` comparison base. If omitted, GitHub chooses the comparison base automatically.                                                                                                                                                                                                               |
| `append_body`              | Boolean | Append to existing body instead of overwriting it                                                                                                                                                                                                                                                                                                                                                                                               |
| `make_latest`              | String  | Specifies whether this release should be set as the latest release for the repository. Drafts and prereleases cannot be set as latest. Can be `true`, `false`, or `legacy`. Uses GitHub api defaults if not provided                                                                                                                                                                                                                            |

Boolean inputs accept `true` or `false`, and `make_latest` also accepts `legacy`, in any
letter case, with or without surrounding spaces. `repository` must be exactly `owner/name`,
not a URL. An omitted or empty input keeps its default. Any other value, such as `yes`, `1`
or only spaces, fails the step before anything is sent to GitHub, and one error lists every
such input. Before v3.2.0 an unrecognized boolean meant `false`: `draft: 'yes'` published the
release, and `overwrite_files: 'no'` kept existing assets. Write `draft: true` or
`overwrite_files: false` instead.

With `fail_on_unmatched_files: true`, an empty or omitted `files` input logs a warning, because
an empty variable looks the same as an omitted input. A later version will fail instead. In a
shared workflow where files are optional, use `fail_on_unmatched_files: ${{ inputs.files != '' }}`.

The combined release body, including generated notes, is limited to 125,000 Unicode
code points. The action warns and truncates longer text before sending it.

💡 When providing a `body` and `body_path` at the same time, `body_path` will be
attempted first, then falling back on `body` with a warning if the path can not be read
from. Without a non-blank `body` or `generate_release_notes: true`, an unreadable `body_path`
fails the step before anything is sent to GitHub. For an optional file, use
`body_path: ${{ hashFiles('notes.md') && 'notes.md' || '' }}`. `body_path` is resolved from
the workspace, not from `working_directory`.

💡 When the release info keys (such as `name`, `body`, `prerelease`, etc.) are not
explicitly set and there is already an existing release for the tag, the release
will retain its original info. Uploading assets to an existing release does not
require a release metadata update when its requested values are unchanged.
Other edits also leave `target_commitish` out of the update unless it changes.
If a requested metadata change is denied, the action fails before uploading.

Parallel uploads keep at most eight asset files open. Small files (up to
16 KiB) can be read and closed before transmission, allowing more requests
to overlap when the runner has enough resources. Larger files stream in
bounded chunks. `preserve_order: true` uploads one file at a time in the
original order regardless of size.

**Performance on reruns:** replacing an existing asset requires a delete
followed by an upload. The action allows fewer simultaneous replacements
than new uploads, so replacing many small files can take longer than in
v3.0.6, especially on high-latency connections. This also affects batches
that mix replacements and new files. The default still replaces identical
files. Set `overwrite_files: false` only when you intend to keep **all**
existing matches, even if their contents differ.

Give each file a distinct release name, even with `preserve_order: true`.
Overlapping patterns selecting the same path are fine. GitHub renames uploads:
accents are dropped, every other run of characters outside `A-Z a-z 0-9 - _ + @`
becomes one dot, and names are compared without regard to case. Different paths
that would share a stored name, such as `app~1.zip` and `app.1.zip`, or two names
written entirely in Chinese with the same extension, fail before the release is
created or edited. Servers that keep filenames, such as Gitea, compare exact names.

A rerun finds the renamed asset by its stored name and replaces it, or keeps it with
`overwrite_files: false`. If its label shows that the name belongs to a different
file, the step fails instead of replacing or skipping it. An exact asset filename takes precedence over
unrelated display labels. A label alone is not permission to delete. Resolve
ambiguous names manually; an upload conflict never authorizes deleting another asset.

The action opens a replacement file before deleting the original. At most
eight replacements can be unresolved in one invocation. On a terminal upload
or delete failure it stops admitting deletions and lets started work finish,
including uploads whose originals have already been deleted. A failed upload
can leave the name missing. This is **not** a limit of eight files lost across
a run or repeated interruptions; successful replacement also removes the old ID.

Before rerunning, inspect the reported original IDs and current release inventory.
Check contents by asset ID, not just a cached download URL. The provider may have
accepted a write without returning a response. Rerunning with the intended files
can restore missing names, not previous versions or IDs.
A failed upload is not treated as successful just because an asset with the
same name is visible. Label restoration is best effort and only updates the
asset ID returned by the upload. A failed label update does not fail the step.
If GitHub rate limits it, the action starts no further replacements, and fails
only if some were still waiting.
When the provider supplies a SHA-256 digest, the action compares it with the
bytes streamed to that upload. A mismatch fails the step without another write.
Before publishing a draft the action checks upload receipts against the release
inventory, including any available SHA-256 digests. A mismatch, inconsistent
identity, or missing upload blocks publication. This cannot undo writes to an
already published release or prevent changes after verification.
If the publish request ends without a clear answer, the action reads that release
by ID. It continues if the release is published, and repeats the request once if it
is still the same draft. Otherwise it fails and names the release to inspect.
Providers without SHA-256 digests retain normal upload behavior; a successful
response is not independent proof of the stored bytes.

💡 Draft status is handled separately during finalization. If the action reuses an
existing draft release, set `draft: true` to keep it draft; if `draft` is omitted,
the action will publish that draft after uploading assets.

💡 A draft without a tag (`draft: true` on a branch push without `tag_name`) is identified
by its `name`. A rerun updates the draft without a tag that has exactly the same name, and
creates a new draft if there is none. Drafts without a name match each other. If several
drafts match, the step fails and lists their IDs before changing anything. Give each workflow
its own `name`, or set `tag_name`. A changing name, such as one with a date, creates a new
draft each time. `generate_release_notes` needs a tag and fails without one.

💡 GitHub immutable releases lock assets after publication. When the provider
reports `immutable: true`, the action refuses asset additions and replacements
before sending mutations. Metadata-only edits and skipping existing files
with `overwrite_files: false` remain supported. Standard releases in this
action already upload assets before publishing, but prereleases stay published by
default so `release.prereleased` workflows keep firing. On an immutable-release
repository, use [workflow 3](#3-create-a-draft-publish-it-later) for prereleases with files.

💡 GitHub may normalize or rewrite uploaded asset filenames that contain special or
non-ASCII characters. This action uploads the requested file, but it cannot force the
final asset name that GitHub stores or returns from the Releases API. In particular,
4-byte Unicode characters such as emoji cannot currently be restored via asset labels.

#### outputs

The following outputs can be accessed via `${{ steps.<step-id>.outputs }}` from this action

| Name         | Type   | Description                                                                                                                                                                               |
| ------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`        | String | Github.com URL for the release                                                                                                                                                            |
| `id`         | String | Release ID                                                                                                                                                                                |
| `created`    | String | `true` if this step created the final release, including a new draft or prerelease. `false` if it reused a release, even when publishing an existing draft. |
| `tag_name`   | String | Tag name returned by the API for the final release. |
| `upload_url` | String | URL for uploading assets to the release                                                                                                                                                   |
| `body`       | String | Final release body returned by the API, or an empty string if the body is null or absent. |
| `assets`     | String | JSON array containing information about each updated (newly uploaded or overwritten) asset, in the format given [here](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) (minus the `uploader` field) |

If an uploaded ID is missing from the inventory, the action refreshes once
and fails if it is still absent. After publishing, `assets` uses the published
response or a fresh listing, never the draft's temporary download URL.
A current asset ID does not invalidate caches of a previously used public URL.

To run a later step only when the `release` step created a release, use
`if: steps.release.outputs.created == 'true'`. This checks creation, not publication.
When the response to creation is lost and the action recovers a matching
release, `created` is `false` because ownership could not be confirmed.

As an example, you can use `${{ fromJSON(steps.<step-id>.outputs.assets)[0].browser_download_url }}` to get the download URL of the first asset.

`body` includes generated, appended, or existing notes as returned by the release API.
It reflects any truncation before publication, so it may differ from the original input.

Treat release notes as untrusted text. Pass them through `env` and quote the variable
rather than inserting an expression directly into a shell script:

```yaml
# After a release step with id: release that declares the body output:
- name: Save release notes
  shell: bash
  env:
    RELEASE_BODY: ${{ steps.release.outputs.body }}
  run: printf '%s' "$RELEASE_BODY" > release-notes.md
```

Large bodies can exceed the runner's environment variable limits. Promoting
`assets` and `body` to job outputs counts their **combined** size toward GitHub's
1 MB per job and 50 MB per workflow run limits, estimated using UTF-16.
For large releases, pass just `id` and fetch the body directly into a file.

#### environment variables

Use inputs instead of environment variables. A PAT in `env: GITHUB_TOKEN` has had no
effect since v2.5.3, because `token` defaults to `github.token`.

| Name                | Description                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `GITHUB_TOKEN`      | Used only when the `token` input is an empty string                                         |
| `GITHUB_REPOSITORY` | Set by the runner to the current repository. Use the `repository` input for another one      |

> **⚠️ Note:** This action was previously implemented as a Docker container, limiting its use to GitHub Actions Linux virtual environments only. With recent releases, we now support cross platform usage. You'll need to remove the `docker://` prefix in these versions

### Permissions

This Action requires the following permissions on the GitHub integration token:

```yaml
permissions:
  contents: write
  discussions: write # only with discussion_category_name
```

`github.token` can write only to the repository that runs the workflow. To release in
another `repository`, pass a PAT with Contents write access through `token`.

If the tagged commit adds or changes files in `.github/workflows` relative to the default
branch, GitHub also requires permission to modify workflows, which `github.token` cannot
have. Without it, GitHub answers 403 or 404. Pass a PAT with Contents and Workflows write
access, or a classic PAT with the `repo` and `workflow` scopes.

[GitHub token permissions](https://docs.github.com/en/actions/security-guides/automatic-token-authentication#permissions-for-the-github_token) can be set for an individual job, workflow, or for Actions as a whole.

Note that if you intend to run workflows on the release event (`on: { release: { types: [published] } }`), you need to pass
a personal access token or GitHub App token as `token`, as the [default `secrets.GITHUB_TOKEN` does not trigger another workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow).

Doug Tangren (softprops) 2019
