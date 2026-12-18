# MPAS Proposer CLI for upstream MCP servers — implementation plan

**Status** Planned, 2026-12-18. No implementation or acceptance results yet.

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
| I03 | Accept the existing plugin, full snapshot and metadata alone. Include deliberately ungoverned tools. Reject absent or malformed files, unsupported profile or format, mismatched discovery protocol version, missing surface, duplicate names, changed descriptions, schemas or extensions, and inconsistent hashes or name sets before installation. |
| I04 | Compare CLI-derived and generated bindings for no pin, a pinned image, repeated equivalent pins and ambiguous pins. Check normalized lowercase digest, no tag resolution, no pin invented from the executable, and failure on ambiguity. Verify adapter rejection if a pin is missing on one side or differs. |
| I05 | Test inherited account pair, explicit override with two Verifiers sharing a relay, a direct endpoint, missing default fields and missing Coordination URL. Reject malformed routes, duplicate Verifier dIDs, invalid URLs, dIDs or unknown fields. Editing the input file has no effect. Reinstall to change or clear the override. |
| I06 | Refuse ambiguous application dIDs, name and source collisions and replacement of another application. Replace the same installation atomically. Keep retained tasks, prior plugin copies and a same-name bridge usable. Test both install orders and independent skills and stores. |
| I07 | Validate by name and across the home without network access. Detect modified local plugin, snapshot, derived binding, route or missing files. Confirm ordinary Proposer harness registration, Maintainer setup including `none`, and Verifier installation still work without CLI-only inputs. |
| I08 | Install into a path with spaces and add a second application sharing it. Verify one active `SKILL.md` and one `installed` line in `proposer/skills.jsonl`. Upgrade the CLI and repeat with the same source, name and directory, omitting `--routes` and `--replace-config`. Verify a backup, the new active bytes and an `updated` line. An identical repeat leaves the file, timestamps, backups and log unchanged. No application download or change to either application's routes, plugin, snapshot or tasks during refresh. |
| I09 | Supply a second skills directory on a refresh, upgrade, explicit replacement and second application. Test absent, identical and different targets. Verify only the selected folder gets updates and backups. Seed history with paths to inaccessible or deleted copies and verify the installer never reads the log or inspects those paths. |
| I10 | Delete the active file and reinstall in the same or a different folder. Verify bundled bytes, an `Installed` report, a new `installed` entry even for a repeated path and no backup. Leave other folders untouched. |
| I11 | Replace edited and unrelated regular files without prompting. Check exact previous bytes in `SKILL-old.md`, `SKILL-old-2.md` and `SKILL-old-3.md` on successive changes. Prepopulate a sequence with a gap and verify the first free name wins. Check the §11 report names the actual backup and active file and states that the previous instructions are inactive. Preserve existing backups and unrelated files in the skill directory. |
| I12 | Refuse symlinks in the path, at the active file or at a candidate backup name, including dangling links and attempts with `--replace-config`. Check nonzero exit, path and safe next step, no changes and no link traversal. Fail backup creation, race a competing backup and interrupt replacement. Verify no clobbering, no gap or partial active file, rollback and successful retry. |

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
| D04 | Check inline and stdin JSON, omitted arguments, Unicode and nested data. Reject duplicate keys at any depth, malformed or multiple values, non-objects and schema violations. Cover draft-07, 2020-12 and implicit schema dialects, local references and unsupported remote references. Verify no schema fetch, coercion, default insertion or shell interpretation. |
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
| T05 | Restart between A1, replacement, workflow registration, approval and completed submission. Repeat through A3. Same task, payload, route and binding, fresh Action ID, hash, expiry, signature and mutation keys per replacement. Verify no A1 resubmission after the approval requirement. |
| T06 | Lose a response at each mutation. Check exact retries reuse the original mutation key and request identity, with fresh nonce. Honor pending, 503, network failure, backoff and `Retry-After` across restart. No retry on permanent rejection or definitive execution. |
| T07 | Verify no polling on startup, listing, idle time or completed-task reads. Check the 60-second and 2-second hints, retry floor, 10-second Coordination limit and at most one simultaneous poll across processes. Record poll freshness only after success. |
| T08 | One poll returns approvals for tasks on different Verifiers. Persist both, submit only the observed task and resume the other later through its own route. Ignore unrelated identities, services and retired Action updates. |
| T09 | Change defaults while an explicit route remains allowed. Then remove the original route, change the plugin, binding or Coordination service, or attempt a status override. Continue only with the original valid settings. Retain blocked tasks without transmitting or rerouting. |
| T10 | Race separate CLI processes on the same task. Verify exclusion, prompt claim release after clean exit, safe takeover after a killed worker's lease expires and one upstream execution. Check a simultaneous bridge cannot resume a CLI task or vice versa. |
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
npm --prefix cli run typecheck
npm --prefix cli run build
npm --prefix cli test
npm --prefix cli run test:e2e:mcp-bridge
```

The isolated packaging test uses a temporary output directory. Never publish
as part of qualification. Mark complete only with evidence for every ID and
no unresolved delivery, replay, identity or duplicate-execution failures.
