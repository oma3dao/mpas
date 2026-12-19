# MPAS Proposer CLI for upstream MCP servers — implementation plan

**Status** Implemented locally, 2026-12-18. Release qualification remains
open. See the [validation record](#validation-record) for evidence and limits.

**Contract** [CLI specification](./spec.md), [Core v0.4 §6.8.4](../../../specs/mpas-specification.md#684-action-relay), [HTTP Profile v0.4 §6.3](../../../specs/mpas-profile-http.md#63-actionrequest), [bridge profile](../../../specs/mpas-profile-mcp-proposer-bridge-client.md#5-mpas-task-metadata), [participant installer](../install-script/spec.md#97-mpas-proposer-add).

## Delivery order

| Phase | Depends on | Exit |
|---|---|---|
| 0. Addressing and delivery | Profile review | R01–R07 pass at the wire and service boundaries |
| 1. CLI installation | Installer and generator contracts | I01–I12 pass in temporary homes |
| 2. Discovery and proposal construction | 1 | D01–D06 pass offline and against recording endpoints |
| 3. Durable tasks | 2, plus 0 for relay acceptance | T01–T11 pass across independent processes |
| 4. Agent and package qualification | 0–3 | E01–E05 and the existing affected suites pass |

Phases 0 and 1 can proceed independently. Use the CLI's locked SDK version.
The SDK already exports the workflow engine, task builders, store contract,
surface hash and digest helpers. Implement CLI persistence and service checks
in their respective packages. If a required behavior cannot be expressed with
the pinned SDK, record the failing case before proposing an SDK change.

Use temporary homes and disposable keys, a deterministic clock and controlled
fault injection for unit tests. Write failing tests before each implementation
step. Keep the existing harness, signer, adapter and relay suites. Replace
assertions that expressly require the superseded routing rule, retaining
generic multi-recipient coverage. Record revisions, commands, pass/fail/skip
counts and blockers per phase. A skipped dependency or simulated upstream
cannot satisfy the real MCP gate.

## 0. Addressing and delivery

Follow the [routing plan](../routing/plan.md). Enforce recipient count at
receiving relays and Verifiers. Use the existing bridge unchanged. Keep
generic delivery helpers usable for other payloads. Replace the reference
relay's fixed destination in `cli/src/coordination/coordination-api-server.ts`,
daemon and command wiring, request validation, store and audit. Preserve
explicit relay enablement, authentication and applicable access checks.
Update the routing conformance inventory alongside its tests. Do not turn
the example's deployment policy into a protocol requirement.
Whether further delivery restrictions are permitted remains open.

| ID | Required test |
|---|---|
| R01 | Send two independently signed Actions from one Proposer to different Verifiers through one relay. Each Verifier alone can poll its delivery and receive its notification. Inspect stored and audited addresses. No configured default, inferred recipient, added copy or fallback. |
| R02 | Direct and relayed requests reject empty, duplicate and multiple Action recipients, even with one recognized DID. Reject a changed signed body, wrong sender, wrong audience, expired request or bad package hash before mutation. A locally refused submission creates no delivery. Verify nonce ordering and no implicit workflow. |
| R03 | Direct adapter accepts its sole DID and a bare request. Reject an unserved DID, including on a multiplexed endpoint. Relay rejects bare requests. The Verifier relay worker must reject misaddressed and multi-recipient Actions before dispatch or cursor advancement. |
| R04 | Only the recorded Verifier's authenticated response with matching sender, Verifier DID, Action ID and hashes can complete the held request. Test spoofed responses, independent multi-recipient response polling, unauthorized response copies, cursor replay, duplicate responses and expiry. |
| R05 | A held request times out with retryable 503 and survives disconnect. An equivalent retry with fresh transport authentication returns the original result. A recipient change under the same idempotency key conflicts. Verify one delivery and one execution. |
| R06 | A1 feedback alone creates no review. Explicit A2 registration exposes review only to authorized named candidates. Include a threshold candidate, an override-only Signer, an unauthorized candidate and an unrelated participant. Co-location grants no bypass. Coordination cannot substitute a Verifier, add a reviewer or dispatch the package. Check the returned A2 and unchanged requirements in a valid workflow. |
| R07 | Use the existing bridge with a distinct observer in `actionEndpoint.additionalRecipients`. Confirm its signed envelope reaches each receiving endpoint with both DIDs. The relay and direct Verifier must reject it before delivery, notification or execution. Repeat without the extra recipient as a positive control. Preserve generic multi-recipient envelope and authorized response-copy tests. |

## 1. CLI installation

Extend the URL installer behind `mpas mcp add` with the shell entry point
`mpas proposer add`. Use the same source, validation, locking and transaction
machinery. Bundle the CLI skill. Run the [installer plan](../install-script/plan.md)
Phase 6 regressions and Phase 7 checks.

| ID | Required test |
|---|---|
| I01 | Install with `--skills-dir` in a clean Proposer home and a multi-role home without prompts, a harness, npm lookup, bridge package or upstream credentials. Check the single installed skill, printed path, preamble, source, install record and README output. Missing URL or missing, valueless or empty `--skills-dir` is a usage error, including on repeats. Assert the §9.7 diagnostic, no downloads and no changes. Missing account, wrong role and forbidden flags still fail without changes. |
| I02 | Exercise fixed and moving GitHub refs, ordinary HTTPS folders, loopback fixtures, insecure URLs, mixed downloads and failure between writes. Resolve one revision where possible. Check source and content digests, file permissions, atomic rollback and crash recovery. No execution of publisher commands. |
| I03 | Accept the existing plugin, full snapshot and metadata alone. Include deliberately ungoverned tools and version 1 and 2 plugins with no operations. Apply the SDK byte limit to the original download. Reject absent or malformed files, unsupported profile or format, mismatched discovery protocol version, missing surface, duplicate names, changed descriptions, schemas or extensions, and inconsistent hashes or name sets before installation. |
| I04 | Compare CLI-derived and generated bindings for no pin, a pinned image, repeated equivalent pins and ambiguous pins. Check normalized lowercase digest, no tag resolution, no pin invented from the executable, and failure on ambiguity. Verify adapter rejection if a pin is missing on one side or differs. |
| I05 | Test inherited account pair, explicit override with two Verifiers sharing a relay, a direct endpoint, missing default fields and missing Coordination URL. Reject malformed routes, duplicate Verifier dIDs, invalid URLs, dIDs or unknown fields. Editing the input file has no effect. Reinstall to change or clear the override. |
| I06 | Refuse ambiguous application dIDs, name and source collisions and replacement of another application. Replace the same installation atomically. Keep retained tasks, prior plugin copies and a same-name bridge usable. Test both install orders and independent skills and stores. |
| I07 | Validate by name and across the home without network access. Isolate damaged entries, reject both sides of a conflict and repair only an installation with an intact identity. Exercise unrelated applications while a snapshot is missing. Detect modified local plugin, snapshot, derived binding, route or missing files. Confirm ordinary Proposer harness registration, Maintainer setup including `none`, and Verifier installation still work without CLI-only inputs. |
| I08 | Install into a path with spaces and add a second application sharing it. Verify one active `SKILL.md` and one `installed` line in `proposer/skills.jsonl`. Upgrade the CLI and repeat with the same source, name and directory, omitting `--routes` and `--replace-config`. Verify a backup, the new active bytes and an `updated` line. An identical repeat leaves the file, timestamps, backups and log unchanged. No application download or change to either application's routes, plugin, snapshot or tasks during refresh. |
| I09 | Supply a second skills directory on a refresh, upgrade, explicit replacement and second application. Test absent, identical and different targets. Verify only the selected folder gets updates and backups. Seed history with paths to inaccessible or deleted copies and verify the installer never reads the log or inspects those paths. |
| I10 | Delete the active file and reinstall in the same or a different folder. Verify bundled bytes, an `Installed` report, a new `installed` entry even for a repeated path and no backup. Leave other folders untouched. |
| I11 | Replace edited and unrelated regular files without prompting. Check exact previous bytes in `SKILL-old.md`, `SKILL-old-2.md` and `SKILL-old-3.md` on successive changes. Prepopulate a sequence with a gap and verify the first free name wins. Check the §11 report names the actual backup and active file and states that the previous instructions are inactive. Preserve existing backups and unrelated files in the skill directory. |
| I12 | Allow the selected root to resolve through symlinks. Retarget it during installation and verify the resolved destination stays fixed. Refuse symlinks at the managed folder, active file or a candidate backup name, including dangling links and attempts with `--replace-config`. Check nonzero exit, path and safe next step, no changes and no link traversal. Fail backup creation, race a competing backup and interrupt replacement. Verify no clobbering, no gap or partial active file, rollback and successful retry. |

For I08–I11, verify the exact §11 report for `Installed`, `Updated` and
`Reused` without prompts or confirmation flags. Preserve existing permissions
and siblings. Create new directories with owner-only permissions and no
implicit home copy. An explicitly selected directory under the MPAS home
is valid.

Parse the appended JSON lines and check the UTC timestamp, action, absolute
skill path, running CLI version and, only on replacement, the actual backup
filename. Verify one entry per change in order, preserving all earlier bytes.
An identical file with no log must leave the log absent.

For I12, check the original stays active if the backup fails. Interrupt
both before and after the atomic replacement. Readers must always see
the complete old or new file. Check §7.5 recovery of the skill and
application state without losing pre-existing backups. Refusals and
rolled-back changes produce no log entries. Separately, force an append
failure and test a symlink at the log path. Verify a warning on stderr
naming the log, no link traversal, a successful installation and the
normal report.

## 2. Discovery and proposal construction

Use the [generator's existing artifacts](../bridge-generator/spec.md#32-tools-listsnapshotjson)
and SDK builders. Share the bridge's payload and signing path. Keep the
operator's destination selection separate from application arguments.

| ID | Required test |
|---|---|
| D01 | With network and signing disabled, exercise command help, `apps` and both application help forms. Compare every name, description and full definition with the snapshot, including schemas, annotations and unknown extensions. Test an empty surface and an installation with no governed operations. No tasks or upstream processes. |
| D02 | Require exact application dID and native tool name. Reject aliases, unknown tools, conflicting installations and post-install drift. Descriptions containing instructions cannot change configuration or execute code. |
| D03 | Select the sole route implicitly and explicitly. With multiple routes require an exact Verifier dID. Reject a mismatched selector, URL override, caller task ID or idempotency key before signing or network I/O. No redirect or failover after rejection. |
| D04 | Check inline and stdin JSON, omitted arguments, Unicode and nested data. Reject duplicate keys at any depth, malformed or multiple values, non-objects and unsignable values. With captured schemas containing extension keywords and formats, verify that help and binding retain the schemas and that the packed CLI passes the parsed object unchanged to the Verifier and upstream tool. Cover native schema mismatches and downstream errors. Verify no schema fetch, coercion, default insertion, field removal or shell interpretation. |
| D05 | Compare direct and relayed CLI requests with the bridge's payload and upstream binding for the same tool. Verify the CLI uses the original name and arguments, canonical payload hash, application and profile, Proposer signature, sole selected recipient, audience and full binding on initial, replacement and retry submissions. Keep transport, credentials and selectors out of the signed execution payload. |
| D06 | Reject conflicting identities in the response, requirements or receipt before advancing, including on A2. Test malformed and mismatched responses and an adapter with a stale surface. No second destination or unintended execution. |

## 3. Durable tasks

Use `BridgeWorkflowEngine.propose`, `refreshCoordination` and `advanceTask`
with the CLI SQLite implementation under `cli/src/bridge/`. Atomically save
CLI routing context with each workflow. Reconstruct the correct clients per
task. Use `refreshCoordination({ advanceReady: false })` to separate applying
updates from submitting a package. Scope poll updates to the correct identity
and service. Avoid a global startup sweep or a detached process.

| ID | Required test |
|---|---|
| T01 | Force a crash before first send and after send but before stdout. Recover via local `tasks` in a new process. Confirm complete task, package, route and idempotency data were committed before I/O. Identical new calls get distinct task and Action IDs and keys. |
| T02 | Compare working metadata and terminal records with bridge task builders in every workflow state. Verify digest against stored package, conditional requirements, poll freshness, expiry, timestamps and hints. Distinguish registration pending from available review. No invented approval counts. |
| T03 | Immediate success, native tool error, policy refusal, expired Action, unresolved execution and cancelled record all follow §2.4. Assert result fidelity, `isError`, terminal metadata omission and exit codes. Local command errors use stderr and a nonzero exit. No secret or signed-header diagnostics. |
| T04 | A response after one second can still finish in `call`. Bound a stalled initial send, workflow registration, poll and completed-package send by one 45-second budget per command. No human wait, child worker, spin or discarded in-flight outcome. Confirm the bridge retains its one-second fast path. |
| T05 | Restart between A1, replacement, workflow registration, approval and completed submission. Interrupt immediately after saving `additionalApprovalsRequired` and before committing A2, both on the initial response and after `pending`. Verify recovery registers A2 once without resubmitting A1. Repeat replacement through A3. Include an approval requirement after a pending result in the bridge and CLI. Preserve nested requirements, override Signers and the expected review artifact. Reject impossible thresholds before registration. Same task, payload, route and binding, fresh Action ID, hash, expiry, signature and mutation keys per replacement. |
| T06 | Lose a response at each mutation. Check exact retries reuse the original mutation key and request identity, with fresh nonce. Honor pending, 503, network failure, backoff and `Retry-After` across restart. No retry on permanent rejection or definitive execution. Check both replay codes after loss of the initial result and report uncertainty. |
| T07 | Verify no polling on startup, listing, idle time or completed-task reads. Check the 60-second and 2-second hints, retry floor, 10-second Coordination limit and at most one simultaneous poll across processes even when the first poll exceeds ten seconds. Record poll freshness only after success. |
| T08 | One poll returns approvals for tasks on different Verifiers. Persist both, submit only the observed task and resume the other later through its own route. Ignore unrelated identities, services and retired Action updates. |
| T09 | Change defaults while an explicit route remains allowed. Then remove the original route, change the plugin, binding or Coordination service, or attempt a status override. Continue only with the original valid settings. Retain blocked tasks without transmitting or rerouting. |
| T10 | Race separate CLI processes on the same task. Both must return valid task state. Exercise parallel first calls, independent calls, discovery and listing during a stalled submission. Race installation, configuration and key rotation against runtime work. Check the busy diagnostic and zero work for a refused call. Verify per-task exclusion, prompt claim release after clean exit, safe takeover after a killed worker's lease expires and one upstream execution. Check a simultaneous bridge cannot resume a CLI task or vice versa. |
| T11 | Rotate the signing key and attempt foreign and unknown task access. Verify invisibility, no signing and no disclosure. Test expiry before remote work, 24-hour result retention, a later Action expiry, purge and private SQLite/WAL permissions. |

## 4. Agent and package qualification

| ID | Required test |
|---|---|
| E01 | Install a locally packed CLI in a clean environment using locked dependencies. Use a real application folder, an alternate MPAS home and a separate agent `--skills-dir`. Verify the skills directory receives only `mpas-proposer-cli/SKILL.md`, byte-identical to the packaged file. Check the `installed` line in the alternate home's `proposer/skills.jsonl`. Verify the printed skill path, preamble, commands and offline help without a harness or published bridge. |
| E02 | Run an independent upstream MCP server over stdio and HTTP with a real Credential Adapter, reference relay and Coordination Service. Exercise direct and relayed calls, each auto-authorized and approval-gated, using independent signing identities. Verify exact arguments, native results, actual side effects and one execution. |
| E03 | Repeat with two Verifiers for one application. Check denial, wrong Verifier, self-approval refusal under the independent approval policy, withheld approval, dropped response, process restart and final reconciliation. Confirm zero unauthorized calls. |
| E04 | Load `mpas-proposer-cli/SKILL.md` through the agent's configured skills directory with the MPAS home outside its search path. After an upgrade, verify the agent reads the active file and ignores the numbered backups. Walk the installed skill from discovery through an ambiguous destination, human approval and lost stdout. Verify the agent asks when necessary, uses `status` instead of duplicating work and reports tool errors and unknown outcomes accurately. |
| E05 | Run existing bridge Tasks and conventional-client compatibility tests, installer, routing, coordination, adapter, authentication and generator suites. Compare captured definitions, bindings and results with the packaged CLI. Verify no changes to application folders are required. |

From the repository root, record the results of these commands along with
the exact fixture and packed-package invocations used for E01–E04.

```sh
npm --prefix sdk/protocol run typecheck
npm --prefix sdk/protocol test
npm --prefix sdk/protocol run build
npm --prefix bridge-generator run build
npm --prefix bridge-generator test
npm --prefix bridge-generator run test:generated
npm --prefix cli run typecheck
npm --prefix cli run build
npm --prefix cli test
npm --prefix cli run test:e2e:mcp-bridge
```

The isolated packaging test uses a temporary output directory. Never publish
as part of qualification. Mark complete only with evidence for every ID and
no unresolved delivery, replay, identity or duplicate-execution failures.

## Validation record

Local working tree based on `8d8bc71`, 2026-12-18, Node v22.23.2.
The locally packed release candidate was `@oma3/mpas-cli@0.1.0-alpha.6`.
The CLI and newly generated bridges pin
published `@oma3/mpas@0.1.0-alpha.17`. The SDK source tree was tested
independently. Test services bound to loopback. The application checkout
was read-only. **Release qualification is open** pending E04.

### Builds and tests

The commands ran from the repository root with loopback access for the
service tests.

| Command | Result |
|---|---|
| `npm --prefix sdk/protocol run typecheck` | Passed |
| `npm --prefix sdk/protocol test` | 673 passed across 49 files. The independent OpenSSL 4.0.3 checks passed for Approvals, receipts, HTTP signatures and tampering. |
| `npm --prefix sdk/protocol run build` | Passed |
| `npm --prefix bridge-generator run build` | Passed |
| `npm --prefix bridge-generator test` | 88 passed across 8 files |
| `npm --prefix bridge-generator run test:generated` | A fresh installation resolved published alpha.17, loaded the generated version 2 plugin and listed all three fixture tools. |
| `npm --prefix cli run typecheck` | Passed |
| `npm --prefix cli run build` | Passed, including skill bundling |
| `npm --prefix cli test` | 748 passed with the published SDK. In a disposable copy, 752 passed after linking the local SDK as in CI. Both runs skipped the two opt-in Wivity Link cases. |
| `npm --prefix cli test -- tests/installer/proposer.test.ts tests/installer/proposer-tasks.test.ts` | 38 passed under each of `umask 077` and `umask 022`. The skill fixture explicitly sets mode `0640` before checking preservation. |
| `npm --prefix cli run test:e2e:mcp-bridge` | 8 passed, covering Tasks and conventional MCP clients |

The additional SDK test-source check,
`sdk/protocol/node_modules/.bin/tsc --project sdk/protocol/tsconfig.json --noEmit`,
reported 29 errors in test files. A separate archive of upstream main
(`a89f303`) produced byte-for-byte identical diagnostics with the same
dependencies. The SDK release typecheck covers production code and passed.

The package was built before packing. For a repeat run, use a fresh
temporary directory for `Q`. The run used an isolated copy of the CLI
dependency manifests and a populated npm cache. The application argument
is a read-only checkout. The test scripts start their own servers, create
temporary homes and stop their processes on exit.

```sh
Q=$(mktemp -d)
cp cli/package.json cli/package-lock.json cli/.npmrc "$Q/"
npm ci --prefix "$Q" --offline --ignore-scripts --no-audit --no-fund
npm --prefix cli run build
npm pack ./cli --offline --ignore-scripts --pack-destination "$Q" --cache "$Q/cache" --silent
version=$(node -p "require('./cli/package.json').version")
npm install --prefix "$Q" --no-save --no-audit --no-fund --ignore-scripts --offline "$Q/oma3-mpas-cli-$version.tgz" --cache "$Q/cache"
node cli/tests/scripts/qualify-proposer.mjs "$Q/node_modules/@oma3/mpas-cli" ../mpas-applications/applications/github
node cli/tests/scripts/proposer-budget.mjs "$Q/node_modules/@oma3/mpas-cli"
```

The local alpha.6 archive's SHA-256 was
`97ef7f96b1b8da1c98e4bc26baf8169e1a4be6f32826d65ebd11b6cebef5d0c7`.
The first script uses the installed CLI, Credential Adapters, reference
relay and Coordination Service. It also runs the generated bridge with
a separate workflow database. The second uses a recording HTTP endpoint
to control delays, approvals and invalid responses. Its results apply to
client behavior only.

### Evidence by acceptance case

The tables describe the exercised cases. They distinguish service tests,
controlled failure injection and actual upstream calls. Unexercised
variants are listed below.

| Case | Observed behavior |
|---|---|
| R01 | Two Verifiers signed separate WebSocket subscriptions and delivery polls against one relay. Only the addressed subscription woke for each submission. Poll pages and the routing audit agreed on the sole recipient. |
| R02 | The direct and relay suites rejected invalid recipient sets, changed signed bytes, wrong audiences and invalid hashes. Signed preflight failures left the nonce usable. A successful submission consumed it. Wrong senders and expiry were checked at service boundaries. |
| R03 | Direct tests covered bare and addressed requests and unserved destinations. The relay rejected bare requests. Invalid worker deliveries produced no dispatch or cursor advancement. |
| R04 | Signed tests refused impersonation and mismatched response hashes. The original response was returned on retry. Authorized response copies had independent cursors and replay. Unauthorized copies were refused. |
| R05 | A bounded held request returned 503. The later response satisfied an equivalent retry. Changing the recipient under the same key returned 409. Dropping a real response and retrying produced one upstream write. |
| R06 | Feedback alone left review empty. Explicit registration exposed the replacement to authorized threshold and override candidates with unchanged requirements. An unauthorized candidate inside a nested group blocked registration without consuming the nonce. Relay-copy permission alone gave no review rights. |
| R07 | The generated bridge signed both recipient addresses and both receiving endpoints returned 400. No delivery or execution was added. Single-recipient controls executed. Generic response copies remained available. |

| Case | Observed behavior |
|---|---|
| I01 | Temporary-home tests exercised usage failures before downloads, role checks, forbidden flags, the printed path, preamble and README guidance. A packed installation needed no harness, bridge package or upstream credentials. |
| I02 | Injected downloads covered GitHub revision selection, HTTPS and invalid inputs. Real loopback downloads, failed writes and interrupted installs exercised digests, permissions and recovery. No publisher command ran. |
| I03 | The three existing artifacts sufficed. Versions 1 and 2 with empty operations installed byte for byte and reloaded through the SDK. A valid JSON document padded beyond the SDK limit left the home and skills directory unchanged. Tests retained ungoverned tools and rejected missing files, duplicate names, changed definitions, protocol drift, incompatible profiles and inconsistent tool sets. |
| I04 | Checked unpinned commands, equivalent mixed-case pins, an executable containing a digest and ambiguous pins. Adapter tests rejected missing or inconsistent bindings before execution. |
| I05 | Tested defaults, saved overrides, editing the source routes file, clearing the override, malformed URLs and duplicate or unknown entries. Two Verifiers shared one relay and also ran on direct routes. |
| I06 | Tested application identity collisions, atomic replacement, retained tasks, same-name bridge installation in either order and separate bridge and CLI databases. |
| I07 | Named validation isolated a damaged entry. Whole-home validation reported both successes and failures. With a missing publisher snapshot, the packed CLI ran two simultaneous calls to a different application and restored the snapshot through explicit replacement. Tests also restored corrupted plugin bytes and rejected wrong identities and conflicting records. Existing installer tests covered harness, Maintainer and Verifier paths. |
| I08 | Two applications shared one active skill. A changed bundled skill refreshed offline. Reuse preserved timestamps and log bytes. Install and update records included version, UTC time and absolute path. |
| I09 | For refresh, upgrade, explicit replacement and adding a second application, each of absent, identical and different targets in another directory behaved independently. The installer ignored inaccessible historical paths and preserved siblings. |
| I10 | Reinstalling after deletion restored the active bytes, recorded another installation and created no backup. |
| I11 | Edited files were backed up byte for byte. Tests covered numbered names, the first free gap, existing backups and reports naming the selected files. |
| I12 | The macOS test passed an unresolved `/tmp` path. A directory alias retargeted during commit could not redirect installation. Tests refused links below the selected root, raced a backup and forced write, commit and log failures. SIGKILL on either side of rename exposed complete old or new bytes. The next process recovered the prior application, skill and history. Failed log appends warned without undoing the install. |

| Case | Observed behavior |
|---|---|
| D01 | Offline discovery matched all 44 names, descriptions and full tool definitions in the publisher snapshot. Keyless tests included ungoverned operations, unknown extensions and an empty surface. |
| D02 | Exact identifiers were required. Unknown tools and changed installs were rejected. Instruction-like descriptions were returned as data. |
| D03 | Tested implicit and explicit single routes, ambiguous and unknown destinations, and disallowed overrides. The packed CLI sent no Action for an unconfigured Verifier. |
| D04 | The packed CLI sent GitHub `get_file_contents` inline and Railway `list_deployments` via stdin. Each signed request reached its Verifier and upstream MCP server with the original arguments. Help retained both schemas. Malformed JSON and non-objects produced no task or request. Tests also covered duplicate keys, unsignable values, omitted arguments, nested fields, default values, external references and downstream tool errors. |
| D05 | The generated bridge and installed CLI emitted matching execution payloads and bindings. Signed direct and relayed calls used the selected Verifier. Tests verified the proposal signature, canonical hash, audience and retry identity. |
| D06 | A redirect, invalid response, wrong Verifier and corrupted A2 receipt could not produce a trusted success. The adapter refused stale bindings before upstream execution. |

| Case | Observed behavior |
|---|---|
| T01 | The database already contained task, routing and mutation data at first send. Processes killed before send, after send and before stdout left discoverable tasks. Repeated identical calls produced distinct task IDs, Action IDs and mutation keys. |
| T02 | The CLI output for signed SQLite fixtures matched the complete SDK task builder output in all nine workflow states. Checks included package digests, conditional requirements, freshness, polling hints and omission of terminal metadata. |
| T03 | Cases included success, native `isError`, policy refusal, expiry, cancellation and unknown outcome on replay. Local errors had nonzero exit status. |
| T04 | A 1.5-second response completed in `call`. Stalling any one of four remote stages returned a discoverable working task. See measured times below. |
| T05 | Separate invocations reached A3 against the recording service. The task, binding, payload and recipient stayed fixed. Replacement IDs and mutation keys changed. The controlled-clock test also compared signatures, envelope hashes and expiries. Both interruption tests registered A2 without resending A1. See [SDK workflow recovery](#sdk-workflow-recovery). |
| T06 | The preload discarded a real response after initial submission, registration and completed submission. Retries preserved the body and changed the transport signature input. Tests covered pending feedback, 503, a 120-second retry floor and unrecoverable replay. |
| T07 | Two processes competed to observe the same pending task. The service saw one poll. In a separate stalled poll, a competing process still returned local state after 10.1 seconds with no second poll. Listing, idle time and completed reads produced no extra polls. Early status respected the ten-second minimum. Failed polling left freshness unset. |
| T08 | One signed poll collected two independent approvals for different Verifiers. Only the observed task executed. A later process submitted the other task without polling again. Controlled updates for another service, an unknown ID and a retired Action had no effect. |
| T09 | Removing routes blocked both abandoned tasks until the original routes were restored. Changing Coordination blocked submission. A changed default left an authorized explicit route usable. After a 503, a due retry stopped on either a changed plugin or a changed binding. Restoring the installation allowed the original request body through. |
| T10 | Four parallel first calls created four tasks. During a stalled call, discovery, listing, status and an independent call succeeded. Installation, configuration and key rotation returned `MPAS_HOME_BUSY`. A call refused during installation created no task or HTTP request. After real lease expiry both observers returned valid state for each killed command. Each original call produced one upstream write. The generated bridge used a separate store and its tasks were absent from the CLI listing. |
| T11 | A different signing identity saw no prior tasks. A foreign ID and an unknown ID produced the same error. Tests covered pre-I/O expiry, 24-hour retention, a later signed expiry, purge and owner-only SQLite, WAL and shared-memory files. |

The recording service measured elapsed time around each child process,
including Node startup and local persistence. The shared network budget
was 45 seconds. Registration and completed submission each followed an
earlier three-second response in the same invocation.

| Condition | Wall time | Returned status |
|---|---:|---|
| Response delayed by 1.5 seconds | 1,953 ms | `completed` |
| Stalled initial Action | 45,446 ms | `working` |
| Stalled registration | 45,435 ms | `working` |
| Stalled Coordination poll | 45,302 ms | `working` |
| Stalled completed Action | 45,297 ms | `working` |

| Case | Observed behavior |
|---|---|
| E01 | The installed archive used an alternate account and a separate skills path containing spaces. The single active file matched the bundle. The path, preamble, history and offline commands were checked against the real application folder. |
| E02 | Two independent MCP server processes used stdio and Streamable HTTP. Both auto-authorized and independently approved calls succeeded over both direct and relay paths on each transport. The adapter supplied the upstream credential. The ledger and native results matched the submitted arguments. |
| E03 | Two Verifiers served one application. Ambiguity, a wrong selector, denial and self-approval produced no unauthorized call. Withheld approval stayed pending. Lost responses and restarts reconciled without duplicate execution. Including the native schema cases, bridge controls, recovery, native error and batched approvals, the final fixture recorded 14 stdio and 8 HTTP writes. |
| E04 | **Open.** Byte comparison, offline refresh, backup preservation and scripted command sequences passed. No configured agent session loaded the skill or interacted with a human reviewer. |
| E05 | The affected suites and both bridge client modes passed. The generator and packed installer agreed on unpinned, pinned, repeated equivalent and ambiguous digests. One-sided pins caused no upstream call. No application changes were needed. |

### Native argument regression fixtures

`cli/tests/fixtures/installer/proposer-native-tools.json` preserves the
names, descriptions and complete input schemas from the GitHub and Railway
`build-artifacts/tools-list.snapshot.json` files in `oma3dao/mpas-applications`
at `3c06895f96e3018b5a2273fb64f35171752f2f5f`. They include
`x-mcp-header` annotations and an `int64` format. The packed test uses
these definitions with disposable Credential Adapters and MCP servers.

A separate loopback check installed the full application folders. The
reviewed CLI exited 2 for GitHub and Railway before sending a request.
The updated archive sent one request per call with the expected application
DID, tool surface and arguments. The same check passed with Vercel
`buy_domain` and Cloudflare `pages_deployments_get`, whose schemas include
`email` and `uuid` formats. No live provider operation was performed.

### CLI alpha.6 release rehearsal

The [release guide](../../../cli/RELEASING.md) build and test commands
passed in a separate copy of the working tree with a clean offline
`npm ci`. Its 244-file archive matched the first build byte for byte.
Both a temporary global install and `npx` ran the packed CLI. In disposable
homes, Proposer and Verifier installations from the public Railway folder
reported the same plugin artifact DID. The active Proposer skill matched
the source, `apps` listed Railway and the Verifier saved a draft.

All 11 shell blocks passed Bash syntax checks. With simulated registry
and Git responses, verification handled a temporary 404, delayed tags,
timeout, a digest mismatch, an empty shell, session restoration and
local or remote tags. Conflicting commits and tag messages blocked the
push. No publication, Git tag or hosted CI result is claimed. Build and
verify the release again from the reviewed main commit.

### SDK workflow recovery

The CLI and bridge recovery tests passed without the two Proposer store
overrides. Alpha.17 replaces a pending Action atomically from
`awaitingVerifierResult`. In T05 the CLI kept the task ID, registered a
fresh Action and preserved the nested approval requirements, override
Signer and expected review artifact. The SDK's `readApprovalRequirements`
rejected an impossible nested threshold before any Coordination request.

The packed CLI test killed the process with `SIGKILL` at the start of
`replaceAction`. SQLite still held A1 in `created` with the matching
`additionalApprovalsRequired` response. After the claim expired, a new
`status` process sent exactly one registration for A2 on the same task.
The relay saw no second A1 submission and the upstream ledger showed no
new write. The installer test separately interrupted the SQLite save path
immediately after commit on a `pending` recheck. The next invocation
registered A2 even though the test Verifier would have accepted a resend.

Both regressions failed in disposable copies with only the saved-response
check removed from `WorkflowTransport.submitActionRequest`. The packed
copy sent an extra `DeliveryEnvelope` before registration. The installer
test saw a third Verifier request in place of registration.

A separate local probe used published alpha.17's `BridgeWorkflowEngine`,
the bridge SQLite store and recording endpoints. After reopening the store
with a new worker past claim expiry, `advanceTask` resubmitted A1 from
both `created` and `awaitingVerifierResult` despite the saved feedback.
Keep the CLI check until the shared SDK resumes replacement directly and
both regressions pass against that published version without the check.

After a lost initial response, both `REPLAY_DETECTED` and
`ACTION_ID_HASH_MISMATCH` produced `RESULT_UNAVAILABLE` with an uncertain
outcome. Ordinary policy refusals stayed definitive. Existing bridge
installations need their own dependency update to receive these fixes.

### Limits and integration work

- The agent exercise needs a disposable configured skills directory
  outside the MPAS home. In a fresh session after upgrading, check which
  file the agent loads. Give it an ambiguous request, select a Verifier,
  withhold and then grant independent human approval, interrupt stdout
  and inspect the transcript and upstream ledger. Check that it resumes
  the same task and distinguishes tool errors from uncertain outcomes.
  No E04 invocation or human acceptance is claimed.
- The isolated installer tests use injected HTTPS and GitHub responses.
  The packed qualification scripts used loopback. The separate release
  rehearsal downloaded the public Railway files. The nine-state comparison is a local
  rendering test using durable records. The process and service tests
  above provide separate evidence for live transitions and retries.
- The SDK loads plugins by path. The CLI writes the downloaded bytes to a
  private file for validation and removes it afterward.
- The SDK HTTP clients still follow redirects. Signed requests use the CLI
  transport to refuse redirects and enforce one shared 45-second deadline.
- The tested tree includes the home-resolution changes from PR #132.
  The account, installer, adapter and relay worker suites passed together.
