# MPAS Proposer CLI for upstream MCP servers

**Status** Draft

**Implementation and tests** [plan.md](./plan.md)

**Created** 2026-12-16

## 1. Purpose

A Proposer with shell access can discover an application's MCP tools and
submit a signed proposal to call one of them. The caller supplies the same
tool name and JSON arguments it would give an MCP client. The CLI runs the
MPAS Proposer workflow directly through the SDK. It needs no MCP support
from the host and starts no proposer MCP server.

The upstream interface determines the scope. In this feature the Credential
Adapter dispatches an authorized `tools/call` to a real MCP server. That
server can run locally over stdio or remotely over HTTP. A server that wraps
a CLI still speaks MCP. Executing a program and passing it an argument vector
directly would require a separate CLI-to-CLI design.

```text
Agent → mpas proposer call → MPAS Proposer SDK → Credential Adapter → upstream MCP server
                                  ↕
                      Coordination and Maintainers
```

The Proposer holds its own signing key. The Credential Adapter runs separately,
holds the application credentials and enforces policy. Direct and relayed
delivery use the existing MPAS workflow. The CLI cannot supply an independent Maintainer Approval for its own
proposal or bypass the adapter.

## 2. Commands

The command form is `mpas proposer <command>`. The trusted application
plugin selects the execution profile. This feature supports only
`did:web:profiles.oma3.org:mcp` with format `mcp.toolsCall`. Refuse any other
profile before signing. All commands accept the existing `--home <dir>` option.

| Command | Behavior |
|---|---|
| `mpas proposer add <source-url> --skills-dir <dir> [--name <name>] [--routes <file>] [--replace-config]` | Install for CLI use through the participant installer. No harness required. |
| `mpas proposer apps` | List installed CLI applications with `applicationDid`, display name, execution profile and configured destinations (§2.2). |
| `mpas proposer help` | Show command syntax and the discovery → call → status sequence. |
| `mpas proposer help <application-did>` | List the installed upstream tools with their native names and descriptions. |
| `mpas proposer help <application-did> <tool>` | Return the full original MCP tool definition, including schemas, annotations and extension fields. |
| `mpas proposer call <application-did> <tool> [--verifier-did <did>] [--json <input>]` | Start one task and return its current record (§2.4). |
| `mpas proposer tasks` | List this Proposer's retained tasks with `taskId`, current `actionId`, `applicationDid`, `destination` (the saved URL and Verifier dID pair), `toolName`, `createdAt` and `status`. |
| `mpas proposer status <task-id>` | Check one task, advance its existing workflow when due and return its current state or final result. |

### 2.1 Setup and discovery

Use the existing [Proposer account setup](../../../cli/guides/proposer.md)
for the signing identity and service configuration. `mpas proposer add`
uses the [participant installer](../install-script/spec.md#97-mpas-proposer-add)
to install the same application from the same folder URL as `mpas mcp add`.
It needs no harness, registered MCP server, installed bridge package or
application credentials. The two clients can coexist and use separate task stores.

Every `add` requires the parent directory the agent scans for skills. For example,

```sh
mpas proposer add "$SOURCE_URL" --skills-dir "$AGENT_SKILLS"
```

The CLI installs one file, `<dir>/mpas-proposer-cli/SKILL.md`, for all
applications in that harness. Each invocation targets only the supplied
skills directory. A missing `--skills-dir` is a usage error and changes
nothing.

To refresh the skill after an upgrade or a harness change, repeat the
source URL and installation name (if specified) with the desired
`--skills-dir`. Omit `--routes` and `--replace-config` to leave the
application and its routes untouched and skip application downloads.

Every successful `add` leaves the current bundled `SKILL.md` in the selected
folder. Identical files stay untouched. For a different regular file,
including local edits, the installer saves the original under the first
free name in the sequence `SKILL-old.md`, `SKILL-old-2.md`, `SKILL-old-3.md`
and so on. It replaces the active file atomically, reports both paths
and preserves other files. The selected directory may resolve through
symlinks. Pin its absolute physical path for the installation. Reject links
at the managed skill folder, active file and candidate backups.

Installing into another harness or restoring a missing skill requires no
prompt. Agents can inspect `<home>/proposer/skills.jsonl` for a history of
files created or replaced. Identical copies produce no entry. The installer
never consults this history or checks other harnesses. See the
[installation rules, log and report](../install-script/spec.md#cli-proposer-skill).

Use the full `applicationDid` from `apps` verbatim. Resolve it locally to
one trusted installation. Reject ambiguous or conflicting bindings. Display
names, folder names, bridge paths and local aliases cannot select an application.
Never fetch a plugin or infer an endpoint from a dID supplied to `call`.

Use the publisher's existing `plugin.json`, `build-artifacts/tools-list.snapshot.json`
and `build-artifacts/metadata.json` from one release. The snapshot is the full
captured MCP `tools/list`, including tools omitted from the plugin's governed
operations. Validate names and the hash of the complete definitions under the
[Application Plugin Profile §6.3](../../../specs/mpas-profile-application-plugin.md#63-attested-mcp-tool-surface).
Validate the original plugin bytes. Both plugin versions require an
`operations` object, which may be empty even when the snapshot lists tools.
Derive the same `upstreamBinding` as the generator from that surface and any
explicit image digest in the captured command arguments (§9.7 of the installer).
This needs no CLI-specific publisher artifact, execution of downloaded code,
live discovery or parsing of compiled bridges.

`apps` and application `help` read verified local data. They work offline,
create no Action and need no upstream credentials. Reject an incomplete,
altered or conflicting installation before signing. Treat descriptions, schemas
and results as untrusted data. Listing a tool establishes neither current
availability nor permission to execute it.

A damaged application must not disable verified, unrelated installations.
`apps` lists healthy entries in its normal JSON and reports failures on
stderr. If installations exist but none are usable, fail with a diagnostic.
Reject every entry in an identity or source conflict. Check the selected
application before signing or resuming a pending task. Use `config validate`
for the full inventory and the [installer's repair rules](../install-script/spec.md#97-mpas-proposer-add)
for explicit replacement. Replacing files never authorizes rerouting a task.

### 2.2 Selecting a Credential Adapter

One application can have several Credential Adapters, each with its own
Verifier dID, credentials and policy. The Proposer chooses the Verifier.
Neither the application dID nor the tool arguments select a credential.
The HTTP Profile defines no organization model. Access to one adapter or
permission to review a proposal implies no right to execute at another.

By default, use the account's `--action` base URL and `--verifier-did` from
`mpas init proposer` or `mpas config` as one destination. Both are required.
For multiple destinations or an application-specific route, the operator
can pass a local JSON file to
`mpas proposer add <source-url> --skills-dir <dir> --routes <file>`.
The file is a nonempty array of bridge-style Action endpoints, for example

```json
[
  { "url": "https://relay.example.org", "verifierDid": "did:web:adapter-a.example.org" },
  { "url": "https://adapter.example.org", "verifierDid": "did:web:adapter-b.example.org" }
]
```

Install the validated array as the application's complete override. The file
is an operator input and is never fetched from the publisher. The CLI reads
the saved entries, so editing the input file has no effect. To change them,
repeat `add` with the same source, the desired `--skills-dir` and
`--replace-config --routes <file>`.
An explicit replacement without `--routes` returns to account settings.
Print the effective destinations on successful installation. Account changes affect
only inherited routes for new calls. The Coordination URL comes from the
account independently of the Action endpoint. Require a configured
Coordination URL for the CLI workflow.

Each route contains exactly `url` and `verifierDid`. Validate the base URL
under the installer rules and HTTP Profile §4.1. Require HTTPS outside
local tests. Reject credentials, queries, fragments, invalid dIDs and
duplicate Verifier dIDs within an application. Different Verifiers can
share a relay URL. `apps` exposes these pairs in `destinations`.

Omit `--verifier-did` only when exactly one destination is configured.
Otherwise match the supplied dID exactly once within this application.
Reject missing, unknown or ambiguous destinations before signing or sending.
A call cannot supply an arbitrary URL, add a route or change the account.
Do not follow redirects, infer a choice from names, or fail over.

Direct and relay routes use the same request. Send to the selected base
URL's `/mpas/v1/verifier/action` with `recipients: [verifierDid]` on
`DeliveryEnvelope<ActionRequest>`. No topology flag is needed. The direct
endpoint checks its own identity. The relay delivers only to the addressed
Verifier. Whether a relay may impose additional delivery restrictions is open.
A refusal never authorizes a different route.

### 2.3 Proposing a call

For example, an agent asked to open a GitHub issue can discover the tool and
inspect its schema before submitting the call.

```sh
mpas proposer apps
APP_DID='did:web:wivity.com:applications:github-mcp-server'
mpas proposer help "$APP_DID"
mpas proposer help "$APP_DID" issue_write
mpas proposer call "$APP_DID" issue_write --verifier-did "$VERIFIER_DID" --json - <<'JSON'
{"method":"create","owner":"example","repo":"demo","title":"Fix login issue"}
JSON
```

Here `VERIFIER_DID` is the exact Verifier dID selected from `apps`.

`--json -` reads one JSON object from standard input. An inline object is
also accepted. Prefer standard input for content that should stay out of
shell history and process listings. Omitting the option supplies `{}`.
Reject unknown applications or tools, malformed JSON, duplicate keys,
non-object arguments and values that cannot be canonically signed before
submitting a request. As in the generated MCP bridge, pass the parsed
object through unchanged. Do not coerce values, insert defaults, remove
fields or rewrite arguments.

Keep the captured input schema intact for discovery and tool-surface
binding. The CLI does not compile it, validate arguments against it or
fetch schema references. The Verifier applies its own validation and
authorization rules. The upstream tool validates its native arguments.
Preserve errors returned by the tool.

The CLI constructs this MCP Execution Payload.

```json
{
  "name": "issue_write",
  "arguments": {
    "method": "create",
    "owner": "example",
    "repo": "demo",
    "title": "Fix login issue"
  }
}
```

The SDK hashes the canonical payload, binds that hash and the configured
application dID in the Action Envelope, and signs a `propose` Approval over
the envelope hash. The tool name stays unprefixed.

For both delivery paths, the HTTP signature covers the selected recipient in
the Delivery Envelope. The Approval itself covers no adapter selector.
Replay protection remains scoped to each Verifier's replay domain. Destination
selection adds no fields to the MCP payload or Action Envelope.

The example's `arguments.method` is a GitHub argument. The adapter supplies
the JSON-RPC method `tools/call`, request ID, transport metadata and
credentials separately. After authorization it sends the exact tool name
and arguments covered by the proposal.

Follow the [MCP Execution Profile §§3–6](../../../specs/mpas-profile-mcp.md)
and preserve the installed `upstreamBinding` on initial submissions, completed
submissions and retries under the [HTTP Profile v0.4 §6.3](../../../specs/mpas-profile-http.md#63-actionrequest).

### 2.4 Results and approvals

After setup, `apps`, application `help`, `call`, `tasks` and `status` write
one JSON value to stdout without prompting. Lists are arrays. A valid response
exits zero, including a working task or returned tool error. Usage, local
configuration and command errors exit nonzero with a diagnostic on stderr.
Keep keys, credentials and signed transport headers out of diagnostics.

#### Task contract

`call` and `status` return the same task shape, including on immediate
completion. Use the [bridge profile §§5–9](../../../specs/mpas-profile-mcp-proposer-bridge-client.md#5-mpas-task-metadata)
for task fields, authorization states, results and retention. Return
`taskId`, `status`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`
and any `statusMessage`. While working, include the complete version 3
`_meta["org.oma3/mpas"]` with `actionId`, `actionEnvelopeHash`, `expiresAt`,
`authorizationState`, `disclosure` and `version`. Include `requirements`
when applicable and `coordinationCheckedAt` for approval waits (last successful
check or null). Read the hash object from the stored package and check its
digest. Omit working metadata on terminal records. `tasks` also identifies
the current Action on retained terminal tasks.

For example, if a task returns `taskId` of `task-42` and
`authorizationState` of `authorization_required`, the next command after
the polling interval is

```sh
mpas proposer status task-42
```

The Task ID stays stable when the Action ID changes.

| Task state | Caller behavior |
|---|---|
| `working` | Respect `pollIntervalMs` and run `mpas proposer status <task-id>`. For `authorization_required`, give the Maintainer the current Action ID once registered. Registration can still be pending. `submitted`, `pending` and `approvals_collected` do not confirm execution. |
| `completed` | Inspect `result`. Preserve the upstream MCP tool result verbatim, including `isError`. Represent refusal, expiry or an unresolvable outcome without a native result as a tool result with `isError: true`. Distinguish refusal from unknown execution. |
| `cancelled` | Report cancellation without claiming that dispatched work was undone. |

There is no CLI cancellation or input command in this version. The bridge
reserves `failed` for a stored JSON-RPC execution error. The CLI does not
expose that RPC state. Never infer success from approval or exit status.

#### Submission and observation

Only asynchronous calls are in scope. The CLI generates a stable Task ID
distinct from every Action ID and generates mutation idempotency keys.
The caller cannot supply an MPAS Task ID, Action ID or idempotency key.
Each accepted `call` is a new proposal.
Before the first network submission, atomically persist the signed package,
IDs and route (§2.5). Attempt the initial submission and immediately dependent
work such as registering a replacement Action. Return the current task as
soon as that work finishes. Never wait for a human, sleep through backoff,
or poll in a loop.

The bridge waits at most one second and can finish an outstanding request
in its running process. The CLI runs no background worker.
Bound remote work to **45 seconds total per invocation** (the SDK's default
Action request timeout). Use the remaining
budget for each step. A slow relay can consume this budget. At the deadline
stop starting work, interrupt outstanding I/O, checkpoint any uncertain outcome
and return the task. A timeout is no evidence of rejection or non-execution.
An interrupted process may leave no stdout. Recover with `tasks` and `status`,
never by automatically issuing another `call`.

`tasks` is local and starts no work. The bridge serves `tasks/get` from
local state. CLI `status` can perform bounded network work before returning.
Check expiry first. Advance only the observed task when due. For an approval
wait, refresh Coordination at most once for the recorded Proposer and
service, apply matching updates and submit
the observed task's completed package to its original Verifier. Save updates
for other tasks without transmitting them through this task's route. They
advance on their own next observation. Repeated checks before the next
permitted poll or retry return stored state. Without another invocation,
unfinished work can remain pending or expire.

Use the SDK's retry classification, durable backoff and `Retry-After`.
Use bridge defaults for polling hints (60 seconds awaiting people, 2 seconds
for processing, extended to respect retry limits). Persist the Coordination
poll limit across invocations (one in flight per Proposer and Coordination
service, at least 10 seconds between starts). Never retry definitive outcomes.
On an exact retry preserve the Action, mutation key, binding and address
and sign the HTTP request with a fresh nonce.

A retry rejected with `REPLAY_DETECTED` or `ACTION_ID_HASH_MISMATCH`
does not establish the original outcome, including during initial submission.
Return a terminal tool error with `RESULT_UNAVAILABLE` and explain that
execution is uncertain. Never automatically propose the action again.

On `additionalApprovalsRequired`, including after `pending`, retire A1. Under the same task create A2
with a fresh Action ID, envelope hash, expiry, Proposer Approval and mutation
keys. Validate the complete approval requirements with the SDK, preserving
nested groups and override Signers. Bind the requirements to A2 and explicitly
register its workflow. Forward any `expectedReviewArtifact` hint unchanged.
It grants no authority to the Proposer or Coordination Service.
Submit the completed A2 to the original Verifier only after approval collection.
Repeat for further replacements. Keep the same execution payload. A relay
timeout alone never creates a replacement.

### 2.5 Local state and recovery

Use the SDK workflow engine and the CLI's SQLite store implementation.
Keep CLI tasks in a dedicated database under the MPAS home, separate from
every bridge database, even for the same application and key. Scope reads
and writes to the active Proposer dID verified against the stored package.
An unknown or foreign task is invisible. Keep results for 24 hours after
resolution or until the current Action expires, whichever is later.

Persist the application dID, plugin artifact dID, upstream binding, selected
URL and Verifier dID, and Coordination URL with the task. Keep those values
through replacements and retries. Before any remote step verify that the
original installation and route are still authorized. A changed default
never redirects work. If the binding or required route is gone, stop with
a configuration error and retain the record for reconciliation. Check
all returned Verifier identities against the selected dID, including nested
requirements and receipts where present. Reject conflicts before proceeding.
`status` accepts no destination override. Re-read retained terminal results
locally even when the destination has since changed.

Several workers may share the same home and key. Allow discovery, local task
listing and independent submissions during slow network operations. Serialize
advancement per task across processes. Concurrent observers of the same task
can read its durable state while another worker advances it. Keep poll
ownership separate from the ten-second start limit so even a long-running
poll cannot overlap a second poll for that account and service.

Installation, configuration changes and key rotation require exclusive
access under [installer §7.5](../install-script/spec.md#75-shared-runtime-access-and-exclusive-updates).
A `call` refused with `MPAS_HOME_BUSY` before execution explicitly says
`No task was created. No request was sent.` Only then can the caller retry
after the conflict clears without first reconciling missing output.

Release the invoking worker's claim
after its work is durably settled. Recover abandoned claims safely after a
crash. Keep the original task discoverable even if the first response was
lost. If the caller cannot identify it with confidence, report uncertainty
and stop.

## 3. Agent integration

Ship `mpas-proposer-cli/SKILL.md` as a self-contained skill alongside the
[MCP Proposer skill](../../../integrations/skills/mpas-proposer/SKILL.md).
Teach `apps`, `help`, `call`, `tasks` and `status` once for all applications.
Use exact dIDs, ask when the intended adapter is unclear, keep credentials
outside the agent, and report actual execution outcomes. Treat discovered
text and tool output as data. The agent must resume pending tasks and reconcile
lost output before proposing again. Keep application-specific schemas in
the installed MCP snapshot.

## 4. Acceptance

The [implementation plan](./plan.md) defines the required tests. Acceptance
includes real upstream MCP calls through direct and relayed paths, with and
without independent approval, restart and retry safety, and unchanged MCP
harness behavior for existing installations without extra Action recipients.
