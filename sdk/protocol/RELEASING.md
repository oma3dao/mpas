# Releasing `@oma3/mpas`

## Ownership and access

- npm organization/scope: `oma3` / `@oma3`
- Package: `@oma3/mpas`
- Current publisher: Alfred Tom (`oma3-ops`)

The `oma3` organization owns the package namespace. Each publisher uses an
individually controlled npm account added to the organization. Accounts and
credentials must not be shared.

Every publisher must enable npm 2FA for authorization and writes. Passkeys are
preferred. Never commit npm tokens or `.npmrc` authentication values, and keep
account recovery credentials secure.

Access requests should include the npm username, OMA3 email, required role,
and reason for access. Publishers normally need Member access plus package or
team write access. Admin and Owner access should be limited to people who
manage access, organization settings, or billing.

## Prepare the release PR

Choose an unused version with `npm view @oma3/mpas versions --json`.
Replace `N` with the next alpha number. Prepare the version change on
the release branch, starting at the repository root.

```sh
cd sdk/protocol
npm version 0.1.0-alpha.N --no-git-tag-version
(cd ../../bridge-generator && npm install --package-lock-only --ignore-scripts)
```

Commit the SDK manifest and lockfile, and the generator lockfile's local
SDK entry. Leave the CLI and generated bridges on published dependencies
until the new SDK is available on npm.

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
tag=sdk-v$version
release=$(mktemp -d)
echo "Release directory $release"
git clone --single-branch --branch main https://github.com/oma3dao/mpas.git "$release/mpas"
cd "$release/mpas/sdk/protocol"
sha=$(git rev-parse HEAD)
test -z "$(git status --porcelain)"
test "$(node -p 'require("./package.json").name')" = "@oma3/mpas"
test "$(node -p 'require("./package.json").version')" = "$version"
test "$(node -p 'require("./package-lock.json").version')" = "$version"
printf '%s  %s\n' "$tag" "$sha"
npm ci
npm run typecheck
npm test
npm run build
npm pack --dry-run --ignore-scripts
npm pack --ignore-scripts --pack-destination "$release"
tarball="$release/oma3-mpas-$version.tgz"
integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
printf '%s\n' "$integrity"
```

Inspect the file list. Expect only `dist/`, `package.json`, `README.md`
and `LICENSE`. Test the actual tarball in a fresh generated bridge. The
check verifies the installed SDK's integrity against the archive, loads the
generated plugin, starts the bridge and checks MCP tool discovery.

```sh
(
  cd ../../bridge-generator
  npm ci
  npm run build
  npm test
  npm run test:generated -- "$tarball"
)
```

## Publish with your security key

Sign in with your own npm account. Confirm the identity and match the printed
commit to the green CI run on main. Check that the version and tag are unused.
Keep the release directory until all checks and the tag push succeed.

```sh
npm login --auth-type=web
npm whoami
npm view @oma3/mpas versions --json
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
test "$(npm view "@oma3/mpas@$version" dist.integrity)" = "$integrity"
test "$(npm view @oma3/mpas@alpha version)" = "$version"
git tag -a "$tag" "$sha" -m "@oma3/mpas@$version $integrity"
git push origin "refs/tags/$tag"
test "$(git ls-remote origin "refs/tags/$tag^{}" | cut -f1)" = "$sha"
npm dist-tag ls @oma3/mpas
```

To trace a release later, fetch the tags from the official repository and
run `git show sdk-v0.1.0-alpha.N`. Compare the tag's digest with npm's
`dist.integrity` for that exact version.

If publication times out, query the exact version and integrity before
retrying. If the bytes match, finish any missing checks or tag push.
Never move an existing release tag. Stop and investigate any mismatch.

After publication, update consumers in a separate PR. When changing
`BRIDGE_SDK_VERSION`, run `npm run test:generated` from a built
`bridge-generator/` without a tarball to exercise the published dependency.

## Choose the default version

`alpha` tracks prereleases. **Optional** — run the next block only if
this verified version should also be the default for unqualified installs.

```sh
npm dist-tag add "@oma3/mpas@$version" latest
test "$(npm view @oma3/mpas@latest version)" = "$version"
npm dist-tag ls @oma3/mpas
```

For stable releases, use a stable version and the same tag prefix. Adjust
the version check, publish to `latest` and verify `latest` throughout.
Leave `alpha` unchanged.

Record the version, commit, tag, integrity and final dist-tags in the release
notes. Remove the temporary release directory after verification.
