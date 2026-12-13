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

Include the rebuilt bundle in runtime PRs. From a clean commit, rebuild and run `git diff --exit-code HEAD -- dist/index.js` to reproduce CI's freshness check.

For release lifecycle, glob or API changes, compare the previous version and exact candidate in the [consumer testbed](https://github.com/ruitest2/action-gh-release-test/blob/main/TESTS.md). Use the local loopback lanes for transport errors and upload load. Hosted candidate testing requires independent review of an upstream head on current master; never give a fork write credentials. Report both SHAs, workflow links, observed release state, asset IDs, downloaded bytes and cleanup. After merge, qualify the exact merged revision as described in [RELEASE.md](RELEASE.md).

## source code

- `src/main.ts` starts the action. `src/run.ts` validates inputs, orders release operations and emits outputs after finalization.
- `src/util.ts` handles config, release text and file patterns. Exercise Windows separators, home expansion and overlapping matches when changing resolution.
- `src/github.ts` handles release selection, metadata, uploads and finalization. Keep direct tag lookup and bounded draft discovery separate from asset pagination. Test the REST fallback and release-scoped asset deletion on Gitea as well as GitHub.
- Keep one publisher per release. Failed replacements can leave an asset absent; test final bytes and rerun behavior rather than relying on a successful request alone.

## formatting

Run `npm run fmt` to format source and tests, or `npm run fmtcheck` to check them without editing.
