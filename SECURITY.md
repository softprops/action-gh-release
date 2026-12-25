# Security policy

## Supported versions

| Version             | Supported |
| ------------------- | --------- |
| Latest `v3` release | Yes       |
| `v2` and earlier    | No        |

`v2.6.2` is the final `v2` release and gets no more fixes. Upgrade to `v3`.

## Reporting a vulnerability

Do not put details of a vulnerability in a public issue or pull request.

1. Open the repository's [Security tab](https://github.com/softprops/action-gh-release/security).
   If it shows **Report a vulnerability**, use that button. Only the maintainers see the report.
2. If there is no such button, private reporting is not enabled.
   [Open an issue](https://github.com/softprops/action-gh-release/issues/new) that only asks for
   a private contact. Leave out the details until a maintainer gives you one.

Include the exact action version or commit SHA, the affected inputs, the steps to reproduce the
problem and its impact. Remove tokens and other secrets from logs and workflow files.

## Pinning the action

The `v3` tag moves with each release. To run code that cannot change, pin the action to a full
commit SHA. The code that runs is the committed `dist/index.js`, which CI rebuilds and compares.
