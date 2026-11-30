## bootstrapping

This a [JavaScript](https://help.github.com/en/articles/about-actions#types-of-actions) action but uses [TypeScript](https://www.typescriptlang.org/docs/home.html) to generate that JavaScript.

Use the Node version in `.tool-versions` and install the locked dependencies with `npm ci`.

## testing

Run `npm test` for the tests under `__tests__/`. For release lifecycle, glob, or API changes, also test the committed action bundle in the [consumer testbed](https://github.com/ruitest2/action-gh-release-test/blob/main/TESTS.md). Include the baseline and candidate SHAs, workflow links, observed release/asset behavior, and cleanup result in your PR.

## source code

Source code can be found under the `src` directory. Running `npm run build` will generate the JavaScript that will run within GitHub workflows.

## formatting

Run `npm run fmt` to format source and tests, or `npm run fmtcheck` to check them without editing.
