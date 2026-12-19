# Releasing `@oma3/mpas`

**Preparing a release?** Change the version on the release branch, commit it,
then merge the reviewed PR into `oma3dao/mpas` main. Publish only after CI
passes on the merged commit.

**Version already merged and CI green?** Start at
[step 4](#4-build-and-test-the-merged-version). Skip the version bump.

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

## 1. Set the alpha version on the release branch

Start Bash at the repository root on your release branch. Use the same
session for steps 1 and 2. Check which versions are already published.

```sh
npm view @oma3/mpas versions --json
```

Replace `N` with the next unused alpha number. Run this block once.
It updates the SDK manifest and both lockfiles without committing or tagging.

```sh
version=0.1.0-alpha.N
(
  set -euo pipefail
  [[ "$version" =~ ^0\.1\.0-alpha\.[0-9]+$ ]] || { echo "Replace N with the alpha number"; exit 1; }
  (cd sdk/protocol && npm version "$version" --no-git-tag-version)
  (cd bridge-generator && npm install --package-lock-only --ignore-scripts)
)
```

## 2. Review and commit the version change

Stay at the repository root. Check that the SDK manifest and lockfile
show the intended version and that only the local SDK entry changed in
the generator lockfile. Leave the CLI and generated bridges pinned to
published dependencies until the new SDK is available on npm.

```sh
git diff HEAD -- sdk/protocol/package.json sdk/protocol/package-lock.json bridge-generator/package-lock.json
```

Once the diff is correct, commit just these three files. Git includes
the working copies of these tracked files even if they are unstaged.

```sh
git commit -m "chore(sdk): prepare @oma3/mpas $version" -- \
  sdk/protocol/package.json sdk/protocol/package-lock.json bridge-generator/package-lock.json
```

## 3. Merge the release PR and wait for CI

Push your release branch to your fork or writable remote. Open or update
the PR against **oma3dao/mpas main** and confirm the version commit is included.
After review, merge the PR. Wait for CI to pass on the resulting **main**
commit and record its SHA. A squash merge gives the release a new SHA.

## 4. Build and test the merged version

Start a fresh Bash session. Replace `N` below with the alpha number already
merged into main. Setting `version` here only selects the version to verify.
Run the remaining blocks in order in that session. Stop on any error or
unexpected output. Publish from the fresh clone of the official repository.
Never publish from the PR checkout or bump the version during publication.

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

Save the printed release directory, tag, commit SHA and SHA-512 integrity
value until the Git tag is verified. They let you resume if Bash exits.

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

## 5. Publish with your security key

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

## 6. Verify and tag

**Do not publish again if npm returns a 404 after publication.** The exact
version and the `alpha` dist-tag can appear at different times. Check
`alpha` for this release. The optional `latest` tag may still point to an
older version. If your shell exited, [restore the release session](#restore-the-release-session)
before running this block.

The block checks npm up to 30 times, waiting 10 seconds between attempts.
It creates the annotated Git tag only after the published SHA-512 matches
the tested archive and `alpha` points to the intended version. A mismatched
digest stops verification immediately. If the checks time out, keep the
release directory, check any npm errors, and repeat this step only.

```sh
wait_for_sdk_release() {
  local channel=$1 attempt published current
  local -a opts=(--prefer-online --fetch-retries=0 --fetch-timeout=10000)
  for ((attempt=1; attempt<=30; attempt++)); do
    if published=$(npm view "@oma3/mpas@$version" dist.integrity "${opts[@]}") && [[ -n "$published" ]]; then
      if [[ "$published" != "$integrity" ]]; then
        echo "STOP: published integrity differs from the tested archive. Investigate before tagging." >&2
        return 1
      fi
      if current=$(npm view "@oma3/mpas@$channel" version "${opts[@]}") && [[ "$current" == "$version" ]]; then
        echo "Verified @oma3/mpas@$version and the $channel dist-tag."
        return 0
      fi
    fi
    if ((attempt < 30)); then
      echo "Waiting for @oma3/mpas@$version and $channel ($attempt/30). Checking again in 10 seconds."
      sleep 10
    fi
  done
  echo "npm verification timed out. Check the registry and retry verification only." >&2
  return 1
}

if wait_for_sdk_release alpha; then
  git tag -a "$tag" "$sha" -m "@oma3/mpas@$version $integrity"
  git push origin "refs/tags/$tag"
  test "$(git ls-remote origin "refs/tags/$tag^{}" | cut -f1)" = "$sha"
  npm dist-tag ls @oma3/mpas
fi
```

To trace a release later, fetch the tags from the official repository and
run `git show sdk-v0.1.0-alpha.N`. Compare the tag's digest with npm's
`dist.integrity` for that exact version.

If the Git push failed after local tag creation, verify the local tag with
`git show "$tag"` and compare its commit and integrity with step 4. Retry
only the missing push and remote check. Never move an existing release tag.

After publication, update consumers in a separate PR. When changing
`BRIDGE_SDK_VERSION`, run `npm run test:generated` from a built
`bridge-generator/` without a tarball to exercise the published dependency.

### Restore the release session

Only use this if the original shell exited. Start Bash, substitute the
release directory printed in step 4, and use the original clone and archive.

```sh
set -euo pipefail
release="/path/from/step-4"
cd "$release/mpas/sdk/protocol"
version=$(node -p 'require("./package.json").version')
tag=sdk-v$version
sha=$(git rev-parse HEAD)
tarball="$release/oma3-mpas-$version.tgz"
integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
printf '%s  %s\n%s\n' "$tag" "$sha" "$integrity"
git tag --list "$tag"
git ls-remote --refs origin "refs/tags/$tag"
```

Compare the printed tag name, commit and integrity with the values from
step 4. Stop on any mismatch. If neither Git tag lookup returns a tag,
resume at [step 6](#6-verify-and-tag). If a tag exists, verify it before
continuing. Do not rebuild or republish the archive.

## Choose the default version

`alpha` tracks prereleases. **Optional** — run the next block only if
this verified version should also be the default for unqualified installs.

```sh
npm dist-tag add "@oma3/mpas@$version" latest
if wait_for_sdk_release latest; then
  npm dist-tag ls @oma3/mpas
fi
```

For stable releases, use a stable version and the same tag prefix. Adjust
the version check, publish to `latest` and verify `latest` throughout.
Leave `alpha` unchanged.

Record the version, commit, tag, integrity and final dist-tags in the release
notes. Remove the temporary release directory after verification.
