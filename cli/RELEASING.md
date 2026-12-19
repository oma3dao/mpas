# Releasing `@oma3/mpas-cli`

**Preparing a release?** Set the version on the release branch, commit it,
merge the reviewed PR into `oma3dao/mpas` main and wait for CI.

**Version already merged and CI green?** Start at
[step 4](#4-build-and-test-the-merged-version). Skip the version bump.

**Already published or unsure whether npm accepted the upload?** Go to
[step 6](#6-verify-and-tag). If you opened a new shell, first
[restore the release session](#restore-the-release-session).

Use your own npm account with write access to `@oma3/mpas-cli` and 2FA
enabled for writes. See the [SDK release guide](../sdk/protocol/RELEASING.md#ownership-and-access)
for organization access and account recovery. Never commit tokens or
authentication settings.

## 1. Set the alpha version on the release branch

Start Bash at the repository root. Use the same session for steps 1 and 2.
If the CLI needs a new SDK, publish that SDK first. Pin its exact published
version in the CLI manifest and lockfile. Keep local SDK links out of releases.

```sh
npm view @oma3/mpas-cli versions --json
```

Replace `N` with the next unused alpha number. Run this block **once**.
It changes the two CLI package files without committing or tagging.

```sh
version=0.1.0-alpha.N
(
  set -euo pipefail
  [[ "$version" =~ ^0\.1\.0-alpha\.[0-9]+$ ]] || { echo "Replace N with the alpha number"; exit 1; }
  (cd cli && npm version "$version" --no-git-tag-version)
)
```

## 2. Review and commit the version change

Check the manifest and both version entries in the lockfile. Review any
dependency changes separately. A version-only bump changes three lines.

```sh
git diff HEAD -- cli/package.json cli/package-lock.json
git status --short
```

Include both files in the release PR. If the feature changes are already
committed, this command commits just the two tracked package files. Skip
it if you included the bump in the feature commit.

```sh
git commit -m "chore(cli): prepare @oma3/mpas-cli $version" -- cli/package.json cli/package-lock.json
```

## 3. Merge the release PR and wait for CI

Push the release branch to your fork or writable remote. Confirm the PR
against **oma3dao/mpas main** includes the version change. After review
and merge, wait for CI on the resulting main commit and record its SHA.
A squash merge gives the release a new SHA. Check the applicable
[Proposer qualification results](../docs/features/proposer-cli-mcp/plan.md#validation-record)
before publishing, including the agent exercise for the first Proposer release.

## 4. Build and test the merged version

Start a fresh **Bash** session. Replace `N` with the alpha number already
merged. This selects the expected version for verification. Run the remaining
blocks in order in this session. Stop on errors or unexpected output.
The fresh clone makes `origin` the official repository even if you work in
a fork. Never publish from the PR checkout or bump the version here.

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
test "$(node -p 'require("./package-lock.json").packages[""].version')" = "$version"
printf '%s  %s\n' "$tag" "$sha"
npm ci
npm run typecheck
npm test
npm run test:e2e:mcp-bridge
npm run build
npm pack --dry-run --ignore-scripts
npm pack --ignore-scripts --pack-destination "$release"
tarball="$release/oma3-mpas-cli-$version.tgz"
integrity="sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
printf '%s %s %s\n' "$version" "$sha" "$integrity" | tee "$release/cli-release.txt"
```

Save the printed directory, tag, commit SHA and SHA-512 integrity until
verification finishes. Inspect the file list. Expect only `dist/`,
`package.json`, `README.md`, `LICENSE` and `NOTICE`. Check for all three
skills under `dist/bundled/skills/`. Stop if you see tests, keys,
credentials or `dist/bundled/registry/`.

Try the exact archive through both a temporary global install and `npx`.
These commands read the public Railway application from GitHub and create
disposable accounts. Check the source and plugin artifact DID in both
reports. Expect one listed application and a Verifier configuration draft.
No upstream credentials or deployment are needed.

```sh
(
  cd "$release"
  export npm_config_cache="$release/install-cache"
  npm install -g --prefix "$release/installed" --ignore-scripts "$tarball"
  mpas="$release/installed/bin/mpas"
  "$mpas" --help
  npx --yes --ignore-scripts "file:$tarball" --help
  source_url=https://github.com/oma3dao/mpas-applications/tree/main/applications/railway
  "$mpas" init proposer --home "$release/proposer" --coordination local --action local --verifier-did did:web:verifier.example
  "$mpas" proposer add "$source_url" --skills-dir "$release/skills" --home "$release/proposer"
  "$mpas" proposer apps --home "$release/proposer"
  cmp "$release/skills/mpas-proposer-cli/SKILL.md" "$release/mpas/integrations/skills/mpas-proposer-cli/SKILL.md"
  "$mpas" init verifier --home "$release/verifier" --action local --mode direct
  "$mpas" mcp add --home "$release/verifier" "$source_url"
)
```

## 5. Publish with your security key

Confirm your npm identity and check that the version and Git tag are
unused. Match the printed SHA to the green CI run on official main. If
main advanced, verify the exact commit you are about to publish passed CI.

```sh
npm login --auth-type=web
npm whoami
npm view @oma3/mpas-cli versions --json --prefer-online
git fetch origin main
git merge-base --is-ancestor "$sha" FETCH_HEAD
test "$(git rev-parse HEAD)" = "$sha"
test -z "$(git status --porcelain)"
existing=$(git ls-remote --refs origin "refs/tags/$tag")
test -z "$existing"
test "$integrity" = "sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
```

Publish the exact tested archive and approve npm's prompt with your USB
key. Omitting the archive would run `prepack` again and rebuild the package.

```sh
npm publish --access public --tag alpha "$tarball"
```

## 6. Verify and tag

**Do not publish again after a timeout or a temporary 404.** npm can show
the exact version before it updates `alpha`. The optional `latest` tag
may still point to the previous release. In a new shell,
[restore the release session](#restore-the-release-session) first.

Run the entire block. It checks up to 30 times at 10-second intervals.
A digest mismatch stops verification immediately. If verification times
out, keep the directory, inspect the registry errors and repeat **only
step 6**. The Git push publishes just the annotated release tag on the
tested main commit. It lets anyone trace the npm archive back to source
even when a tarball upload omits `gitHead`.

```sh
wait_for_cli_release() {
  local channel=$1 attempt published current
  local -a opts=(--prefer-online --fetch-retries=0 --fetch-timeout=10000)
  if [[ -z "${release:-}" || -z "${version:-}" || -z "${sha:-}" || -z "${integrity:-}" || -z "${tag:-}" ]]; then
    echo "Missing release details. Restore the release session before verifying." >&2
    return 1
  fi
  for ((attempt=1; attempt<=30; attempt++)); do
    if published=$(npm view "@oma3/mpas-cli@$version" dist.integrity "${opts[@]}") && [[ -n "$published" ]]; then
      if [[ "$published" != "$integrity" ]]; then
        echo "STOP: npm integrity differs from the tested CLI archive. Investigate before tagging." >&2
        return 1
      fi
      if current=$(npm view "@oma3/mpas-cli@$channel" version "${opts[@]}") && [[ "$current" == "$version" ]]; then
        echo "Verified @oma3/mpas-cli@$version and the $channel dist-tag."
        return 0
      fi
    fi
    if ((attempt < 30)); then
      echo "Waiting for @oma3/mpas-cli@$version and $channel ($attempt/30). Checking again in 10 seconds."
      sleep 10
    fi
  done
  echo "npm verification timed out. Check the registry and retry verification only." >&2
  return 1
}

verified_cli_version=
if wait_for_cli_release alpha; then
  cd "$release/mpas/cli"
  test "$(git remote get-url origin)" = https://github.com/oma3dao/mpas.git
  test "$(git rev-parse HEAD)" = "$sha"
  test "$tag" = "cli-v$version"
  ref="refs/tags/$tag"
  message="@oma3/mpas-cli@$version $integrity"
  remote=$(git ls-remote --refs origin "$ref")
  if [[ -n "$remote" ]]; then
    git fetch --no-tags origin "$ref:$ref"
  elif ! git show-ref --verify --quiet "$ref"; then
    git tag -a "$tag" "$sha" -m "$message"
  fi
  test "$(git cat-file -t "$ref")" = tag
  test "$(git rev-parse "$ref^{commit}")" = "$sha"
  test "$(git for-each-ref --format='%(contents:subject)' "$ref")" = "$message"
  if [[ -z "$remote" ]]; then
    git push origin "$ref"
  fi
  test "$(git ls-remote origin "$ref^{}" | cut -f1)" = "$sha"
  npm dist-tag ls @oma3/mpas-cli
  (cd "$release" && npm_config_cache="$release/registry-cache" npm_config_ignore_scripts=true npx -y @oma3/mpas-cli@alpha --help)
  verified_cli_version=$version
fi
```

If the tag push or final smoke test failed, repeat step 6. It checks
existing tags and pushes only if the remote tag is missing. Stop on a
conflicting tag. Never move a release tag. To trace a release later,
fetch the official tags, run `git show cli-v0.1.0-alpha.N` and compare the
digest with npm's `dist.integrity` for that version.

### Restore the release session

Start Bash and replace the path with the directory printed in step 4.
Use the original clone and tested archive. This block reads the saved
values and checks the local files without rebuilding or publishing.

```sh
set -euo pipefail
release="/path/from/step-4"
cd "$release/mpas/cli"
read -r version sha integrity < "$release/cli-release.txt"
[[ "$version" =~ ^0\.1\.0-alpha\.[0-9]+$ ]] || exit 1
tag=cli-v$version
tarball="$release/oma3-mpas-cli-$version.tgz"
test "$(git remote get-url origin)" = https://github.com/oma3dao/mpas.git
test "$(git rev-parse HEAD)" = "$sha"
test "$(node -p 'require("./package.json").version')" = "$version"
test "$integrity" = "sha512-$(openssl dgst -sha512 -binary "$tarball" | openssl base64 -A)"
printf '%s  %s\n%s\n' "$tag" "$sha" "$integrity"
```

Compare the tag, SHA and integrity to your step 4 notes. Stop on any
mismatch. If publication was attempted, resume at [step 6](#6-verify-and-tag).

## Choose the default version

`alpha` tracks prereleases. **Optional** — only after step 6 succeeds,
use this block if unqualified installs should also get this version.
If you changed shells, restore the session and rerun step 6 first.

```sh
if [[ -n "${verified_cli_version:-}" && "$verified_cli_version" == "$version" ]]; then
  npm dist-tag add "@oma3/mpas-cli@$version" latest
  if wait_for_cli_release latest; then
    npm dist-tag ls @oma3/mpas-cli
  fi
else
  echo "Complete step 6 before changing latest." >&2
fi
```

For stable releases use a stable version, keep the `cli-v` prefix, adjust
the version checks and publish to and verify `latest` throughout. Leave
`alpha` unchanged.

Record the version, commit, tag, integrity and final dist-tags in the release
notes. Remove the temporary release directory, including the disposable
account keys, after verification.
