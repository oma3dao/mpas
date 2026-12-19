# Implementation Plan: MPAS Participant Installer

**Spec:** [spec.md](./spec.md)

**Created:** 2026-10-07

**Updated:** 2026-12-18

**Status:** Phases 0 to 5 implemented and released as `0.1.0-alpha.1`. Phases 6 and 7 are implemented locally. The CLI skill's harness acceptance remains open. See Implementation status.

Behavior is defined in the spec. This plan is the build order and the tests. The spec was reorganized on 2026-10-10 into one section per command (§9.1 to §9.6), with shared rules in §7 and §8. Tests use a temporary `--home`, an injectable prompt, an injectable `process.execPath`, and injectable harness, download, and npm-lookup runners. Phases 0 to 5 also inject the registry and manifest, which Phase 6 removes. They do not call the network, listen on a port, or print a private JWK.

Each phase starts by writing that phase's tests from the list below and running them red. Implementation of the phase then turns that file green. Do not write a separate commit per test. A later phase may add tests, and it does not rewrite an earlier phase's tests to match the code.

## Implementation status

As of 2026-10-09, Phases 0 through 5 are implemented, and they were merged in oma3dao/mpas#115. The phase lists below include every change from the review rounds, and each behavior is recorded in the spec. All 110 installer tests and the 553 existing tests pass (663 in total), and `npm run typecheck` is clean.

| Phase | Status | Tests in `cli/tests/installer/` |
|---|---|---|
| 0. Package and bundled inputs | Done | `package.test.ts` (6) |
| 1. `mpas init` | Done | `init.test.ts` (19) |
| 2. `config`, `config validate`, `key rotate`, `signer` | Done | `config.test.ts` (12), `validate.test.ts` (7), `key-rotate.test.ts` (5), `signer.test.ts` (8), `txn.test.ts` (7), `layout.test.ts` (7), `printed.test.ts` (3) |
| 3. `mpas mcp add` | Done | `mcp-add.test.ts` (17), `harness.test.ts` (11) |
| 4. End-to-end and launch check | Done | `e2e.test.ts` (1), `launch.test.ts` (2) |
| 5. Help text and operator docs | Done | `docs.test.ts` (5) |
| 6. Install from a URL | Done, 2026-10-10 | `mcp-add.test.ts` (35, replacing the Phase 3 file), `docs.test.ts` (+2), `package.test.ts`, `validate.test.ts`, and the other files' `mcp add` calls |

Code is in `cli/src/cli/installer/`, with the build step in `cli/scripts/bundle-assets.mjs` and test fixtures in `cli/tests/fixtures/installer/`. Run the tests with `npx vitest run tests/installer` from `cli`.

Process note: Phases 0 and 1, and every change from the review rounds, had their tests run red before the code was written. The first pass of Phases 2 to 5 had its tests written first but not run red.

Phases 0 to 5 were committed and published as `@oma3/mpas-cli@0.1.0-alpha.1`. In that release `mpas mcp add` reads install data from the bundled registry, and no registry entry has any, so every `mpas mcp add <app>` exits with "has no install data in the registry yet" and writes nothing. Phase 6 replaces that path: `mpas mcp add` takes the URL of an application's folder (spec §9.5 as of 2026-10-10).

Phase 6 is implemented, with the review fixes below: all 130 installer tests and 683 CLI tests pass, and `npm run typecheck` is clean. Code is in `cli/src/cli/installer/source.ts` and `mcp-add.ts`; `registry.ts` and `install-data.ts` are removed. Against the real `mpas-applications` folders on GitHub, Verifier `mpas mcp add` installed GitHub, Netlify, Railway, and Upstash, and the Railway draft passed `mpas config validate` after `mpas signer add` and a credential file, with no hand edits.

Not done yet:

- Release gate (spec §9.5). No application has a published bridge, so `mpas mcp add` has run only against fixtures, and the Proposer bridge entry has not been launched.
- Real harness registration. The `codex`, `claude`, and `openclaw` command forms were checked against their documentation, and tests use injected runners. One real registration per harness is still needed.
- Publishing Phase 6 as `0.1.0-alpha.2`. A person publishes by following the Release section.
- Proposer installs from a real application, which wait for a bridge published on npm.
- `mpas-applications` work: a README and template for the applications that lack them, and bridges published on npm. GitHub, Netlify, Railway, and Upstash have a README and a template. The Netlify `humanApprovers` issue (oma3dao/mpas-applications#61) is closed.

---

## Phase 0: Package and bundled inputs

Exit criterion: every test in this phase passes, and the existing CLI tests and `cli` typecheck still pass.

- `cli/package.json` is named `@oma3/mpas-cli`, is not private, keeps the `mpas` and `mpas-demo` bins and adds `mpas-cli` pointing at the same file as `mpas`. Its `files` list is `dist`, `README.md`, `LICENSE`, and `NOTICE`; the registry snapshot and skills are bundled under `dist/bundled/`. It has `publishConfig` with `"access": "public"` and the npm registry, `repository.directory` set to `cli`, and a `prepack` script that runs the build, matching `sdk/protocol/package.json`.
- `npm pack --dry-run --json` lists only `dist/`, the registry snapshot, the skills, `package.json`, `README.md`, `LICENSE`, and `NOTICE`. It lists nothing under `tests/`, because the test fixtures include committed private keys.
- The build copies `application-registry/*.json` and `integrations/skills/mpas-proposer/` and `mpas-maintainer/` into the package, byte-identical to the sources.
- The bundled registry loads. An entry with `install` has `manifestUrl` and a `sha-256` `manifestDigest`. `application-registry/README.md` documents `install`.
- The preamble extractor returns the fenced prime-directive block from each bundled `SKILL.md`. A `SKILL.md` without that block fails the test.

## Phase 1: `mpas init`

Exit criterion: every test in this phase passes.

- Proposer, terminal, no flags: prompts for coordination, action, and verifier DID. Does not prompt for home, suite, app, or harness. Empty URL answers store `http://127.0.0.1:7545` and `http://127.0.0.1:7544`. Empty verifier DID leaves it unset. No bridge file.
- Proposer, non-interactive, missing `--coordination` or `--action`: exit nonzero, no files. Both present without `--verifier-did`: succeeds with the DID unset.
- Proposer, flags supplied: stores those values, including `https://api.signerset.com`, and does not prompt.
- Verifier, terminal: prompts for action only. Does not prompt for mode, coordination, harness, or any DID. No application config file.
- Verifier, non-interactive, missing `--action`: exit nonzero, no files. `--action local` succeeds with no mode saved, and `--mode direct` or `--mode relay` saves it. An unknown mode exits nonzero. `--proposer-did` and `--maintainer-did` exit nonzero.
- Maintainer, terminal: prompts for coordination and harness. Empty harness answer is rejected. `none` is accepted. Empty coordination answer stores the localhost default. No proposer bridge.
- Maintainer, non-interactive, missing `--coordination` or `--harness`: exit nonzero, no files.
- Maintainer, `--harness none`: writes the signer config, calls no harness runner, prints no preamble, and prints `mpas action pending --config <absolute signer config>`. The `--harness cursor` case is in Phase 3, with the harness writers.
- `--suite` omitted writes Ed25519. `--suite P-256` writes P-256. An unknown suite exits nonzero before any write. Suite is not prompted.
- `--home` and `$MPAS_HOME` select the directory and are not prompted. The key file is `keys/signing-key.json`, mode `0600`, for every role. New home directories are mode `0700`. `account.json` lists the role.
- `api.signerset.com`, `localhost` without a scheme, and any other scheme-less host exit nonzero and write nothing. `localhost` and `local` as the whole answer store that prompt's default. A URL that already contains `/mpas/v1` is stored unchanged.
- `--app` on init exits nonzero and writes nothing.
- Second init of the same role, with different URL, DID, and `--suite` flags: exit 0, no prompt, key bytes and saved values unchanged. Stdout says the home is already initialized and names `mpas config` and `mpas key rotate`.
- Init of a second role on the same account, terminal: the confirmation defaults to No, and No changes nothing. Yes adds the role, keeps the key bytes, and asks only the rows not already saved. Non-interactive: `--add-role` is required. No second key file is ever created. `--suite` with a new role exits nonzero. Adding Verifier to a Proposer account, or the reverse, prints the credential warning.
- A home with key files and no `account.json`: exit nonzero, names the files, changes nothing.
- `--use-key <home>/keys/signing-key.json` on a home whose key is already at the standard path completes setup in place: same DID, key bytes unchanged. `init maintainer` leaves an existing signer config byte-identical and says so.
- `--use-key` rejects a key file whose private key does not derive its DID (a file that mixes two keys), with no files changed and no key material printed.
- `--use-key` on a first init adopts a manual key file: the DID is kept, `keys/signing-key.json` is a mode-`0600` copy, the original file and any other key files are unchanged, and the other key files are listed. It works in the same home as the manual key. A malformed key file, `--use-key` with `--suite`, and `--use-key` for a role the account already has exit nonzero and change nothing.
- Proposer and Verifier stdout have the public DID and no prime directive. No `init` creates or edits an instruction file.
- Stdout and stderr contain no private JWK. The command exits without listening.

## Phase 2: `mpas config`, `mpas config validate`, `mpas key rotate`, and `mpas signer`

Exit criterion: every test in this phase passes. Requires a home created by Phase 1.

- No account: exit nonzero, names `mpas init`, writes nothing.
- `mpas config` works when `--home` is not `~/.mpas`. `--role` on `mpas config` exits nonzero.
- `--verifier-did` on a Maintainer-only account, and `--suite`, `--proposer-did`, `--maintainer-did`, `--app`, or `--harness` on `mpas config`, exit nonzero and leave the home unchanged.
- Invalid DID or URL: exit nonzero, home unchanged.
- `mpas config` never changes key bytes.
- No change flags, terminal: prompts only the Yes rows for the account's roles. Return keeps a saved value. No change flags, non-interactive: prints the saved settings, exits 0, home unchanged. One or more flags: those flags change, and the other rows are not prompted.
- Proposer: a new `--verifier-did` replaces the stored one and rewrites `actionEndpoint.verifierDid` in an existing bridge file. The same DID is a no-op. `--coordination` and `--action` replace saved URLs and rewrite an existing bridge file.
- Maintainer: `--coordination` rewrites the signer config URL and does not edit the harness.
- Verifier: `--mode` replaces the saved mode. A changed `--action` or `--mode` leaves every relay state file in place and prints the restart guidance with the regenerated `mpas adapter start` command, whose `--verifier-relay-state` names a file for the new URL. Without flags and without a terminal, the output includes the current `mpas adapter start` command.
- A changed URL prints which processes to restart for the account's roles, and says to let pending work finish first when the change moves the account to a different service or Verifier. A mode change alone does not print that note. The terminal flow never asks for the mode.
- A malformed bridge config stops `mpas config --coordination` before any file changes.
- A bridge or signer config whose `agent.keyFile` is not `keys/signing-key.json`, or whose `agent.did` is not the account's, makes `mpas config` and `mpas key rotate` exit nonzero with the home byte-identical. The error names each such file and prints the migration steps. After the config is pointed at the managed key, the same command succeeds.
- The command does not edit a harness, does not listen, and rejects a credential or token flag.

Multi-file updates (`init`, `config`, `key rotate`, `mcp add`), using an injected failpoint:

- A failure injected while staging, while keeping copies, or after the first or a later commit rename leaves every file in the home byte-identical to before, and leaves no staged, copy, or marker file behind.
- A failure injected while writing the first marker, or while recording the finished commit, leaves the home byte-identical with no leftovers. A marker that is not valid JSON stops the command, which names the kept copies.
- A home left with `update-in-progress.json`, staged files, and copies, as an interrupted process would leave it, is rolled back by the next command, which says so. A marker that records a finished commit is rolled forward instead.
- A lock held by a running process: the command exits nonzero, says another `mpas` command is updating the home, and leaves every file, including a pending update marker, unchanged. A lock left by a process that is no longer running is cleared, and the pending update is recovered. No command leaves `update.lock` behind.

`mpas config validate`:

- A new account of each role passes.
- Each failure names its file: key mode not `0600`, an active key whose private key does not derive its DID, an `agent.did` that differs from the key, a bridge config with `adapter` or with a different `actionEndpoint.verifierDid`, and a plugin copy that does not match the registry `artifactDid`.
- A Verifier draft with placeholders fails and names each placeholder field. A filled draft passes and prints the move command.
- Live deployment configs get the existing checks, and the existing `config validate <name> --config-dir` tests still pass.
- Precedence: with `$MPAS_CONFIG_DIR` set, `config validate <name>` takes the original path even when the home has `account.json`. On an account, a deployment config is selected by its `name` field and by its file name as well as by `<app>`. A name that matches nothing exits nonzero.
- A Proposer plugin is checked against the `artifactDid` in `installed/<app>.json`. With a different bundled registry, as after a CLI upgrade, validation still passes and prints the newer registry entry as information. A bridge with no install record falls back to the bundled registry.
- The home is byte-identical after validation, and no network call is made.

`mpas key rotate`:

- No account: exit nonzero.
- The old key's bytes are in `keys/signing-key.retired-<timestamp>.json` at mode `0600`. The new key is at `keys/signing-key.json`. `agent.did` is rewritten in the signer config and every bridge config. No harness runner is called.
- The default suite is the current key's suite. `--suite P-256` changes it.
- `--use-key <file>` moves a key made by `mpas key generate` into place. A file with the current DID, a malformed file, a file mixing two keys, or `--use-key` together with `--suite` exits nonzero with the home unchanged.
- On a Verifier account, no relay state file is moved, and the printed `mpas adapter start` names a relay state file for the new DID.
- Stdout has both DIDs, who must record the new one, and the stop, rotate, and restart procedure for the account's roles. Stdout and stderr contain no private JWK.

`mpas signer` (fixture drafts and live configs are written directly by the test, since `mcp add` is Phase 3):

- An account without the Verifier role: exit nonzero, nothing changed. Missing `--app` without a terminal: exit nonzero.
- `add --proposer` puts the DID in `proposers`, `all`, and `signerKeys` with label `Proposer`. Three `add --maintainer` calls with three DIDs and labels put all three in `approvers`, `all`, and `signerKeys` with those labels.
- The first add to a group removes that group's `REPLACE_WITH_*` and `did:example:` placeholders. A placeholder still listed by another group stays in `all` and `signerKeys`.
- A fixture with both `maintainers` and `approvers` puts a maintainer DID in `maintainers`. `--group humanApprovers` on a fixture that has that group puts it there. A missing group exits nonzero, names oma3dao/mpas#6, and changes nothing.
- A DID already in the group is a no-op. A DID that is not a valid `did:jwk` exits nonzero and changes nothing.
- `remove` takes the DID out of every group and `signerKeys`, and warns when a group becomes empty.
- `list` prints groups, DIDs, labels, and placeholders, and the file is byte-identical afterwards.
- With a draft and a live config for the same application, the draft changes and the live config is byte-identical. With only a live config, the live config changes and stdout says the adapter must restart.
- Every field other than the signer groups and `signerKeys` is unchanged after `add` and `remove`.

Printed commands, shared by every command:

- With a custom home and a different default home present, every printed command that acts on the account includes `--home <custom home>`. With the default home and `$MPAS_HOME` unset, none does. With `$MPAS_HOME` set, including when `--home ~/.mpas` is selected explicitly, every such command names the home. Commands for other participants never include it.
- With a home path containing a space, a single quote, and `$`, each printed command, including the adapter start command and the draft `mv` command, is split by `/bin/sh` into exactly the intended arguments.

## Phase 3: `mpas mcp add`

Exit criterion: every test in this phase passes. Registry, manifest, plugin, template, package lookup, and harness CLI are injected.

- A manifest that does not match `manifestDigest`, a plugin that does not match `artifactDid` (downloaded or from `--plugin`), or a template that does not match its digest: exit nonzero, no files. A `bridge.version` range or tag exits nonzero.
- Account with more than one role: a terminal asks for the role. Non-interactive without `--role`: exit nonzero, no files.

Maintainer:

- `--app`: exit nonzero, no new file.
- `--harness cursor` after `init --harness none`: registers `mpas-coordination`.

Proposer:

- Terminal, missing `--app` or `--harness`: prompts. Empty answer rejected. Non-interactive omission: exit nonzero, no file.
- No stored verifier DID, with either the localhost Action URL or a hosted one: exit nonzero, no bridge file, stdout names `mpas config --verifier-did`.
- Stored verifier DID: bridge file has `actionEndpoint.url` and `actionEndpoint.verifierDid`, no `adapter`, no `additionalRecipients`. Harness gains only `<app>-mpas`. A pre-existing unrelated server remains. The same server name is replaced in place. Stdout has the proposer prime directive, names the selected harness's instruction file, and includes the README link.
- A second application adds a second bridge and a second server. The same application without `--replace-config` exits nonzero. With `--replace-config`, the app file is rewritten and the key file is not.
- Unknown application: exit nonzero before any write.
- Fixture names a package and version: harness command is `npx -y <package>@<version> --config <absolute path>`. Fixture has no package: plugin and bridge config are kept, harness registration fails, and the command does not point at a `dist/` path.
- `--config-template` on a proposer exits nonzero.
- Paths in the written config are absolute. The launch entry is not a shell command and does not contain `~`. Its `command` is the injected `process.execPath`, and its `PATH` starts with that file's directory.

Verifier:

- `--harness`: exit nonzero, no file.
- Writes the plugin as `plugins/<app>-plugin-<cid>.json`, `installed/<app>.json`, and `config/drafts/<app>-adapter-config.json`, deep-equal to the template except `plugin.path`. Nothing is written in `config/`.
- A manifest without a template: plugin kept, no draft, exit nonzero with the README link.
- No mode saved: stdout prints both `mpas adapter start` commands, one for direct and one for relay, says which situation each is for, and names `mpas config --mode`.
- Direct mode, with a loopback or a remote Action URL: stdout prints the README link, the `mpas signer add` commands for the application, `mpas config validate <app>`, and `mpas adapter start` without `--verifier-relay-url`. Relay mode, with a remote or a loopback Action URL: the same command plus `--verifier-relay-url` and `--verifier-relay-state`. Every printed path is under the home. The process is not spawned and no harness file is written.
- Existing draft or live config without `--replace-config`: exit nonzero. With it: a new draft, the earlier draft renamed with a timestamp, and the live config and key unchanged. A second application is a second invocation.
- A replacement draft from a registry with a newer plugin writes a second plugin file. The plugin file the live config names is byte-identical afterwards, and the live config still loads.
- `--plugin` is still checked against `artifactDid`. `--config-template` skips the digest check.

Harness tests shared by Maintainer `init` and Proposer `mpas mcp add`

- Maintainer `init --harness cursor` with a pre-existing unrelated server: writes the signer config and one `mpas-coordination` entry. The other server is unchanged. No application bridge. Stdout has the maintainer prime directive and names the selected harness file.
- Codex calls the injected `codex mcp add` with `CODEX_HOME` set to the role-specific home. It does not target `~/.codex` unless `--harness-home` points there.
- Claude Code calls the injected `claude mcp add-json --scope user`. `--harness-home` sets `CLAUDE_CONFIG_DIR`.
- OpenClaw calls the injected `openclaw config set` for one server key. An existing `tools.allow` list gains `<name>__*` and keeps its other entries. An unset `tools.allow` stays unset. Stdout names `openclaw gateway restart`, and it is not run.
- Claude Desktop writes the macOS path. On any other OS it prints JSON and writes no guessed path.
- Hermes writes one `mcp_servers` entry with `command` and `args`. Cursor writes one `mcpServers` entry.
- An entry whose arguments point at a `*-mcp-bridge-config.json` blocks registering the signer in that harness location, including one named `github-mpas-mirror`. An entry pointing at `maintainer-signer-config.json` blocks a Proposer bridge. An unrelated server named `other-mpas` blocks neither. Each refusal exits nonzero and names `--harness-home`.
- Skills: the role skill is copied to `<home>/skills/mpas-<role>/`. `install` also copies it into the harness skills folder, replacing only that skill's earlier copy. `print` writes nothing more. Claude Desktop writes `<home>/skills/mpas-<role>.zip`. `--skill install` with `openclaw` or `claude-desktop` exits nonzero.
- Unknown harness or missing harness CLI: exit nonzero after the identity and application config are saved. The error includes the server name, command, and absolute arguments. The key and account file are still present.
- A failed harness write does not remove a key, service URL, or valid application config.
- No instruction file is written. No command listens.

## Phase 4: End-to-end

Exit criterion: the test passes. Three temporary homes, one fixture application, non-interactive, no network.

- `init maintainer --harness cursor` into a temporary Cursor home, `init verifier --action local --mode direct`, and `init proposer --coordination local --action local`. No DIDs are passed.
- `mpas config --verifier-did` on the Proposer, then Proposer `mcp add` and Verifier `mcp add`.
- On the Verifier, `mpas signer add --proposer` and `mpas signer add --maintainer` add the two DIDs to the draft. The test moves the draft into `config/`, standing in for the operator.
- `mpas config validate` passes on all three homes, and the Credential Adapter's `loadDeploymentConfigs` loads the Verifier's `config/`.
- `mpas key rotate` on the Proposer, then `mpas signer remove` of the old DID and `mpas signer add` of the new one on the Verifier: `mpas config validate` still passes on both homes, and the old DID is gone from the Verifier's config.
- No process was started and no port was opened.

Launch check, from a build of the package compiled into a temporary folder:

- The Maintainer's generated harness entry, run exactly as written to the harness config (`command`, `args`, `env`), starts the signer server and answers an MCP `tools/list` with the four signer tools.
- The Credential Adapter starts on a free port from the config, credential, adapter-key, and journal paths in the printed `mpas adapter start` command, with the Verifier's config loaded, and then stops.
- The Proposer bridge entry is not launched here, because no bridge is published yet. The release gate in spec §9.5 covers it.

## Phase 5: Help text and operator docs

Exit criterion: every test in this phase passes.

- `mpas --help` lists `adapter start`, `coordination start`, `daemon start`, the new commands, and every other existing command, including `config validate` and `key generate`.
- `mpas --help` does not list `process start` or a bare `start`.
- The opening section of `cli/README.md` tells a person or an agent the npm install, `init`, `config` and `config validate`, `key rotate`, proposer `mcp add`, maintainer registration at init, verifier `mcp add`, `signer add`, `remove`, and `list`, and oma3dao/mpas#6 for approval rules.
- `cli/guides/proposer.md`, `maintainer.md`, and `credential-adapter.md` lead with those commands. `setup-macos.md` uses one `--home` per participant for the single-machine demo.
- `cli/RELEASING.md` exists, modeled on `sdk/protocol/RELEASING.md`, and contains the steps in the Release section below.

## Phase 6: Install from a URL

Exit criterion: every test in this phase passes, and the existing CLI tests and `cli` typecheck still pass. Behavior is spec §9.5 as of 2026-10-10. This phase replaces the registry-and-manifest install path that Phases 0, 2, and 3 built. The tests for that path are removed or rewritten here, as listed, and the earlier phase lists stay as the record of what `0.1.0-alpha.1` shipped.

Package and registry:

- The build no longer copies `application-registry/`. `npm pack --dry-run --json` lists no `dist/bundled/registry/`, and the skills are still bundled. The Phase 0 registry tests are removed.
- The registry loader and the manifest code in `cli/src/cli/installer/` are removed, with their fixtures. The Phase 3 tests for `manifestDigest`, the registry `artifactDid`, and an unknown registry application are removed. The Phase 2 test for the bundled-registry fallback in `mpas config validate` is removed.
- `application-registry/README.md` replaces the `install` row with an optional `source` row: the folder URL to pass to `mpas mcp add`. The GitHub, Netlify, Railway, and Upstash entries gain `source` pointing at their folders in `mpas-applications`.

Source URL, with an injected downloader serving fixture folders:

- A GitHub folder URL (`/tree/<ref>/<path>`) downloads each file from `raw.githubusercontent.com` at that ref. Any other `https` URL is the folder itself. `http://` is accepted only for a loopback host. Any other scheme exits nonzero and writes nothing.
- A folder without `plugin.json`, a Proposer source without `bridge/package.json`, and a Verifier source without `adapter-config.example.json` each exit nonzero and write nothing.
- A template whose `plugin.artifactDid` or `target.applicationDid` does not match the downloaded plugin exits nonzero and writes nothing. `--plugin` and `--config-template` get the same checks.
- A `bridge/package.json` version that is a range or tag exits nonzero. An exact version missing from npm keeps the Phase 3 behavior: plugin and bridge config saved, harness registration fails.
- Stdout prints the source URL and the plugin's `artifactDid` before any file is written.
- `--app` on `mpas mcp add` exits nonzero and names the `mpas mcp add <url>` form. A Maintainer `mpas mcp add` with a URL exits nonzero.

Review fixes (Astra, 2026-10-11):

- `--replace-config` with no install record and no application config, where only an unrelated `<name>-mpas` harness server exists, exits nonzero and leaves the harness config byte-identical. A hand-made bridge config whose harness entry launches it is taken over; one whose `<name>-mpas` entry launches a different config is refused.
- A Codex `config.toml` whose server table is written `[mcp_servers.x]`, `[mcp_servers."x"]`, `[mcp_servers.'x']`, or with spaces around the dot is recognized, and no `codex` command runs without `--replace-config`. An unparseable `config.toml` stops the command before any `codex` command.
- Proposer and Verifier `init` print `mpas mcp add <url>`, and the managed-layout migration steps print `mpas mcp add <url> --name <name> --replace-config`. Neither prints `--app`.

Name:

- With no `--name`, the name is the last folder name in the URL. `--name` overrides it. A name with characters other than lowercase letters, digits, and hyphens exits nonzero.
- A name already in use exits nonzero, leaves the home and the harness byte-identical, and the error names `--name`. One test each for a name in use by `installed/<name>.json`, a Proposer bridge config, a Verifier draft, a live deployment config, and a `<name>-mpas` server already in the selected harness.
- The same source with `--name <other>` succeeds and leaves the first application's files and harness entry unchanged.
- The same source URL under the same name with `--replace-config` reinstalls: the record is replaced, and Verifier drafts follow the Phase 3 replacement rules. A different source URL under an existing name is a conflict even with `--replace-config`.
- The Maintainer's `mpas-coordination` entry is still replaced in place by Maintainer `mpas mcp add`.
- `mpas signer --app <name>` and `mpas config validate <name>` act on the application installed under that name.

Install record and validation:

- `installed/<name>.json` holds the source URL, each file's URL, the plugin's `artifactDid` and `applicationDid`, the bridge package and version for a Proposer, and the install time.
- `mpas config validate` checks the plugin copy against the recorded `artifactDid` with no download. After the fixture folder changes, the result is unchanged.
- A home with no install record gets the existing config checks and no plugin-source check.

End-to-end and docs:

- The Phase 4 end-to-end test installs its fixture application from a fixture URL for both the Proposer and the Verifier.
- `mpas --help`, the opening section of `cli/README.md`, `cli/guides/proposer.md`, `credential-adapter.md`, and `setup-macos.md` show `mpas mcp add <url>`, say where to find a URL (the registry's `source` field today), and say that installing trusts the source URL. Until the release gate passes, they keep the manual steps beside it. The `docs.test.ts` checks are updated to match.
- `cli/RELEASING.md` and the Release section below drop the sentence about the registry snapshot shipping with each release.

## Phase 7 — CLI-only Proposer installation

**Local validation, 2026-12-18.** Implemented in the uncommitted tree at
`b3097d3`. The [Proposer validation record](../proposer-cli-mcp/plan.md#validation-record)
contains the exact build, locked install, regression and package commands.
`npm --prefix cli test` passed 687 tests, including the existing URL installer,
with two opt-in cross-repository cases skipped. The new installer and task
files contribute 32 tests. The packed CLI read the existing three publisher
artifacts and discovered 44 tools offline. Two actual process kills on either
side of the external skill rename recovered the old file and installation
record with the prior log intact. The installed skill matched the packaged
file. The macOS `/tmp` test and a retargeted directory link both passed.
The packed CLI repaired a missing snapshot after concurrent calls to an
unrelated application. Agent loading and behavior in a separate harness
remain open under E04.


Implement §9.7 in the existing URL installer. Share validation and transaction
handling with §9.5. Keep harness registration and bridge package lookup on
the MCP harness path. Bundle only `SKILL.md` for the CLI skill and support
offline validation of installed discovery data and destinations.

Run I01 and I08–I12 with two applications, two CLI versions and temporary
skills directories, including a path with spaces. Verify the required
`--skills-dir` usage error before any download or write. Check permissions,
no implicit home copy and a report limited to the selected destination.

Test absent and byte-identical files, upgrades, local edits and unrelated
`SKILL.md` content. Check the first free backup name, byte preservation,
the exact §11 report and no writes on an identical repeat. Exercise backup
collisions, failed writes and interruption before and after atomic replacement.
Verify the active file stays complete and all unrelated files survive.
Accept a symlinked skills root, including a missing tail under an existing
link. Change the link during commit and verify the resolved destination,
report and history stay fixed. Refuse symlinks at the managed folder, active
file, backup candidates and log without following them.

While a call is stalled, run discovery, listing, observation and another
call. Deny concurrent installation, changes to settings and key rotation.
Reverse the race and check that a refused call explicitly reports no task
or submission. Recover after a killed reader. Damage one installation and
verify another remains available. Test identity checks and explicit repair
with valid records, plus refusal for ambiguous or unreadable records.

Change directories on a refresh and on a second application. Delete the
active skill and reinstall in both the same and a different folder. Confirm
the installer never inspects or changes another harness's copy. No prompts
or extra flags.

Check `proposer/skills.jsonl` after each step. Verify one line per creation
or replacement, including repeated changes to the same path, and the §11
fields and actual backup name. Identical copies, refusals and rollbacks
leave the log untouched. Preserve existing lines byte for byte. Verify
a failed append or symlink at the log path produces a warning without
undoing the installation or following the link.

Use the [Proposer CLI plan](../proposer-cli-mcp/plan.md) phases 1, 2 and 4
for the required tests and evidence. Rerun the Phase 6 suite, including
Maintainer, Verifier and harness installation. Exercise both clients in the
same home and verify their configs, skills and workflow stores stay separate.
The CLI-only gate does not require a published application bridge. It does
not replace the harness release gate below.

## Release (performed by a person)

Publishing needs an npm account with 2FA in the `oma3` organization, so a person does it. The implementing agent does not publish. These steps follow `sdk/protocol/RELEASING.md`.

First release only:

- Confirm the publisher's npm account can create packages in the `@oma3` scope. Access requests go to the `oma3` organization's admins, as described in `sdk/protocol/RELEASING.md`.
- Confirm the name is unclaimed: `npm view @oma3/mpas-cli` returns 404.

Each alpha release, replacing `N` with the next alpha number:

```sh
cd cli
npm ci
npm version 0.1.0-alpha.N --no-git-tag-version
npm run typecheck
npm test
npm run build
npm pack --dry-run
npm pack
```

Inspect the pack output. It must contain only the files listed in Phase 0, and no `tests/` directory, key file, or `dist/bundled/registry/` (Phase 6). Skill changes ship with this release; application changes never need one.

Install the tarball into a temporary prefix and check that it runs without the repository:

```sh
tmp=$(mktemp -d)
npm install -g --prefix "$tmp" ./oma3-mpas-cli-0.1.0-alpha.N.tgz
"$tmp/bin/mpas" --help
"$tmp/bin/mpas" init proposer --home "$tmp/home" --coordination local --action local
npm_config_cache="$tmp/cache" npx -y ./oma3-mpas-cli-0.1.0-alpha.N.tgz --help
```

The last line checks the one-shot form users run with `npx -y @oma3/mpas-cli@alpha`. It works because the package has a `mpas-cli` command named after the package.

Commit the version and lockfile changes, complete review, and publish from the reviewed commit:

```sh
npm login --auth-type=web
npm whoami
npm publish --access public --tag alpha
npm dist-tag add @oma3/mpas-cli@0.1.0-alpha.N latest
```

Confirm the published version, the dist-tags, and a one-shot run:

```sh
npm view @oma3/mpas-cli@alpha version
npm dist-tag ls @oma3/mpas-cli
npx -y @oma3/mpas-cli@alpha --help
```

## Done

- The tests above pass, and the existing CLI tests and `cli` typecheck pass.
- `sdk/protocol/` has no diff. If `generateMpasKey` or `isDidJwk` cannot do the job, stop before adding an SDK export.
- Do not publish `@oma3/mpas-cli` while implementing this plan. A person publishes it by following the Release section.
- The `mpas-applications` work in spec §9.5 is tracked in that repository. Until a real application has a published bridge, Proposer `mcp add` is exercised only with fixtures.
- The docs keep `mpas mcp add` beside the manual steps until the release gate in spec §9.5 passes against the packed package.
