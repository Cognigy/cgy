# Releasing cgy

Releases are automatic. Every push to `main` runs
`.github/workflows/release.yml`:

1. **verify** runs lint, type-check, the tests and the build.
2. **release** runs semantic-release. It reads the commits since the last
   release tag:
   - `feat` makes a minor version, and `fix`, `perf`, `refactor`, `docs` and
     `revert` make a patch.
   - `chore`, `test`, `ci` and `build` make no release.
   - While on 0.x, a breaking change (`feat!`, `BREAKING CHANGE:`) makes
     1.0.0. Discuss that before merging it.

When there is a release, semantic-release does these steps, in this order:

1. It writes the version into `package.json` and `package-lock.json`, and
   the notes into `CHANGELOG.md`.
2. It commits them to `main` as `chore(release): x.y.z [skip ci]`, pushing
   with the bypass GitHub App because `main` is protected.
3. It tags the commit `vx.y.z`.
4. It publishes to npm: `npm publish --provenance`. The build runs as
   `prepack`, and the tarball carries `npm-shrinkwrap.json`, a copy of the
   lockfile, so that a global install gets the tested dependency versions.
5. It creates a GitHub release with the notes. That release triggers
   `.github/workflows/image.yml`, which pushes the container image.

npm accepts the publish through trusted publishing (OIDC): there is no npm
token in the repository. Only the `release` job can mint the OIDC token
(`id-token: write`) and hold the app token. The tests and linters, with
their dependencies, run in `verify`.

Never bump `package.json#version` or edit `CHANGELOG.md` by hand.

## The first release: 0.1.0, by hand

There are two reasons the first release is manual:

- semantic-release starts at 1.0.0 in a repository without a release tag.
- npm configures trusted publishing per package, so the package has to
  exist first.

Until a `v*` tag exists, the release job only logs a notice and publishes
nothing.

Do these steps in this order.

1. **Publish 0.1.0.** This needs someone with publish rights in the
   `@cognigy` npm organisation (2FA). Run it on the `main` commit to release:

   ```bash
   git switch --detach <commit>
   npm ci --ignore-scripts
   npm version 0.1.0 --no-git-tag-version   # only in this checkout
   cp package-lock.json npm-shrinkwrap.json
   npm pack --dry-run   # dist/, package.json, README.md, LICENSE, npm-shrinkwrap.json; no source maps
   npm publish --access public              # builds (prepack); asks for the 2FA code
   git checkout -- package.json package-lock.json && rm npm-shrinkwrap.json
   ```

   This publish has no provenance: npm makes provenance only in CI. Every
   later release has it.

2. **Set up trusted publishing.** On npmjs.com, go to `@cognigy/cgy` →
   *Settings* → *Trusted publishing* → *GitHub Actions*, and enter:
   - organisation `Cognigy`
   - repository `cgy`
   - workflow `release.yml`
   - environment `npm`

   Then set *Publishing access* to "Require two-factor authentication and
   disallow tokens".

3. **Tag the release.** Tag the commit you published and create its GitHub
   release:

   ```bash
   git tag v0.1.0 <commit>
   git push origin v0.1.0
   gh release create v0.1.0 --title v0.1.0 --notes "First public release."
   ```

   The GitHub release builds and pushes the container image. Tag only after
   step 2: from now on, the next `feat` or `fix` on `main` is published by
   the workflow.

4. **Make the image public.** In the organisation's packages, set the
   visibility of `ghcr.io/cognigy/cgy` to *Public*.

## Repository settings

- **The `npm` environment.** GitHub creates it on the first run of the
  release job. Limit its *Deployment branches* to `main`.
- **The `main` ruleset.**
  - Require the status checks of `ci.yml` (both Node versions), so that a
    failing pull request cannot be merged.
  - Allow the bypass app (`BYPASS_BRANCH_PROTECTION_APP_ID`, an organisation
    secret) to bypass it, for the release commit.

## When a release fails halfway

- **The tag exists, but npm has no package.** The workflow didn't publish,
  and running it again does nothing, because the tag counts as released.
  Publish that version by hand from the tag, as in step 1 but with
  `npm version <x.y.z>`. Then create the GitHub release if it's missing.
- **Unpublishing.** A published version can be unpublished only within 72
  hours, and its number can never be used again. Prefer a fix release.
