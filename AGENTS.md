# action-gh-release

This repository is maintained as a small, user-facing GitHub Action with a relatively wide compatibility surface.
Optimize for stability, reproducibility, and clear user value over broad rewrites.

## Core Rules

- Prefer narrow behavior fixes over structural churn.
- Reproduce current behavior on `master` before changing code.
- Treat GitHub platform behavior as distinct from action behavior.
  If GitHub controls the outcome, prefer docs or clearer errors over brittle workarounds.
- Do not revive stale PRs mechanically.
  Reuse the idea if it still has value, but reimplement on top of current `master`.
- Avoid standalone refactors with no clear user-facing benefit.

## Current Architecture

- `src/main.ts` is the action bootstrap; `src/run.ts` orchestrates config parsing, validation, release creation/update, asset uploads, finalization, and outputs.
- `src/github.ts` owns release discovery, lifecycle and API adaptation. `src/metadata.ts` plans changes without filesystem or network access.
- `src/assets.ts` reconciles assets and final output IDs. `src/upload-queue.ts` budgets requests, handles and small snapshots. `src/upload-transport.ts` owns streamed handles.
- Plan one original ID per replacement. Labels and 422 responses never expand that authority. Stop DELETE admission at terminal headers, drain started work and reconcile IDs and digests before publishing.
- Limit unresolved replacements to eight per invocation. Track missing names and uncertain writes separately. Neither worker count nor a successful rerun bounds cumulative loss or restores old IDs.
- Benchmark creation and overwrite separately. A rename is visible, not an atomic swap. Never infer ownership from a temporary filename or assume an old public URL follows the current ID.
- `src/api-errors.ts` inspects provider errors; `src/retry.ts` bounds retry decisions. `src/util.ts` parses inputs and normalizes paths.
- Keep metadata preparation failures distinct from mutation failures. Reconcile ambiguous writes before considering a replay; never retry a consumed upload stream.
- Validate local replacement readiness and the remote asset ID before deleting. Replacement is not atomic; preserve the single-publisher contract.
- Only an upload receipt establishes asset identity. A name, label or equal digest does not. Never discard a confirmed digest mismatch on a later refresh.

## Bug-Fix Workflow

- Reproduce the issue against current `master` first.
- When available, use the companion consumer harness repo `action-gh-release-test`.
- Capture exact workflow run URLs and release URLs before claiming a fix.
- If the issue is really a docs/usage or platform-limit case, document it and close it as such instead of forcing a code change.
- If a historical issue no longer reproduces on current `master`, prefer a short closeout note that asks the reporter to open a fresh issue if they still see it.

## Feature Triage

- Ship features only when there is clear user value or repeated demand.
- Small convenience features are fine, but they should stay small.
- Weak-demand features should not expand parsing complexity, cross-platform ambiguity, or maintenance surface.
- For old feature PRs:
  - check whether current `master` already covers the behavior
  - prefer a tiny docs clarification if the behavior exists but is poorly explained
  - close stale feature PRs when the idea is obsolete, low-value, or badly shaped for the current codebase

## Contract Sync

When behavior changes, keep the external contract in sync:

- update `README.md`
- update `action.yml`
- update tests under `__tests__/`
- regenerate `dist/index.js` with `npm run build`

Docs-only changes do not need `dist/index.js` regeneration.

## Verification

For code changes, run:

- `npm run fmtcheck`
- `npm run typecheck`
- `npm run build`
- `npm test`

Every PR runs the testbed's local contract drivers. For each hazard a change prevents, also test the ordinary workflow, including a second run. For runtime changes, test the committed bundle against the previous behavior and exact candidate SHA in [the consumer testbed](https://github.com/ruitest2/action-gh-release-test). Follow [RELEASE.md](RELEASE.md) for the full qualification gate. Keep run links and historical findings in the testbed's version journal, not here.

Test actual HTTP requests and resulting state, not just callback configuration. Use the reviewed candidate gate on immutable upstream heads and requalify when head or base changes. Never run untrusted code with write credentials. Clean up only fixtures owned by the current run and verify their absence.

## Release and Triage Conventions

- Keep PR labels accurate. Release notes depend on them.
  - bug fixes: `bug`
  - docs-only changes: `documentation`
  - additive features: `feature` or `enhancement`
  - dependency updates: `dependencies`
- Follow [RELEASE.md](RELEASE.md) for version bumps, changelog updates, tagging, and release publication.
- Prefer manual issue/PR closeouts with a short rationale over implicit assumptions.
- Do not auto-close old PRs or issues through unrelated docs PRs.

## Implementation Preferences

- Preserve the current upload/finalize flow unless there is strong evidence it needs to change.
- Prefer upload-time semantics over filesystem mutation.
- Be careful with parsing changes around `files`, path handling, and Windows compatibility.
- For upload races, test the API error and the final downloaded bytes, not just job status. Compare exact refs in the consumer harness; do not add delete-and-retry loops to coordinate independent publishers.
- Do not assume a refactor is safe just because tests are green. This action’s behavior is heavily shaped by GitHub API edge cases.
