## 3.2.0

This release can protect published releases from accidental changes, keeps unrelated drafts apart, and rejects input values that used to be misread. Creating a release is also about three seconds faster on GitHub.

### Before upgrading

If you use `@v3`, you get this release automatically. The following now fail before anything is sent to GitHub. One error lists every unsupported value.

| Input | Now fails | What to do |
| --- | --- | --- |
| Boolean inputs | Anything except `true` or `false`, such as `yes`, `1`, `0`, `no` or only spaces | Such a value counted as `false`. Use `false` to keep that, or `true` if you meant it. v3.1.1 warns about it. |
| `make_latest` | Anything except `true`, `false` or `legacy` | Such a value was ignored. Remove it to keep that. v3.1.1 warns about it. |
| `repository` | Anything except `owner/name`, such as a URL or a trailing slash | Use `owner/name`. |
| `body_path` | A file that cannot be read, without `body` or `generate_release_notes: true` | Fix the path. It is resolved from the workspace. For an optional file, use `${{ hashFiles('notes.md') && 'notes.md' \|\| '' }}`. |
| `generate_release_notes` | `true` without a tag, even for a draft | Set `tag_name`. |

Letter case and surrounding spaces do not matter, and empty or omitted inputs keep their defaults. `make_latest: True` was ignored before and is applied now.

**Drafts without a tag.** A run without a tag now updates only a draft with exactly the same `name`. If the name changes on every run, for example because it contains a date, each run creates a new draft. If several drafts have that name, the step fails and lists them.

**Logs.** Several log and error texts are different. Use the outputs instead of parsing the log.

### Protect a published release

```yaml
- uses: softprops/action-gh-release@v3
  with:
    files: dist/*
    fail_on_published_release: true
```

With this new input, the step fails before it changes or uploads anything if the tag already has a published release. Published prereleases count too. Drafts do not count, so a failed job can be rerun. It is a check, not a lock: runs that can overlap still need a concurrency group. The default is `false` (#938, #944).

### Fixes

- Never turn a published release back into a draft. If someone published a release while a run was updating it, the update could take it offline again. Earlier versions are affected (#946).
- Reuse a draft without a tag only if its name matches. Before, a run could overwrite an unrelated draft (#935).
- Replace and label assets again when `repository` holds a former repository name. This failed since v3.1.0 (#939).
- Accept a release that another run published at the same moment. Since v3.1.0 the later run failed with "Published releases must have a valid tag". The action never repeats the rejected request, and warns that this run's `make_latest` or `prerelease` value may not have been applied. The run can still fail if the other one needs more than about a second to publish; the release itself is complete either way (#942, #943).
- Apply the requested name, notes and other fields when an older release becomes visible only after creating one (#935).
- Retry temporary errors in all remaining release reads (#936).
- Warn when `fail_on_unmatched_files` is `true` and `files` is empty. A later version will fail (#937, #945).
- Explain a missing tag, a denied release write, and `files` patterns that match only directories, each with the fix (#939).

### Performance

- Create a release without a two-second wait. On GitHub, creating a draft with one small file took 3.3 to 4.0 seconds, compared with 6.4 to 7.5 seconds for v3.1.1 (#941).
- Search each `files` pattern once instead of twice (#936).
- On servers that do not report asset digests, check large replacements with far fewer requests. Replacing 200 files next to 1,000 others took 212 read requests instead of 2,412 (#936).

Upload speed and the limit of eight unresolved replacements are unchanged.

### Compatibility

- One publisher per release is still the supported setup. GitHub has no atomic way to replace an asset, so runs that replace the same file at the same time can still lose it (#875).
- Tested on GitHub.com with Linux, Windows and macOS runners, and with Gitea 1.24 and 1.26. GitHub Enterprise Server and live immutable releases were not tested.
- The README now starts with four complete workflows, and there is a security policy (#940).

## 3.1.1

This patch fixes regressions in 3.1.0. Reruns work again for files that GitHub renames, such as `pkg_1.0~rc1.deb`, `app (1).zip` or accented names, and an unclear response to the final publish request no longer fails a finished release.

- Replace assets that GitHub renamed on upload, instead of failing with "Ambiguous release asset". A label alone still never authorizes a deletion (#923).
- Fail before changing a release when two different files would get the same name on GitHub, for example `app~1.zip` and `app.1.zip`, or names that differ only in case. This includes a file already on the release, which `overwrite_files: false` could skip over. Servers that keep filenames, such as Gitea, compare exact names (#923, #932).
- After a server error or lost response while publishing, check the release and continue if it is published, or publish the unchanged draft once more. Show GitHub's reason when it rejects the request (#925, #932).
- Keep verified uploads when the optional label update fails or is rate limited (#926).
- Accept `true` and `false` in any letter case, so `draft: 'True'` keeps a draft (#928).
- Warn when a draft without a tag updates a draft with a different name (#929).
- Correct the documentation for the `tag_name` default, glob escaping on Windows and `token` (#927).

**Check your inputs.** Other boolean values, such as `yes` or `1`, still count as `false`, but now log a warning that names the effect. `overwrite_files: 'no'` keeps existing assets. v3.2.0 will reject these values. `overwrite_files: 'TRUE'` now replaces assets; before, it silently skipped them.

**File patterns.** With the updated glob library (#922), a range with a zero-padded step, such as `file{1..10..02}.zip`, no longer pads its results: it matches `file1.zip`, not `file01.zip`, as in Bash. Pad an endpoint to keep the old names: `file{01..10..2}.zip`.

**Known limitation.** Since 3.1.0, replacing or labeling assets fails if `repository` still names a repository by its former name. Nothing is deleted. Use the current name.

## 3.1.0

This release adds three outputs for downstream steps, bounds upload resource use and checks the provider's asset inventory before publishing a draft. It keeps the Node 24 runtime and existing input defaults.

**Before upgrading:** give each asset a unique filename, including after provider normalization. Distinct paths with conflicting names now fail instead of letting the last upload win. Overlapping globs that select the same path still upload it once. A rejected upload, ambiguous replacement or unresolved upload ID fails the step rather than reporting an unverified result.

**Replacement tradeoff:** uploads of new files can overlap more than replacements. Replacing many existing files can take longer than in v3.0.6 because the action limits unresolved replacements to eight per invocation. This is not rollback protection. Keep one publisher per release and inspect the inventory after an interruption.

- Use `created` and `tag_name` to distinguish a newly created release from a reused one, and `body` to read the final release notes (#900, #901).
- Replacement now checks the local file before deleting the old asset. Parallel uploads are bounded and active uploads finish before an error is reported. Replacement is still non-atomic; use one publisher per release (#888, #889).
- A display label or duplicate-upload error no longer authorizes deleting another asset (#914).
- Refuse prohibited changes to known immutable releases. Stop new deletions at terminal response headers and report unresolved original IDs after in-flight work drains (#916, #917).
- Preserve omitted titles, distinguish note-generation errors from missing releases, and keep all 125,000 Unicode characters before truncating with a warning (#892, #893, #895).
- Improve retry diagnostics and transient read handling. Check uploaded IDs and available SHA-256 digests before publishing drafts. Incomplete listings are refreshed once; unresolved uploads fail the step (#915).
- Reject failed POSTs and mismatched digests instead of claiming an unconfirmed asset. Label recovery only touches the uploaded ID. Providers without digests remain supported (#905, #906).
- Stop polling when post-create reads exhaust their budget or encounter access errors. A lost creation response is reconciled against the actual truncated notes (#908).
- Let small files upload in parallel without keeping each file open for the whole request. Large files still stream, and `preserve_order` remains strictly sequential.

## 3.0.6

- maintenance release with updated dependencies

## 3.0.5

Release reruns now replace generated notes instead of duplicating them, and asset-only runs skip unchanged release metadata. Explicitly requested edits still fail if GitHub denies them. Draft discovery avoids downloading unrelated releases' asset lists, and overlapping file patterns upload each matched path once.

- Notes and metadata: @ump45nose (#844) and @danoli3 (#852), integrated in #872. With `generate_release_notes: true`, reruns replace existing notes, including manual edits. Supply `body` or `body_path` on each run to keep an introduction. Set `append_body: true` only if you want the old text and another generated block.
- Draft lookup: @cxzhong (#834), integrated in #871. A draft deleted by another job during lookup no longer hides other matching drafts. Servers without a GraphQL endpoint retain a REST fallback.
- Overlapping globs: @simpleqt (#860). This deduplicates matched paths, not distinct files with the same asset name.
- Documentation and maintenance: corrected CI badge by @sarankumar1325 (#858); dependency updates in #870.

## 3.0.4

- maintenance release with updated dependencies

## 3.0.3

`3.0.3` is a maintenance release with updated dependencies. It also safely
classifies malformed GitHub API errors to avoid secondary failures (#822).

## What's Changed

### Bug fixes 🐛

* fix: safely classify GitHub API errors by @chenrui333 in https://github.com/softprops/action-gh-release/pull/822

### Other Changes 🔄

* dependency updates

## 3.0.2

`3.0.2` is a patch release focused on release reliability and compatibility. It
reuses existing draft releases when publishing prereleases, supports replacing
release assets on Gitea, hardens streamed asset uploads, and provides clearer
release-creation diagnostics. It also includes TypeScript, coverage, and tooling
maintenance merged since `3.0.1`.

This release fixes #795, #438, and #803. The upload transport hardening covers the
historical failure reported in #790, although current hosted Node 24 runners did
not reproduce it naturally. The diagnostics work is related to #786 and does not
claim a reproducible release-creation fix.

## What's Changed

### Exciting New Features 🎉

* feat: improve release error reporting and test coverage by @chenrui333 in https://github.com/softprops/action-gh-release/pull/813

### Bug fixes 🐛

* fix: publish existing draft releases as prereleases by @godfengliang in https://github.com/softprops/action-gh-release/pull/801
* fix: upload small checksum assets reliably by @chenrui333 in https://github.com/softprops/action-gh-release/pull/815
* fix: replace existing release assets on Gitea by @chenrui333 in https://github.com/softprops/action-gh-release/pull/816
* fix: clarify release creation 404 errors by @chenrui333 in https://github.com/softprops/action-gh-release/pull/817

### Other Changes 🔄

* chore(deps): upgrade TypeScript to 7 by @chenrui333 in https://github.com/softprops/action-gh-release/pull/812
* chore(deps): remove unused TypeScript tooling by @chenrui333 in https://github.com/softprops/action-gh-release/pull/814
* dependency, Node 24 pin, and CI maintenance merged since `3.0.1`

## 3.0.1

- maintenance release with updated dependencies

## 3.0.0

`3.0.0` is a major release that moves the action runtime from Node 20 to Node 24.
Use `v3` on GitHub-hosted runners and self-hosted fleets that already support the
Node 24 Actions runtime. `v2.6.2` was the final Node 20-compatible release and is
no longer maintained or supported.

## What's Changed

### Other Changes 🔄

* Move the action runtime and bundle target to Node 24
* Update `@types/node` to the Node 24 line and allow future Dependabot updates
* Keep the floating major tag on `v3`; freeze `v2` at the final `v2.6.2` release

## 2.6.2

`2.6.2` is the final `v2` release and is no longer maintained or supported. Upgrade
to `v3` for the supported Node 24 runtime and current fixes.

## What's Changed

### Other Changes 🔄

* chore(deps): bump picomatch from 4.0.3 to 4.0.4 by @dependabot[bot] in https://github.com/softprops/action-gh-release/pull/775
* chore(deps): bump brace-expansion from 5.0.4 to 5.0.5 by @dependabot[bot] in https://github.com/softprops/action-gh-release/pull/777
* chore(deps): bump vite from 8.0.0 to 8.0.5 by @dependabot[bot] in https://github.com/softprops/action-gh-release/pull/781

## 2.6.1

`2.6.1` is a patch release focused on restoring linked discussion thread creation when
`discussion_category_name` is set. It fixes `#764`, where the draft-first publish flow
stopped carrying the discussion category through the final publish step.

If you still hit an issue after upgrading, please open a report with the bug template and include a minimal repro or sanitized workflow snippet where possible.

## What's Changed

### Bug fixes 🐛

* fix: preserve discussion category on publish by @chenrui333 in https://github.com/softprops/action-gh-release/pull/765

## 2.6.0

`2.6.0` is a minor release centered on `previous_tag` support for `generate_release_notes`,
which lets workflows pin GitHub's comparison base explicitly instead of relying on the default range.
It also includes the recent concurrent asset upload recovery fix, a `working_directory` docs sync,
a checked-bundle freshness guard for maintainers, and clearer immutable-prerelease guidance where
GitHub platform behavior imposes constraints on how prerelease asset uploads can be published.

If you still hit an issue after upgrading, please open a report with the bug template and include a minimal repro or sanitized workflow snippet where possible.

## What's Changed

### Exciting New Features 🎉

* feat: support previous_tag for generate_release_notes by @pocesar in https://github.com/softprops/action-gh-release/pull/372

### Bug fixes 🐛

* fix: recover concurrent asset metadata 404s by @chenrui333 in https://github.com/softprops/action-gh-release/pull/760

### Other Changes 🔄

* docs: clarify reused draft release behavior by @chenrui333 in https://github.com/softprops/action-gh-release/pull/759
* docs: clarify working_directory input by @chenrui333 in https://github.com/softprops/action-gh-release/pull/761
* ci: verify dist bundle freshness by @chenrui333 in https://github.com/softprops/action-gh-release/pull/762
* fix: clarify immutable prerelease uploads by @chenrui333 in https://github.com/softprops/action-gh-release/pull/763

## 2.5.3

`2.5.3` is a patch release focused on the remaining path-handling and release-selection bugs uncovered after `2.5.2`.
It fixes `#639`, `#571`, `#280`, `#614`, `#311`, `#403`, and `#368`.
It also adds documentation clarifications for `#541`, `#645`, `#542`, `#393`, and `#411`,
where the current behavior is either usage-sensitive or constrained by GitHub platform limits rather than an action-side runtime bug.

If you still hit an issue after upgrading, please open a report with the bug template and include a minimal repro or sanitized workflow snippet where possible.

## What's Changed

### Bug fixes 🐛

* fix: prefer token input over GITHUB_TOKEN by @chenrui333 in https://github.com/softprops/action-gh-release/pull/751
* fix: clean up duplicate drafts after canonicalization by @chenrui333 in https://github.com/softprops/action-gh-release/pull/753
* fix: support Windows-style file globs by @chenrui333 in https://github.com/softprops/action-gh-release/pull/754
* fix: normalize refs-tag inputs by @chenrui333 in https://github.com/softprops/action-gh-release/pull/755
* fix: expand tilde file paths by @chenrui333 in https://github.com/softprops/action-gh-release/pull/756

### Other Changes 🔄

* docs: clarify token precedence by @chenrui333 in https://github.com/softprops/action-gh-release/pull/752
* docs: clarify GitHub release limits by @chenrui333 in https://github.com/softprops/action-gh-release/pull/758
* documentation clarifications for empty-token handling, `preserve_order`, and special-character asset filename behavior

## 2.5.2

`2.5.2` is a patch release focused on the remaining release-creation and prerelease regressions in the `2.5.x` bug-fix cycle.
It fixes `#705`, fixes `#708`, fixes `#740`, fixes `#741`, and fixes `#722`.
Regression testing covers the shared-tag race, prerelease event behavior, dotfile asset labels,
same-filename concurrent uploads, and blocked-tag cleanup behavior.

If you still hit an issue after upgrading, please open a report with the bug template and include a minimal repro or sanitized workflow snippet where possible.

## What's Changed

### Bug fixes 🐛

* fix: canonicalize releases after concurrent create by @chenrui333 in https://github.com/softprops/action-gh-release/pull/746
* fix: preserve prereleased events for prereleases by @chenrui333 in https://github.com/softprops/action-gh-release/pull/748
* fix: restore dotfile asset labels by @chenrui333 in https://github.com/softprops/action-gh-release/pull/749
* fix: handle upload already_exists races across workflows by @api2062 in https://github.com/softprops/action-gh-release/pull/745
* fix: clean up orphan drafts when tag creation is blocked by @chenrui333 in https://github.com/softprops/action-gh-release/pull/750

## 2.5.1

`2.5.1` is a patch release focused on regressions introduced in `2.5.0` and on release lookup reliability.
It fixes `#713`, addresses `#703`, and fixes `#724`. Regression testing shows that
current `master` no longer reproduces the finalize-race behavior reported in `#704` and `#709`.

## What's Changed

### Bug fixes 🐛

* fix: fetch correct asset URL after finalization; test; some refactoring by @pzhlkj6612 in https://github.com/softprops/action-gh-release/pull/738
* fix: release marked as 'latest' despite make_latest: false by @Boshen in https://github.com/softprops/action-gh-release/pull/715
* fix: use getReleaseByTag API instead of iterating all releases by @kim-em in https://github.com/softprops/action-gh-release/pull/725

### Other Changes 🔄

* dependency updates, including the ESM/runtime compatibility refresh in https://github.com/softprops/action-gh-release/pull/731

## 2.5.0

## What's Changed

### Exciting New Features 🎉

* feat: mark release as draft until all artifacts are uploaded by @dumbmoron in https://github.com/softprops/action-gh-release/pull/692

### Other Changes 🔄

* dependency updates

## 2.4.2

## What's Changed

### Exciting New Features 🎉

* feat: Ensure generated release notes cannot be over 125000 characters by @BeryJu in https://github.com/softprops/action-gh-release/pull/684

### Other Changes 🔄

* dependency updates

## 2.4.1

## What's Changed

### Other Changes 🔄

* fix(util): support brace expansion globs containing commas in parseInputFiles by @Copilot in https://github.com/softprops/action-gh-release/pull/672
* fix: gracefully fallback to body when body_path cannot be read by @Copilot in https://github.com/softprops/action-gh-release/pull/671

## 2.4.0

## What's Changed

### Exciting New Features 🎉

* feat(action): respect working_directory for files globs by @stephenway in https://github.com/softprops/action-gh-release/pull/667

## 2.3.4

## What's Changed

### Bug fixes 🐛

* fix(action): handle 422 already_exists race condition by @stephenway in https://github.com/softprops/action-gh-release/pull/665

### Other Changes 🔄

- dependency updates

## 2.3.3

## What's Changed

### Exciting New Features 🎉

* feat: add input option `overwrite_files` by @asfernandes in https://github.com/softprops/action-gh-release/pull/343

### Other Changes 🔄

- dependency updates

## 2.3.2

* fix: revert fs `readableWebStream` change

## 2.3.1

### Bug fixes 🐛

* fix: fix file closing issue by @WailGree in https://github.com/softprops/action-gh-release/pull/629

## 2.3.0

* Migrate from jest to vitest
* Replace `mime` with `mime-types`
* Bump to use node 24
* Dependency updates

## 2.2.2

## What's Changed

### Bug fixes 🐛

* fix: updating release draft status from true to false by @galargh in https://github.com/softprops/action-gh-release/pull/316

### Other Changes 🔄

* chore: simplify ref_type test by @steinybot in https://github.com/softprops/action-gh-release/pull/598
* fix(docs): clarify the default for tag_name by @muzimuzhi in https://github.com/softprops/action-gh-release/pull/599
* test(release): add unit tests when searching for a release by @rwaskiewicz in https://github.com/softprops/action-gh-release/pull/603
* dependency updates

## 2.2.1

## What's Changed

### Bug fixes 🐛

* fix: big file uploads by @xen0n in https://github.com/softprops/action-gh-release/pull/562

### Other Changes 🔄
* chore(deps): bump @types/node from 22.10.1 to 22.10.2 by @dependabot in https://github.com/softprops/action-gh-release/pull/559
* chore(deps): bump @types/node from 22.10.2 to 22.10.5 by @dependabot in https://github.com/softprops/action-gh-release/pull/569
* chore: update error and warning messages for not matching files in files field by @ytimocin in https://github.com/softprops/action-gh-release/pull/568

## 2.2.0

## What's Changed

### Exciting New Features 🎉

* feat: read the release assets asynchronously by @xen0n in https://github.com/softprops/action-gh-release/pull/552

### Bug fixes 🐛

* fix(docs): clarify the default for tag_name by @alexeagle in https://github.com/softprops/action-gh-release/pull/544

### Other Changes 🔄

* chore(deps): bump typescript from 5.6.3 to 5.7.2 by @dependabot in https://github.com/softprops/action-gh-release/pull/548
* chore(deps): bump @types/node from 22.9.0 to 22.9.4 by @dependabot in https://github.com/softprops/action-gh-release/pull/547
* chore(deps): bump cross-spawn from 7.0.3 to 7.0.6 by @dependabot in https://github.com/softprops/action-gh-release/pull/545
* chore(deps): bump @vercel/ncc from 0.38.2 to 0.38.3 by @dependabot in https://github.com/softprops/action-gh-release/pull/543
* chore(deps): bump prettier from 3.3.3 to 3.4.1 by @dependabot in https://github.com/softprops/action-gh-release/pull/550
* chore(deps): bump @types/node from 22.9.4 to 22.10.1 by @dependabot in https://github.com/softprops/action-gh-release/pull/551
* chore(deps): bump prettier from 3.4.1 to 3.4.2 by @dependabot in https://github.com/softprops/action-gh-release/pull/554

## 2.1.0

## What's Changed

### Exciting New Features 🎉
* feat: add support for release assets with multiple spaces within the name by @dukhine in https://github.com/softprops/action-gh-release/pull/518
* feat: preserve upload order by @richarddd in https://github.com/softprops/action-gh-release/pull/500

### Other Changes 🔄
* chore(deps): bump @types/node from 22.8.2 to 22.8.7 by @dependabot in https://github.com/softprops/action-gh-release/pull/539

## 2.0.9

- maintenance release with updated dependencies

## 2.0.8

### Other Changes 🔄
* chore(deps): bump prettier from 2.8.0 to 3.3.3 by @dependabot in https://github.com/softprops/action-gh-release/pull/480
* chore(deps): bump @types/node from 20.14.9 to 20.14.11 by @dependabot in https://github.com/softprops/action-gh-release/pull/483
* chore(deps): bump @octokit/plugin-throttling from 9.3.0 to 9.3.1 by @dependabot in https://github.com/softprops/action-gh-release/pull/484
* chore(deps): bump glob from 10.4.2 to 11.0.0 by @dependabot in https://github.com/softprops/action-gh-release/pull/477
* refactor: write jest config in ts by @chenrui333 in https://github.com/softprops/action-gh-release/pull/485
* chore(deps): bump @actions/github from 5.1.1 to 6.0.0 by @dependabot in https://github.com/softprops/action-gh-release/pull/470

## 2.0.7

### Bug fixes 🐛

* Fix missing update release body by @FirelightFlagboy in https://github.com/softprops/action-gh-release/pull/365

### Other Changes 🔄

* Bump @octokit/plugin-retry from 4.0.3 to 7.1.1 by @dependabot in https://github.com/softprops/action-gh-release/pull/443
* Bump typescript from 4.9.5 to 5.5.2 by @dependabot in https://github.com/softprops/action-gh-release/pull/467
* Bump @types/node from 20.14.6 to 20.14.8 by @dependabot in https://github.com/softprops/action-gh-release/pull/469
* Bump @types/node from 20.14.8 to 20.14.9 by @dependabot in https://github.com/softprops/action-gh-release/pull/473
* Bump typescript from 5.5.2 to 5.5.3 by @dependabot in https://github.com/softprops/action-gh-release/pull/472
* Bump ts-jest from 29.1.5 to 29.2.2 by @dependabot in https://github.com/softprops/action-gh-release/pull/479
* docs: document that existing releases are updated by @jvanbruegge in https://github.com/softprops/action-gh-release/pull/474

## 2.0.6

- maintenance release with updated dependencies

## 2.0.5

- Factor in file names with spaces when upserting files [#446](https://github.com/softprops/action-gh-release/pull/446) via [@MystiPanda](https://github.com/MystiPanda)
- Improvements to error handling [#449](https://github.com/softprops/action-gh-release/pull/449) via [@till](https://github.com/till)

## 2.0.4

- Minor follow up to [#417](https://github.com/softprops/action-gh-release/pull/417). [#425](https://github.com/softprops/action-gh-release/pull/425)

## 2.0.3

- Declare `make_latest` as an input field in `action.yml` [#419](https://github.com/softprops/action-gh-release/pull/419)

## 2.0.2

- Revisit approach to [#384](https://github.com/softprops/action-gh-release/pull/384) making unresolved pattern failures opt-in [#417](https://github.com/softprops/action-gh-release/pull/417)

## 2.0.1

- Add support for make_latest property [#304](https://github.com/softprops/action-gh-release/pull/304) via [@samueljseay](https://github.com/samueljseay)
- Fail run if files setting contains invalid patterns [#384](https://github.com/softprops/action-gh-release/pull/384) via [@rpdelaney](https://github.com/rpdelaney)
- Add support for proxy env variables (don't use node-fetch) [#386](https://github.com/softprops/action-gh-release/pull/386/) via [@timor-raiman](https://github.com/timor-raiman)
- Suppress confusing warning when input_files is empty [#389](https://github.com/softprops/action-gh-release/pull/389) via [@Drowze](https://github.com/Drowze)

## 2.0.0

- `2.0.0`!? this release corrects a disjunction between git tag versions used in the marketplace and the versions listed in this file. Previous versions should have really been 1.\*. Going forward this should be better aligned.
- Upgrade action.yml declaration to node20 to address deprecations

## 0.1.15

- Upgrade to action.yml declaration to node16 to address deprecations
- Upgrade dependencies
- Add `asset` output as a JSON array containing information about the uploaded assets

## 0.1.14

- provides a new workflow input option `generate_release_notes` which when set to true will automatically generate release notes for you based on GitHub activity [#179](https://github.com/softprops/action-gh-release/pull/179). Please see the [GitHub docs for this feature](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes) for more information

## 0.1.13

- fix issue with multiple runs concatenating release bodies [#145](https://github.com/softprops/action-gh-release/pull/145)

## 0.1.12

- fix bug leading to empty strings substituted for inputs users don't provide breaking api calls [#144](https://github.com/softprops/action-gh-release/pull/144)

## 0.1.11

- better error message on release create failed [#143](https://github.com/softprops/action-gh-release/pull/143)

## 0.1.10

- fixed error message formatting for file uploads

## 0.1.9

- add support for linking release to GitHub discussion [#136](https://github.com/softprops/action-gh-release/pull/136)

## 0.1.8

- address recent warnings in assert upload api as well as introduce asset upload overrides, allowing for multiple runs for the same release with the same named asserts [#134](https://github.com/softprops/action-gh-release/pull/134)
- fix backwards compatibility with `GITHUB_TOKEN` resolution. `GITHUB_TOKEN` is now resolved first from an env variable and then from an input [#133](https://github.com/softprops/action-gh-release/pull/133)
- trim white space in provided `tag_name` [#130](https://github.com/softprops/action-gh-release/pull/130)

## 0.1.7

- allow creating draft releases without a tag [#95](https://github.com/softprops/action-gh-release/pull/95)
- Set default token for simpler setup [#83](https://github.com/softprops/action-gh-release/pull/83)
- fix regression with action yml [#126](https://github.com/softprops/action-gh-release/pull/126)

## 0.1.6

This is a release catch up have a hiatus. Future releases will happen more frequently

- Add 'fail_on_unmatched_files' input, useful for catching cases where your `files` input does not actually match what you expect [#55](https://github.com/softprops/action-gh-release/pull/55)
- Add `repository` input, useful for creating a release in an external repository [#61](https://github.com/softprops/action-gh-release/pull/61)
- Add release `id` to outputs, useful for referring to release in workflow steps following the step that uses this action [#60](https://github.com/softprops/action-gh-release/pull/60)
- Add `upload_url` as action output, useful for managing uploads separately [#75](https://github.com/softprops/action-gh-release/pull/75)
- Support custom `target_commitish` value, useful to customize the default [#76](https://github.com/softprops/action-gh-release/pull/76)
- fix `body_path` input first then fall back on `body` input. This was the originally documented precedence but was implemented in the opposite order! [#85](https://github.com/softprops/action-gh-release/pull/85)
- Retain original release info if the keys are not set, useful for filling in blanks for a release you've already started separately [#109](https://github.com/softprops/action-gh-release/pull/109)
- Limit number of times github api request to create a release is retried, useful for avoiding eating up your rate limit and action minutes due to either an invalid token or other circumstance causing the api call to fail [#111](https://github.com/softprops/action-gh-release/pull/111)

## 0.1.5

- Added support for specifying tag name [#39](https://github.com/softprops/action-gh-release/pull/39)

## 0.1.4

- Added support for updating releases body [#36](https://github.com/softprops/action-gh-release/pull/36)
- Steps can now access the url of releases with the `url` output of this Action [#28](https://github.com/softprops/action-gh-release/pull/28)
- Added basic GitHub API retry support to manage API turbulence [#26](https://github.com/softprops/action-gh-release/pull/26)

## 0.1.3

- Fixed where `with: body_path` was not being used in generated GitHub releases

## 0.1.2

- Add support for merging draft releases [#16](https://github.com/softprops/action-gh-release/pull/16)

GitHub's api doesn't explicitly have a way of fetching a draft release by tag name which caused draft releases to appear as separate releases when used in a build matrix.
This is now fixed.

- Add support for newline-delimited asset list [#18](https://github.com/softprops/action-gh-release/pull/18)

GitHub actions inputs don't inherently support lists of things and one might like to append a list of files to include in a release. Previously this was possible using a comma-delimited list of asset path patterns to upload. You can now provide these as a newline delimited list for better readability

```yaml
- name: Release
  uses: softprops/action-gh-release@v1
  if: startsWith(github.ref, 'refs/tags/')
  with:
    files: |
      filea.txt
      fileb.txt
      filec.txt
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

- Add support for prerelease annotated GitHub releases with the new input field `with.prerelease: true` [#19](https://github.com/softprops/action-gh-release/pull/19)

---

## 0.1.1

- Add support for publishing releases on all supported virtual hosts

You'll need to remove `docker://` prefix and use the `@v1` action tag

---

## 0.1.0

- Initial release
