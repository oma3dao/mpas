# Releasing `@oma3/mpas-cli`

`@oma3/mpas-cli` is published from `cli`. A person publishes it,
because publishing needs an npm account with 2FA in the `oma3` organization.
This process follows [`sdk/protocol/RELEASING.md`](../sdk/protocol/RELEASING.md),
which also covers organization access and account rules.

## First release only

- Confirm that your npm account can create packages in the `@oma3` scope.
  Access requests go to the `oma3` organization's admins, as described in
  `sdk/protocol/RELEASING.md`.
- Confirm the name is unclaimed: `npm view @oma3/mpas-cli` returns 404.

## Prepare the release PR

Choose an unused version with `npm view @oma3/mpas-cli versions --json`.
Replace `N` with the next alpha number. Prepare the version change on
the release branch, starting at the repository root.

```sh
cd cli
npm version 0.1.0-alpha.N --no-git-tag-version
```

Commit `cli/package.json` and `cli/package-lock.json` with the release.
If the CLI needs a new SDK, publish that SDK first and pin the exact published
version in both files. Keep local SDK links out of the release.

Merge the reviewed PR into **oma3dao/mpas main** and wait for CI to pass.
Use the resulting main commit, especially after a squash merge. Never publish
from the PR checkout or bump the version during publication.

## Build and test the merged version

Start a fresh Bash session. Run these blocks in order in that session, replacing
`N` with the same number. Stop on any error or unexpected output. The fresh
clone makes `origin` the official repository even if you develop in a fork.

```sh
set -euo pipefail
version=0.1.0-alpha.N
[[ "$version" =~ ^0\.1\.0-alpha\.[0-9]+$ ]] || exit 1
tag=cli-v$version
release=$(mktemp -d)
echo "Release directory $release"
git clone --single-branch --branch main https://github.com/oma3dao/mpas.git "$release/mpas"
cd "$release/mpas/cli"
sha=$(git rev-parse HEAD)
test -z "$(git status --porcelain)"
test "$(node -p 'require("./package.json").name')" = "@oma3/mpas-cli"
test "$(node -p 'require("./package.json").version')" = "$version"
test "$(node -p 'require("./package-lock.json").version')" = "$version"
printf '%s  %s\n' "$tag" "$sha"
npm ci
npm run typecheck
npm test
npm run build
npm pack --dry-run --ignore-scripts
npm pack --ignore-scripts --pack-destination "$release"
tarball="$release/oma3-mpas-cli-$version.tgz"
integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
printf '%s\n' "$integrity"
```

Inspect the file list. Expect `dist/` (including `dist/bundled/skills/`),
`package.json`, `README.md`, `LICENSE` and `NOTICE`. Stop if you see tests,
keys or `dist/bundled/registry/`. The CLI bundles skills and downloads
application data separately.

Run both installation forms outside the checkout. The last command reads
the public Railway application from GitHub. Check the source URL and plugin
`artifactDid` before proceeding. It should save a Verifier configuration draft.

```sh
(
  cd "$release"
  export npm_config_cache="$release/cache"
  npm install -g --prefix "$release/installed" "$tarball"
  mpas="$release/installed/bin/mpas"
  "$mpas" --help
  npx -y "file:$tarball" --help
  "$mpas" init proposer --home "$release/proposer" --coordination local --action local
  "$mpas" init verifier --home "$release/verifier" --action local --mode direct
  "$mpas" mcp add --home "$release/verifier" https://github.com/oma3dao/mpas-applications/tree/main/applications/railway
)
```

## Publish with your security key

Sign in with your own npm account. Confirm the identity and match the printed
commit to the green CI run on main. Check that the version and tag are unused.
Keep the release directory until all checks and the tag push succeed.

```sh
npm login --auth-type=web
npm whoami
npm view @oma3/mpas-cli versions --json
git fetch origin main
git merge-base --is-ancestor "$sha" FETCH_HEAD
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
existing=$(git ls-remote --refs origin "refs/tags/$tag")
test -z "$existing"
test "$integrity" = "sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
```

Publish the exact tested archive and approve npm's prompt with your USB key.
Omitting the archive would run `prepack` again and rebuild the package.

```sh
npm publish --access public --tag alpha "$tarball"
```

## Verify and tag

Compare npm's SHA-512 integrity with the tested archive. Record it in an
annotated Git tag on the exact source commit. This gives each version a
lookup even when npm omits `gitHead` for a tarball upload.

```sh
test "$(npm view "@oma3/mpas-cli@$version" dist.integrity)" = "$integrity"
test "$(npm view @oma3/mpas-cli@alpha version)" = "$version"
git tag -a "$tag" "$sha" -m "@oma3/mpas-cli@$version $integrity"
git push origin "refs/tags/$tag"
test "$(git ls-remote origin "refs/tags/$tag^{}" | cut -f1)" = "$sha"
npm dist-tag ls @oma3/mpas-cli
(cd "$release" && npm_config_cache="$release/registry-cache" npx -y @oma3/mpas-cli@alpha --help)
```

To trace a release later, fetch the tags from the official repository and
run `git show cli-v0.1.0-alpha.N`. Compare the tag's digest with npm's
`dist.integrity` for that exact version.

If publication times out, query the exact version and integrity before
retrying. If the bytes match, finish any missing checks or tag push.
Never move an existing release tag. Stop and investigate any mismatch.

## Choose the default version

`alpha` tracks prereleases. **Optional** — run the next block only if
this verified version should also be the default for unqualified installs.

```sh
npm dist-tag add "@oma3/mpas-cli@$version" latest
test "$(npm view @oma3/mpas-cli@latest version)" = "$version"
npm dist-tag ls @oma3/mpas-cli
```

For stable releases, use a stable version and the same tag prefix. Adjust
the version check, publish to `latest` and verify `latest` throughout.
Leave `alpha` unchanged.

Record the version, commit, tag, integrity and final dist-tags in the release
notes. Remove the temporary release directory, including the disposable
account keys, after verification.
