# Release Workflow

Use this checklist when cutting a new `action-gh-release` release.

## Inputs

- Decide the semantic version bump first: `major`, `minor`, or `patch`.
- Review recent merged PRs and labels before drafting the changelog entry.
- Make sure `master` is current and the worktree is clean before starting.

## Checklist

1. Update [package.json](package.json) to the new version.
2. Add the new entry at the top of [CHANGELOG.md](CHANGELOG.md).
   - Summarize the release in 1 short paragraph.
   - If the summary mentions issues, use plain `#123` references or full issue links; do not wrap issue numbers like `#123` in backticks.
   - Prefer user-facing fixes and features over internal churn.
   - Keep the merged PR list aligned with `.github/release.yml` categories.
3. Run `npm i` to refresh [package-lock.json](package-lock.json).
4. Run the full local verification set:
   - `npm run fmtcheck`
   - `npm run typecheck`
   - `npm run build`
   - `npm test`
5. Commit the release prep.
   - Use `git commit -s` so the release commit carries a DCO sign-off.
   - Use a plain release commit message like `release X.Y.Z`.
6. Push a release branch and open a pull request against `master`.
   - Wait for required checks and reviews.
   - Do not bypass branch protection or tag an unmerged release branch.
7. After merge, fetch `origin/master` and resolve the exact merged release commit.
   - Confirm that commit contains the expected package version and top changelog entry, and that its CI and contract checks passed. A green PR build does not certify a different merge SHA.
   - Qualify that commit as described in the testbed's [release levels](https://github.com/ruitest2/action-gh-release-test/blob/main/TESTS.md#qualifying-a-release). Use the committed `dist/index.js` **without** rebuilding it in the harness.
   - Evidence belongs to the digests of `dist/index.js` and `action.yml`. Results for the same digests, inputs and harness files are reused; the driver decides this, not the maintainer. The smoke test always runs on the final commit:
     1. `python3 scripts/qualify.py "$SHA" --plan`, then the same command without `--plan`, for the full consumer matrix. Add `--suite policy` if tag, publication or permission handling changed. It needs explicit permission to create temporary, run-scoped rulesets.
     2. `gh workflow run consumer.yml -R ruitest2/action-gh-release-test --ref main -f action_ref="$SHA"` for renamed assets, file patterns and publication on Linux, Windows and macOS.
     3. `scripts/contracts.sh "$CHECKOUT" "$SHA"` on a clean checkout.
   - Show that every fix in the release fails on the previous version and passes on the candidate.
   - Compare performance only if transfer, scheduling or resource code changed, in one job against the released version. Write the limits and a stop rule before measuring. Report full, mixed and identical replacement separately. The v3.1.0 replacement cost, with at most eight unresolved replacements per invocation, is the accepted baseline. That limit is not a cumulative loss bound. Judge Gitea on its create and overwrite steps.
   - Record the SHA, digests, reused and new runs, known limits, skips with reasons, and fixture cleanup in a [version journal](https://github.com/ruitest2/action-gh-release-test/tree/main/docs). Hold the tag for any unexplained result, missing required case or leaked fixture.
   - Stop here until maintainers have accepted the qualification record and explicitly authorized publication and tag promotion. Recheck the exact SHA and remote tag objects at promotion time.
8. Create and push the full annotated version tag on the merged release commit.
   - Example: `git tag -a vX.Y.Z -m "vX.Y.Z" <release-commit>`
   - Push only the full version tag first, then wait for its tag-triggered CI to pass.
9. Move the floating major tag to the same merged release commit.
   - For the current major line, check that `origin` fetches from and pushes to the same upstream URL. Keep the annotated full version tag you pushed locally.
   - Inspect `git ls-remote --tags origin 'refs/tags/v3' 'refs/tags/v3^{}'`. Check the peeled `v3^{}` commit against the previous qualified release and record the **unpeeled `refs/tags/v3` object ID** as `EXPECTED_V3`. Do not use a commit SHA, local `v3`, or an automatically refreshed value as the lease. To load the previous annotation without moving local tags, run `git fetch --no-tags origin refs/tags/v3`.
   - Run `npm run updatetag -- v3.X.Y "$RELEASE_COMMIT" "$EXPECTED_V3"` with the exact version and full qualified merge SHA from steps 7–8. The helper checks the local and remote release annotation and target, creates an unsigned `v3` annotation, and updates only remote `v3` in one leased push. It does not move local tags or depend on `HEAD`.
   - Stop on any failure. Inspect both remote tags and their peeled commits before proceeding; never force, delete, or blindly retry. Only `v3` is leased: if the full version tag changes during the push, the post-push check can report failure **after** `v3` has moved.
   - Rollback requires separate approval. Keep the previous annotation object and its verified commit. Check that remote `v3` still has the exact object produced by this promotion, then restore the previous annotated object with a lease against that promotion object only. Stop on drift. Leave full version tags untouched, verify the peeled target, and repeat tag CI and the floating-tag smoke.
   - Do not move `v2`; it is frozen at the final, unsupported `v2.6.2` release.
   - Verify `v3` and the full version tag are annotated and peel to the same commit.
   - Verify `v2` did not move, then wait for the separate `v3` tag-triggered CI run to pass.
10. Create the GitHub release from the full version tag.
   - Prefer the release body from [CHANGELOG.md](CHANGELOG.md), then let GitHub append generated notes only if they add value.
   - Verify the release shows the expected tag, title, notes, draft/prerelease state, and attached artifacts.
11. Run post-release consumer verification in `ruitest2/action-gh-release-test`.
   - Update `scripts/released.json` and the known defects in the PR that records the release, so the default contract gate tests the new version.
   - Run the generic smoke against both the full version tag and `v3`.
   - Run regression workflows relevant to the fixes in the release.
   - Confirm that every disposable release, tag, discussion, container, volume, and temporary credential was cleaned up.

## Notes

- Behavior changes should already have matching updates in [README.md](README.md), [action.yml](action.yml), tests, and `dist/index.js` before release prep begins.
- Docs-only releases still need an intentional changelog entry and version bump decision.
- If a release is mainly bug fixes, keep the title and summary patch-oriented; do not bury the actual fixes under dependency noise.
- Do not move the floating major tag or publish the GitHub release until the full
  version tag's CI passes.
