## bootstrapping

This JavaScript action is written in TypeScript. Runners execute the committed `dist/index.js`, not the TypeScript sources.

Use the Node version in `.tool-versions` and install the locked dependencies with `npm ci`.

## testing

Use `npx vitest run __tests__/upload-stream.test.ts` for a focused transport check, substituting the affected test file. Before submitting, run:

```sh
npm run typecheck
npm run build
CI=true npm test
npm run fmtcheck
```

`npm run typecheck` checks the production code with NodeNext resolution and the Vitest fixtures with bundler resolution. Include the rebuilt bundle in runtime PRs. From a clean commit, rebuild and run `git diff --exit-code HEAD -- dist/index.js` to reproduce CI's freshness check.

Every PR also runs the consumer testbed's local contract drivers on the committed bundle: transport faults, asset identity, integrity, publication, replacement limits, resources and regressions. They need no credentials. To run them yourself, commit the rebuilt bundle and use a clone of the testbed at the revision pinned in [contracts.yml](.github/workflows/contracts.yml):

```sh
../action-gh-release-test/scripts/contracts.sh "$PWD" "$(git rev-parse HEAD)"
```

A PR that changes behavior on purpose needs its new expectation in the testbed first, then an updated pin here. For each hazard a change prevents, also test the ordinary workflow, including a second run.

For release lifecycle, glob or API changes, compare the previous version and exact candidate in the [consumer testbed](https://github.com/ruitest2/action-gh-release-test/blob/main/TESTS.md). Use the local loopback lanes for transport errors and upload load. A maintainer must review the exact upstream head on current master and supply the SHA-256 of the independently rebuilt bundle. Never give a fork write credentials. Report both SHAs, workflow links, observed release state, asset IDs, downloaded bytes and cleanup. After merge, qualify the exact merged revision as described in [RELEASE.md](RELEASE.md).

## source code

- `src/main.ts` starts the action. `src/run.ts` validates inputs, orders release operations and emits outputs after finalization.
- `src/util.ts` handles config, release text and file patterns. Exercise Windows separators, home expansion and overlapping matches when changing resolution.
- `src/github.ts` handles release selection, mutation and finalization. Keep direct tag lookup and bounded draft discovery separate from asset pagination. Test REST fallback on Gitea.
- `src/metadata.ts` plans create and update fields. Test omitted inputs separately from explicit changes; note generation must not duplicate an old block unless append is requested.
- `src/assets.ts` handles replacement and output reconciliation; `src/upload-transport.ts` manages files and streams. Exercise the release-scoped Gitea delete fallback as well as GitHub.
- `src/api-errors.ts` and `src/retry.ts` distinguish provider failures from retry decisions. Assert request counts, final state and payloads, including lost write responses.
- Keep one publisher per release. Failed replacements can leave an asset absent; test final bytes and rerun behavior rather than relying on a successful request alone.

## formatting

Run `npm run fmt` to format source and tests, or `npm run fmtcheck` to check them without editing.
