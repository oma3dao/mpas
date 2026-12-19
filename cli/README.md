# @oma3/mpas-cli

## Unreleased: plugin review and approvals update

Invalid maintainer Approvals are ignored and reported instead of rejecting the whole Action Package. **An Action previously rejected can now execute when the remaining verified Approvals satisfy policy.** Proposer verification failures, malformed bundles, and verified decision conflicts retain their existing failure behavior. Monitoring must read `ignoredApprovals` on every response, including execution, rather than relying only on rejection codes.

Approvals may sign `reviewArtifact`. The adapter compares it with its verified loaded plugin artifact and supplies the unsigned `expectedReviewArtifact` hint. Generic approvals remain supported. Complete authorization requirements preserve nested choices and already-satisfied branches, with limits of four array levels and 32 thresholds. The fresh-Action-ID lifecycle is unchanged.

The CLI and newly generated bridges use published SDK alpha.17. Both plugin versions accept an empty `operations` object. A pending Action can transition to approval collection under the same task. A replay rejection after a lost response reports `RESULT_UNAVAILABLE` because the original execution outcome is uncertain.

Upgrade verifiers before signers emit `reviewArtifact`, and upgrade all requirement readers before deploying nested policies. The separate coordination server and maintainer applications are not included in this implementation.

Adapter startup records the accepted governed set in `accepted-plugins/` alongside its dispatch journal, outside the configuration directory. Status, validation, and dry-run commands do not update it. A failed history write produces a warning; it does not prevent startup. The acceptance prompt shows additions/removals, with the full governed set under D.

The reference `mpas` command: participant account setup, plus the local MPAS (Multi-Party Action Security) services — Credential Adapter daemon, Coordination Service, and Signer Server.

MPAS is a protocol for multi-party approval of AI agent actions. Instead of giving agents direct access to privileged APIs (GitHub, cloud providers, databases), MPAS routes actions through a Credential Adapter that enforces policy-based approval workflows before execution.

Credential Adapter operators should start with the
[Credential Adapter operator guide](guides/credential-adapter.md), which
covers the adapter trust boundary, commands, and managed OAuth status.
Proposers and maintainers should start with their respective guides:
[proposer setup guide](guides/proposer.md) and
[maintainer setup guide](guides/maintainer.md).

## Install and set up

Install the `mpas` command:

```sh
npm install -g @oma3/mpas-cli@alpha
mpas --help
```

Before the first `@oma3/mpas-cli` release, build it from this folder instead:
`npm ci && npm run build && npm link`.

Each participant has their own account: one MPAS home selected by `--home <dir>`,
then `MPAS_HOME`, then `~/.mpas`, with one signing key. Every command works without a terminal,
for example when an agent runs it, as long as the flags are given; `local`
stands for the loopback default URL. Prompts appear only on a terminal.

### Upgrading an existing custom-home installation

Account paths now consistently use `--home`, then `MPAS_HOME`, then `~/.mpas`.
Empty home selections and repeated `--home` flags are rejected. Path-specific
flags and environment overrides still take precedence over account defaults.
Earlier runtime commands could use `~/.mpas` even when the installer or service
used a custom home. Do not assume all existing state is in one directory.

Before upgrading:

1. Record the running service's command, environment and working directory,
   including path overrides. Resolve relative paths against that working
   directory. Inspect both the custom home and the old `~/.mpas` locations;
   use the service configuration to identify the files actually in use, not
   simply the newest-looking directory.
2. Let pending work finish, stop the adapter and related processes, and back up
   the existing signing key, deployment/bridge/signer configs, credentials
   (including OAuth sessions), dispatch journal and relay state with their
   permissions intact. Do not expose credential or key contents in logs.
3. Keep using those exact files after upgrading. For an existing Verifier,
   explicitly pin the original dispatch journal and relay state in its service
   command or environment. For example (replace every path with your recorded
   absolute path, and retain the existing relay URL and other service options):

   ```sh
   mpas adapter start --home '/srv/mpas/custom account' \
     --config-dir '/srv/mpas/existing config' \
     --credential-dir '/srv/mpas/existing credentials' \
     --adapter-key '/srv/mpas/existing keys/adapter.json' \
     --journal-path '/srv/mpas/existing journal/dispatch-ledger.jsonl' \
     --verifier-relay-url 'https://your-relay.example' \
     --verifier-relay-state '/srv/mpas/existing journal/verifier-relay.json'
   ```

   The equivalent overrides are `MPAS_CONFIG_DIR`, `MPAS_CREDENTIAL_DIR`,
   `MPAS_ADAPTER_KEY`, `MPAS_JOURNAL_PATH`, and `MPAS_VERIFIER_RELAY_STATE`.
   The old `MPAS_VERIFIER_COORDINATION_STATE` and
   `--verifier-coordination-state` remain aliases. Use the actual legacy
   `verifier-coordination.json` path if that is the file in use. Direct-mode
   adapters omit the relay URL/state options. Existing installations that use
   `keys/adapter.json` must retain an explicit key override; the account default
   is now `keys/signing-key.json`.
4. Verify the service starts with the intended key, credentials, original
   dispatch ledger and relay state before accepting new work. Retain the
   backups and old paths until the upgrade is verified. Do not test preservation
   by resubmitting a real side-effecting Action.

**Do not start an existing Verifier with an empty dispatch ledger.** The ledger
is its durable replay protection: a previously dispatched Action is rejected as
`REPLAY_DETECTED` with the original journal but appears `absent` in a new one.
If still otherwise valid, it could execute again. Relay cursor/response-retry
state must also be preserved, but it does not replace the dispatch ledger.
There is no automatic migration or merging of account directories; explicit
path overrides let you preserve existing state in place.

### Proposer

#### Shell access to upstream MCP tools

Use a build that includes `mpas proposer help`. Choose a trusted application
folder and the parent directory your agent scans for skills. An immutable
release URL is preferable. A matching surface hash checks consistency, while
publisher trust remains an operator decision.

```sh
mpas init proposer --coordination "$COORDINATION_URL" --action "$ACTION_URL" --verifier-did "$VERIFIER_DID"
mpas proposer add "$SOURCE_URL" --skills-dir "$AGENT_SKILLS"
mpas proposer apps
mpas proposer help "$APP_DID"
mpas proposer help "$APP_DID" "$TOOL"
mpas proposer call "$APP_DID" "$TOOL" --verifier-did "$VERIFIER_DID" --json - < arguments.json
mpas proposer tasks
mpas proposer status "$TASK_ID"
```

Use the exact application DID, native tool name and destination shown by
discovery. With multiple destinations, ask the user which Verifier to use.
The Credential Adapter handles authorization, credentials and upstream MCP
execution. The CLI runs without an MCP harness or a Proposer server.

Use the input schema in `help` to prepare the tool arguments. The CLI
accepts one JSON object and forwards it unchanged, just like the generated
MCP bridge. Omitting `--json` supplies `{}`. The CLI does not validate
arguments against the captured schema or fill in defaults. The Verifier
and upstream tool apply their own checks.

Every accepted call creates a new task. Keep its ID, respect `pollIntervalMs` and run
`status` to advance it. After lost output, find the task with `tasks`. If the
match is uncertain, stop. A completed task can contain a tool error or an
unknown outcome. Inspect `result` and `isError` before reporting success.

For an application-specific destination list, add `--routes <file>` to the
first installation. The file is a nonempty JSON array of objects containing
only `url` and `verifierDid`, with one entry per Verifier. Use HTTPS outside
loopback. Use `--replace-config` to install new settings, omitting `--routes`
to return to the account default. Existing tasks retain their original route.

Repeat the same source and name with `--skills-dir` alone to refresh the
single active `mpas-proposer-cli/SKILL.md` offline. Replacements save the
previous bytes as `SKILL-old.md`, then `SKILL-old-2.md` and so on.
The selected directory may resolve through symlinks. The installer reports
the physical path and refuses links inside it at the managed skill folder,
active file and backup names. Append `--home <dir>` to each command when
using an alternate account.

Workers sharing a key can discover tools, list tasks and advance independent
tasks concurrently. A second observer of a busy task gets its saved state.
Wait for active workers to finish before installing, changing settings or
rotating keys. On `MPAS_HOME_BUSY`, retry a refused call only if it reports
`No task was created`. For lost output, reconcile using `tasks` first.

If `apps` reports a damaged installation on stderr, its JSON still lists
healthy applications. Use `mpas config validate <name>` to check one, or
omit the name to check all. To restore damaged files, rerun `mpas proposer
add` with the original URL and name, `--skills-dir`, `--replace-config` and
the intended `--routes` file if applicable. Omitting routes selects the
account default. If the install record itself cannot establish identity,
restore it from a trusted backup before replacing files.

#### MCP harness registration

```sh
mpas init proposer --coordination <url> --action <url>
mpas config --verifier-did <verifier did>
mpas mcp add <url> --harness <claude-code|claude-desktop|codex|cursor|hermes|openclaw>
```

`init` prints your DID; send it to the Verifier's operator. `mpas mcp add`
downloads and verifies the application's plugin, writes the bridge config,
registers `<name>-mpas` in the harness, installs the `mpas-proposer` skill where
the harness has a skills folder, and prints the role preamble to paste into the
harness's instruction file. It never edits an instruction file.

### Maintainer

```sh
mpas init maintainer --coordination <url> --harness <name>
```

`init` registers the signer server `mpas-coordination` in the harness. With
`--harness none`, a person reviews from the terminal with `mpas action review`;
`mpas mcp add --harness <name>` registers the signer later.

### Verifier (Credential Adapter operator)

```sh
mpas init verifier --action <url> [--mode direct|relay]
mpas mcp add <url>
mpas signer add --app <name> --proposer <did>
mpas signer add --app <name> --maintainer <did> --label <name>
mpas config validate <name>
```

`--mode direct` means Proposers submit to this adapter at the Action URL;
`--mode relay` means the adapter polls a relay there. Without a mode, the
printed instructions show both `mpas adapter start` commands. `mpas mcp add` downloads
and verifies the application's plugin and deployment config template, and
writes a draft under `config/drafts/`. Follow the
application's README for upstream setup such as credentials or OAuth. When a
server gives you a client ID, it goes in a `client` block in the deployment
config; see
[If the server gives you a client ID](guides/credential-adapter.md#if-the-server-gives-you-a-client-id).
`mpas signer list` shows each signer group and any placeholders left, and
`mpas signer remove` takes a DID out. When `mpas config validate` passes, move
the draft into `config/` and run the `mpas adapter start` command that
`mcp add` printed. Thresholds and approval rules are still edited by hand; see
oma3dao/mpas#6.

### Changing settings and keys

- `mpas config` shows the saved settings. `--coordination`, `--action`, and
  `--verifier-did` change them and rewrite the configs that use them.
- `mpas key rotate` replaces the signing key immediately and keeps the old
  file. Running bridges, signer servers, and adapters keep the key they loaded,
  so let pending work finish and stop them first, rotate, then start them again;
  the command prints these steps for the account's roles. To avoid a gap,
  create the key first with `mpas key generate`, register its DID with each
  Verifier and the coordination operator, then run
  `mpas key rotate --use-key <file>`.
- Changing a URL or mode with `mpas config` takes effect when the processes
  that read it restart; the command says which ones.
- A manual setup keeps its DID with `--use-key`: for example
  `mpas init proposer --use-key ~/.mpas/keys/proposer-key.json`. The original
  key file stays where it is; `mpas mcp add <url> --name <name> --replace-config`,
  using the name the existing config has, writes generated
  configs. Until every bridge and signer config points at
  `keys/signing-key.json`, `mpas config` and `mpas key rotate` change nothing
  and print the steps to finish the move. If the key is already at
  `keys/signing-key.json`, pass that path to `--use-key`.
- Run one `mpas` command at a time per home. A second command started while
  another is updating the home stops without changing anything.
- `mpas init <role> --add-role` adds a role to an account. All roles on an
  account share its key and DID, so that DID cannot approve its own proposals.
  Each agent still has exactly one role.

### Application URLs

`mpas mcp add <url>` takes the URL of an application's folder, for example
`https://github.com/oma3dao/mpas-applications/tree/main/applications/railway`.
Find it in the application's entry in
[`application-registry/`](../application-registry/), in its `source` field.
The application is installed under the folder's name, which the later
`--app <name>` commands use; `--name` chooses another, and a name already used
in the home is refused. Installing from a URL trusts whoever controls it, so
the command prints the URL and the plugin's `artifactDid` before writing
anything.

A Verifier can install any application whose folder has a deployment config
template. A Proposer also needs the application's bridge published on npm,
and none is yet, so Proposers use the manual steps in the guides for now. The
design record is
[docs/features/install-script/spec.md](../docs/features/install-script/spec.md).

## Specifications

For the full protocol design, start with the base specification:

- [mpas-specification.md](../specs/mpas-specification.md) — **Core protocol: Action Lifecycle, dispatch ledger, artifact model, trust architecture**
- [mpas-profile-http.md](../specs/mpas-profile-http.md) — HTTP Profile: wire format, ActionRequest/Response, coordination
- [mpas-profile-mcp.md](../specs/mpas-profile-mcp.md) — MCP Profile: execution payload format for MCP tool calls
- [mpas-profile-application-plugin.md](../specs/mpas-profile-application-plugin.md) — Application Plugin Profile: plugin schema and operation defs
- [mpas-profile-policy-json.md](../specs/mpas-profile-policy-json.md) — JSON Verifier Policy Profile: policy matching and evaluation

## Related Packages

| Location                                                                 | Description                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------- |
| [`sdk/protocol`](../sdk/protocol)                                     | @oma3/mpas protocol SDK                               |

## Architecture

```
┌──────────────────┐       ┌──────────────────┐       ┌──────────────────────┐       ┌─────────────────┐
│  Proposer Agent  │       │  MCP Bridge      │       │  Credential Adapter  │       │  Target         │
│                  │──MCP─▶│  (proposer mode) │─HTTP─▶│  (port 7544)         │──API─▶│  (GitHub)       │
│  Sees normal MCP │       │  Signs envelopes │       │  Verifies signatures │       │                 │
│  tools           │       │  Waits for       │       │  Evaluates policy    │       │                 │
│                  │       │  approval        │       │  Dispatches action   │       │                 │
└──────────────────┘       └────────┬─────────┘       └──────────────────────┘       └─────────────────┘
                                    │
                                    │ HTTP (submit/poll)
                                    ▼
                           ┌──────────────────┐
                           │  Coordination    │
                           │  Service         │
                           │  (port 7545)     │
                           │  Approval queue  │
                           └────────▲─────────┘
                                    │
                                    │ HTTP (list/approve/reject)
                                    │
┌──────────────────┐       ┌──────────────────┐
│  Maintainer Agent│       │  Signer Server   │
│                  │──MCP─▶│  (MCP server)    │
│  Sees approval   │       │  Signs approvals │
│  tools           │       │                  │
└──────────────────┘       └──────────────────┘
```

### How it works

**The agent sees a normal MCP server.** The MCP Bridge abstracts the entire MPAS protocol — signing, envelope construction, replacement Actions, and coordination polling — away from the agent. From the agent's perspective, it calls tools like `create_issue_mirror` or `delete_branch_mirror` and receives an MCP Task; it observes that stable Task with `tasks/get` even if the bridge replaces the underlying MPAS Action.

**Proposer flow:**

1. Agent calls an MCP tool (e.g., `delete_branch_mirror`)
2. MCP Bridge (proposer mode) constructs and signs an Action Package, submits it to the Credential Adapter
3. Credential Adapter verifies the signature, evaluates policy:
   - If auto-approved: dispatches immediately to the target (GitHub) and returns the result
   - If approval required: returns `additionalApprovalsRequired`
4. Bridge submits the pending action to the Coordination Service and polls for resolution
5. Once a maintainer approves the replacement Action, the bridge submits its completed Action Package to the adapter
6. Adapter verifies the full policy is met (correct signatures, threshold reached, no self-approval), then dispatches
7. The agent's `tasks/get` on that Task returns the execution result

**Maintainer flow:**

1. Agent calls `mpas_list_pending` → Signer Server queries the Coordination Service
2. Agent calls `mpas_review_action` → Server fetches full action details and verifies integrity
3. Agent calls `mpas_approve` → Server signs an approval and submits it to the Coordination Service
4. The proposer's bridge detects the approval on its next poll and submits the completed replacement Action

**Key security properties:**

- Agents hold no privileged credentials — all writes route through the adapter
- The adapter verifies cryptographic signatures and evaluates policy before dispatching
- Self-approval is prevented at both coordination (rejects matching DIDs) and policy engine (excludes proposer from threshold counts) levels
- The MCP Bridge and Signer Server are the trust boundaries — they hold the agent's signing key and perform all protocol operations

### Why workspace separation matters

MPAS guarantees that no single agent can both propose and approve the same action. But that guarantee is only as strong as the isolation between keys. If a proposer agent can read the maintainer's key file, it can forge approvals. Workspace separation (separate macOS user accounts, containers, or machines) prevents this by making each agent's key unreachable to the others.

Running the Proposer, the Maintainer, and the Credential Adapter under one user account, as the quick single-account demo does, gives up most of what MPAS provides. File permissions do not separate processes that run as the same user, and separate MPAS homes give separate DIDs, not isolation. An agent with file or shell access in that account can:

- read the Maintainer's key and sign approvals for its own Actions, so multi-party approval no longer holds;
- read the adapter's key and forge Execution Receipts;
- read the upstream credentials and call the application directly, bypassing MPAS entirely;
- edit the adapter's deployment config or policy, or its own bridge config.

When both agents share one harness, such as one OpenClaw gateway, the Proposer can also call the Maintainer's approval tools. The signer server then signs with the Maintainer's key, and the protocol cannot tell. The roles are kept apart only by the agents' instructions.

It also costs reliability. The adapter, the Coordination Service, and both agents share one account's processes, ports, and harness configuration, so one misbehaving agent, a crash, or a config change made for one role can stop or alter the others.

Use the single-account setup only to learn the flow, with test credentials. Before using real credentials, give each role its own user account, container, or machine.

### Production topology

```
┌─────────────────────────────────────────────────────────────┐
│  Operator Workspace (dedicated account/machine)             │
│  • Credential Adapter (holds the privileged credential)     │
│  • Coordination Service                                     │
│  • Adapter signing key                                      │
│  • No agent runs here                                       │
└─────────────────────────────────────────────────────────────┘

┌───────────────────────────────┐  ┌───────────────────────────────┐
│  Agent A Workspace            │  │  Agent B Workspace            │
│  (separate account/machine)   │  │  (separate account/machine)   │
│  • Proposer bridge            │  │  • Maintainer signer server   │
│  • Own signing key only       │  │  • Own signing key only       │
│  • Proposes actions           │  │  • Reviews and approves       │
│                               │  │    others' actions            │
└───────────────────────────────┘  └───────────────────────────────┘
```

Give each agent exactly one role. A proposer’s prime directive is to submit governed writes through the bridge and notify maintainers. A maintainer’s prime directive is to review the exact Action and approve or reject it. Combining both roles in one agent blurs that boundary. The protocol still prevents self-approval if a DID appears in both signer groups, but LLM agents work better with one job.

Self-approval is enforced at two levels regardless of group membership:
1. **Coordination service** — rejects any approval submission where `signerDid` matches the action's `proposer.did`
2. **Policy engine (defense in depth)** — excludes the proposer's DID when counting approvals toward thresholds on the completed replacement Action

## Signer Server

The MPAS Signer Server (`src/signer-server/`) is a standalone MCP server that enables agents to act as Signers. One instance per agent, handling approvals across all applications.

It imports protocol primitives from `@oma3/mpas` (`KeyManager`, `CoordinationServiceClient`, `ApprovalBuilder`, and JSON hash utilities) and exposes four MCP tools:

| Tool | Description |
|------|-------------|
| `mpas_list_pending` | Poll the Coordination Service for actions awaiting this agent's approval |
| `mpas_review_action` | Fetch and integrity-check the review set for a pending action |
| `mpas_approve` | Sign and submit an approval for a pending action |
| `mpas_reject` | Sign and submit a rejection for a pending action |

### Running

```sh
npx tsx src/signer-server/index.ts --config <path-to-config.json>
```

### Configuration

```json
{
  "agent": {
    "did": "did:jwk:eyJjcnYiOiJFZDI1NTE5...",
    "keyFile": "./keys/maintainer-a.json"
  },
  "coordination": {
    "url": "http://localhost:7545"
  }
}
```

The signer server is application-agnostic — it handles approval requests for any application routed through the configured Coordination Service. There is no background polling; it queries on demand when the agent calls `mpas_list_pending`.

### MCP Client Configuration

```json
{
  "mcpServers": {
    "mpas-signer": {
      "command": "npx",
      "args": ["tsx", "cli/src/signer-server/index.ts", "--config", "./signer-config.json"]
    }
  }
}
```

## How Credentials Work with MPAS

Most agent setups authenticate to GitHub with a single credential — an SSH key or a broad PAT. The agent has full access to everything.

MPAS splits this into separate credentials with different scopes:

| Credential             | Held by        | Scope                          | Purpose                                                  |
| ---------------------- | -------------- | ------------------------------ | -------------------------------------------------------- |
| Broad GitHub PAT       | Adapter only   | `repo` or fine-grained write   | Full write capability, gated by approval policy          |
| Narrow GitHub PAT      | Agent          | `contents:read` only           | Agent can read code but all writes go through MPAS       |
| Proposer signing key   | Proposer agent | Signs Action Envelopes         | Proves identity when proposing actions                   |
| Maintainer signing key | Maintainer agent | Signs Approvals              | Proves identity when approving/rejecting                 |
| Adapter signing key    | Adapter        | Signs Execution Receipts       | Proves the adapter authorized a dispatch                 |

Proposers and Maintainers can switch roles — any Maintainer can be a Proposer for a different action.

## Configuration Model

MPAS uses three types of configuration files:

```
┌───────────────────────────────────────────────────────────────────────────┐
│  Application Plugin (published by vendor or ecosystem participant)        │
│  Declares: operations, payload schemas, credential requirements.          │
│            Often audited by trusted parties.                              │
│  File: $MPAS_HOME/plugins/github-mirror-plugin.json                         │
└───────────────────────────────────────┬───────────────────────────────────┘
                                        │ referenced by (path + hash)
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  Deployment Config (authored by the operator who runs the adapter)         │
│  Declares: policy (signerGroups, approval thresholds, action-keyed         │
│            policies), signer keys, execution target, credential bindings,  │
│            resource restrictions                                           │
│  File: $MPAS_HOME/config/github-mirror-adapter-config.json                                │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ loaded at startup
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  Credential Adapter (daemon)                                               │
│  At startup: loads all configs, resolves each referenced plugin,           │
│  verifies hashes, validates schemas. Refuses to start if anything fails.   │
└────────────────────────────────────────────────────────────────────────────┘
```

The plugin is a stable, published artifact that describes what an MCP server can do. Its integrity is verified via `artifactDid` (a content-addressable identifier) at adapter startup. The deployment config is what the operator edits to customize behavior. The adapter binds them together at runtime.

### Application Plugin

| Field                    | Purpose                                                                    |
| ------------------------ | -------------------------------------------------------------------------- |
| `pluginDid`              | Unique identity of this plugin (a DID)                                     |
| `pluginVersion`          | Release version of this particular plugin document                         |
| `applicationDid`         | The application this plugin describes (e.g., `did:web:github-mirror.example`)     |
| `executionProfile`       | Declares how execution payloads are formatted (`mcp.toolsCall`)            |
| `credentialRequirements` | What credential the adapter needs to authenticate to the target            |
| `operations`             | Object keyed by operation name: description, optional impact, JSON Schema  |

You do not edit the plugin directly. Its integrity is verified via `artifactDid` at startup — any modification invalidates the DID.

### OMATrust Plugin Verification

The `did:artifact` check proves **content integrity**: the plugin bytes loaded by
the adapter match the content-addressed identifier in deployment configuration.
It does not by itself prove that the publisher is legitimate, that the plugin
is associated with its claimed target application, or that a trusted party has
reviewed it.

After the local integrity check, the adapter automatically calls the public
Artifact Trust API at
`https://api.omatrust.org/v1/artifact-trust`. MPAS binds this production URL to
OMAChain mainnet (chain ID 6623) and its deployed EAS contract, rejecting
evidence returned for another network. That API returns only
verified evidence, including:

- verified responsibility claims identifying an accountable party;
- cybersecurity assessments from approved issuers;
- other recognized informational artifact evidence; and
- verified linked identifiers for operator review.

A responsibility claim or cybersecurity assessment from an approved issuer
is sufficient to suppress the warning; both are not required. A responsibility
claim names the separate responsible-party DID; the artifact DID identifies
the artifact and does not authorize the attester. A verified claim proves its
authenticity, not that the responsible party is legitimate or trustworthy.
The adapter always displays that DID and asks the operator to decide whether
to trust it. Linked identifiers do not produce a pass/fail result: the adapter
lists every verified link and leaves its relevance and trustworthiness to the
operator. User reviews are excluded because their schema cannot prove a
`did:artifact` binding. The prompt also points operators to
https://app.omatrust.org/verify so they can re-check the same `did:artifact`
independently. The prompt contains a warning only when neither primary
signal exists or when OMATrust is unavailable.
Non-interactive startup declines by default.

No OMATrust configuration is required. MPAS does not expose endpoint or API-key
configuration in v1. Support for authenticated premium endpoints can be added
later as a separate configuration contract.

For evaluation semantics and the internal endpoint context, see the
[OMATrust plugin verification feature specification](../docs/features/omatrust/spec.md).

### Deployment Config

| Field                  | Purpose                                                                     |
| ---------------------- | --------------------------------------------------------------------------- |
| `name`                 | Human-readable label (e.g., `github-mirror`, `github-live-demo`)            |
| `target.applicationDid`| Must match the plugin's `applicationDid`                                    |
| `plugin`               | Reference to the plugin file: DID, version, path, and `artifactDid`         |
| `credentialBindings`   | Maps credential handles to providers (`"github-mirror-token"` → `file`)       |
| `executionTarget`      | How to call the real MCP server (`mcp.stdio` spawns a child process)        |
| `policy`               | Full `MpasApplicationPolicy` object: signerGroups, policies (keyed by action name), defaultRequirement |
| `signerKeys`           | Key registry: DID + label (+ publicJwk for non-did:jwk methods) for each participant |
| `passThrough`          | Routing for ungoverned operations: `"allow"` (default) or `"deny"`          |

**Relationship between plugin and policy:** The plugin describes what operations exist and their payload schemas. The `policy` object (an embedded `MpasApplicationPolicy`) defines who can propose, who can approve, and what thresholds apply. An operation is governed if it's in the plugin's `operations` OR has an entry in `policy.policies`.

**The governance boundary:** anything outside the governed set is routed as pass-through — after proposer gating and signature verification it executes with the adapter's credential on the proposer's signature alone, and `defaultRequirement` does not apply. This is the plugin-anchored trust model: the plugin publisher decides which operations need governance, and the operator accepts that boundary after reviewing available OMATrust attestations and linked-identifier evidence. The demo exposes `create_issue_mirror` this way on purpose to demonstrate the boundary. If you care about an operation, put it in the plugin or give it a policy entry; power users can refuse ungoverned operations entirely with `passThrough: "deny"`.

**Safe default-policy setup:** Use a positive threshold with a maintainer group
for `policy.defaultRequirement`; this covers every plugin operation unless an
operation-specific policy is different. The Adapter checks at startup that the
requirement is satisfiable for every configured proposer after excluding
self-approval. A deliberate single-party default is explicitly authored as
`{ "type": "proposerOnly" }`.

### Bridge Config

The bridge config lives on the agent side and tells the MCP Bridge how to connect to the adapter. The adapter never reads bridge configs. One bridge serves exactly one MCP client or agent identity and holds one private key for the proposer DID derived from that key. Do not share a bridge or key across independent clients; run a separate bridge instance and key for each agent.

| Field                    | Purpose                                                                        |
| ------------------------ | ------------------------------------------------------------------------------ |
| `mode`                   | `"proposer"` (can call operations) or `"maintainer"` (can approve/reject)      |
| `plugin`                 | Path to the plugin file (bridge uses it for application identity/profile)      |
| `adapter.url`            | Where to submit action packages                                                |
| `agent.did`              | Legacy informational field; bridge identity is always derived from `agent.keyFile` |
| `agent.keyFile`          | Path to the bridge's single Ed25519 or P-256 proposer key                               |
| `target.applicationDid`  | Which application DID to target                                                |
| `coordination.url`       | The coordination service endpoint                                              |
| `workflow.dbPath`        | SQLite path for the durable workflow store. Relative paths resolve against the config file's directory. Omit only for ephemeral use — without it, active Actions do not survive a bridge restart |
| `workflow.resultRetentionSeconds` | Minimum seconds a resolved result stays retrievable (default `86400`) |
| `workflow.pollIntervalMs` | Deprecated and ignored. The bridge has no background loop                  |
| `workflow.taskPollIntervalMs` | Client-facing `tasks/get` polling hint while approvals are awaited (default `60000`) |
| `workflow.processingTaskPollIntervalMs` | Client-facing `tasks/get` polling hint while the bridge has work to do for the Task (default `2000`). After a failure it is never shorter than the time until the retry |
| `workflow.coordinationRefreshMinIntervalMs` | Minimum time between Coordination Service polls started by Task checks (default `10000`, minimum `5000`) |
| `workflow.shutdownGraceMs` | How long requests already sent may finish when the MCP client goes away, before the bridge aborts them and exits (default `5000`) |
| `workflow.submissionTimeoutMs` | Timeout for one Action or Coordination request. Defaults to `45000` for Action requests and `30000` for Coordination requests. Must stay below `workflow.claimLeaseMs` |
| `workflow.claimLeaseMs` | How long one bridge process holds a workflow while it submits (default `60000`) |

The bridge speaks MCP `2026-07-28` and advertises
`io.modelcontextprotocol/tasks` plus `org.oma3/mpas` version `"3"` through
`server/discover`. A client that declares `org.oma3/mpas` must declare
version `"3"`. If the Action reaches a terminal outcome within one second of
the application `tools/call`, the call returns the normal MCP result.
Otherwise it returns a flat official Task whose stable `taskId` is distinct
from every MPAS Action ID. Clients follow progress and retrieve the terminal
native result with `tasks/get`. The bridge does no work in the background:
each Task check can poll the Coordination Service, at most every
`workflow.coordinationRefreshMinIntervalMs`, and take the Action's next step,
so an approved Action executes when the client next checks its Task.

The bridge exits when its MCP client goes away: when stdin ends or closes,
when writing to stdout fails, or on SIGTERM, SIGINT or SIGHUP. Requests
already sent get `workflow.shutdownGraceMs` to finish. The bridge then aborts
the rest and records their outcome as unknown; after a restart, it resends
each one with the same idempotency key when its Task is next checked.

`approvalStrategy` and `approvalTimeoutMs` are deprecated and ignored. There
is no synchronous approval wait and no MPAS result tool. Hosts should honor
the Task's `pollIntervalMs` hint instead of extending individual request
timeouts.

### Key Files

Each participant has an Ed25519 (default) or P-256 signing key (`$MPAS_HOME/keys/*.json`):

| Field        | Purpose                                                        |
| ------------ | -------------------------------------------------------------- |
| `label`      | Human-readable name (e.g., `proposer`, `maintainer-a`)         |
| `did`        | The `did:jwk` derived from the public key                      |
| `kid`        | Key ID (DID + fragment)                                        |
| `privateJwk` | Private key in JWK format — used to sign                       |
| `publicJwk`  | Public key in JWK format — shared in `signerKeys`          |

### Credential Files

Simple JSON files with a `value` field (`$MPAS_HOME/credentials/*.json`):

```json
{"value":"github_pat_..."}
```

The filename (minus `.json`) is the credential handle. At dispatch time, the adapter reads the file and injects the value via `{{credential:handle}}` templates.

## Policy (Demo Configuration)

| Action                             | Approval requirement                        |
| ---------------------------------- | ------------------------------------------- |
| `create_issue_mirror`                     | Pass-through (not governed; proposer signature only — see governance boundary note) |
| `delete_branch_mirror`                    | 1 maintainer approval                       |
| `merge_pull_request_mirror` into `main`   | 1 maintainer approval                       |

## Local Services

Default ports:

- Credential Adapter: `7544`
- Coordination Service: `7545`

Useful commands:

```sh
mpas adapter start
mpas coordination start --port 7545 \
  --enable-relay \
  --notification-origin http://127.0.0.1:7545
mpas daemon start # combined Adapter + local Coordination Service
npm run test:e2e:mcp-bridge
```

Action Relay endpoints:

- `POST /mpas/v1/verifier/action` — canonical Action submission; waits for the Verifier-authored `ActionResponse` up to the demo's bounded interval, then returns retryable `503 timeout` without discarding relay state
- `POST /mpas/v1/action` — compatibility alias for `/mpas/v1/verifier/action`
- `POST /mpas/v1/relay/poll`
- `POST /mpas/v1/relay/delivery` — Verifier `DeliveryEnvelope<ActionResponse>` return path
- `POST /mpas/v1/relay/session` and `GET /mpas/v1/relay/ws` — relay-only notification WebSocket

Coordination Service endpoints:

- `GET /mpas/v1/coordination/health`
- `POST /mpas/v1/coordination/workflow` — create an approval workflow after direct Verifier evaluation
- `POST /mpas/v1/coordination/action` — deprecated temporary alias for `/coordination/workflow`
- `POST /mpas/v1/coordination/poll`
- `POST /mpas/v1/coordination/approval`
- `POST /mpas/v1/coordination/workflow-cancel`
- `POST /mpas/v1/coordination/action-cancel` — compatibility alias for `/coordination/workflow-cancel`
- `POST /mpas/v1/coordination/delivery` — compatibility alias for `/relay/delivery`
- `POST /mpas/v1/coordination/session` and `GET /mpas/v1/coordination/ws` — notification-only WebSocket

The relay is disabled until the operator supplies `--enable-relay`. Each
signed Action names exactly one Verifier. Use `--auth-enforcement` and
`--auth-audience <origin>` on the receiving adapter and Coordination Service
for authenticated deployments. Keep unenforced demo services isolated.
Repeat `--authorized-reviewer-did <did>` to authorize the named threshold
and override candidates at the enforcing Coordination Service. It refuses
registration if any candidate lacks authorization. Repeat
`--authorized-recipient-did <did>` independently to allow extra response
copies in addition to the Proposer.  Relay and coordination WebSockets contain no work payload and wake only their corresponding signed poll. A relayed `additionalApprovalsRequired` response does not create a workflow; the proposer bridge explicitly calls `/coordination/workflow`. A `readyForSubmission` update likewise does not route the completed package; the bridge explicitly submits it to the Action endpoint.

### Run the Credential Adapter as a hosted Verifier

Set the hosted Action Relay URL when this Credential Adapter should receive relayed Actions:

```sh
mpas adapter start \
  --verifier-relay-url https://api.signerset.com
```

`adapter start` does not bind a local Coordination Service port. The combined `daemon start` command is reserved for local deployments that intentionally run both services and rejects hosted-Verifier options.

The adapter authenticates as its configured Verifier DID, opens the relay notification WebSocket, and performs an authenticated relay poll on connection and after every work-available notification. It also polls every 30 seconds as recovery for a lost notification. Cursor and response-retry state are stored in `journal/verifier-relay.json` under the selected account home by default. If the former `verifier-coordination.json` file already exists, the adapter loads it and migrates its legacy state shape when next saved. That cache preserves exact response bytes across delivery retries; the dispatch ledger independently prevents Action re-execution.

The Verifier fails closed if a delivery is malformed or its payload is not an `ActionRequest`. It does not advance the affected cursor, stops background polling, and emits a `fatal_error` event. Restarting alone will encounter the same delivery; the Action Relay operator must remove or quarantine the invalid delivery before restarting the adapter.

Equivalent environment variables are `MPAS_VERIFIER_RELAY_URL`, `MPAS_VERIFIER_RELAY_STATE`, and `MPAS_VERIFIER_POLL_INTERVAL_MS`. The matching command-line options are `--verifier-relay-url`, `--verifier-relay-state`, and `--verifier-poll-interval-ms`. The former `COORDINATION` environment names and `--verifier-coordination-*` flags remain compatibility aliases.

## Getting Started

See [guides/setup-macos.md](guides/setup-macos.md) for the full demo setup guide covering:

- Part 1: Environment setup (every account)
- Part 2: Single-user demo configuration
- Part 3: Agent harness configuration (Codex CLI, OpenClaw, Claude Desktop)
- Part 4: Running the demo + live GitHub dispatch
- Part 5: Multi-user hardening (optional workspace separation)

## Testing

See [tests/README.md](tests/README.md) for the full test guide, including focused test commands and the cross-repo E2E setup.


## Building and selecting signature suites

The demo installs the published `@oma3/mpas@0.1.0-alpha.17` package from the npm
registry. Do not point it at a local `file:` SDK path or `node_modules` symlink
when validating a release:

```sh
npm --prefix cli ci
npm --prefix cli run build
```

Run those commands from the repository root. From `cli`, generate an
explicit P-256 identity with:

```sh
node dist/cli/index.js key generate proposer-p256 --suite P-256 --key-dir ./test-keys
```

Omitting `--suite` preserves Ed25519 generation. Unknown suite names fail;
generation refuses to overwrite an existing key file. The configured key
selects the algorithm for Approvals, receipts, and HTTP signatures. All verifiers
continue to support both suites, even when their receipt signer uses only one.

Use the new key file with the existing `agent.keyFile`, signer key, or adapter key
settings. Register its DID in the relevant trust and signer-group configuration.
A P-256 key has a different DID; an unavailable old key never triggers automatic
replacement. Update services to SDK `0.1.0-alpha.13` or later before using P-256
identities. That candidate version must be published before external generated
bridges install it from the registry; repository builds need no publication.

See [mixed-suite conformance](../conformance/signature-suites/README.md) for
fixture-backed workflow, replay, receipt, and generated-bridge tests. New HTTP
senders include `alg`; absent HTTP `alg` means Ed25519 without adding bytes to
the signature base. JWS requires protected `alg` and authorized `kid` in both suites.

### CA notification handshake recovery

The adapter installs its own early WebSocket error guard and retains sanitized
failure details for the relay worker. Rejected upgrades (including HTTP
500/502/503/504) trigger bounded exponential reconnect backoff rather than an
unhandled error or a wait on an already-closed socket. Authenticated fallback
polling continues during reconnects; execution and replay protections are unchanged.

This CA-local fix works with the pinned published `@oma3/mpas` dependency;
no SDK publish or local SDK substitution is required. From the repository root:

```bash
cd cli
npm ci
npm run build
npm test
```

After merging, rebuild on the CA host and restart the adapter using its existing
configuration. Do not clear its state or dispatch ledger. This prevents the
adapter crash; it does not repair a server returning HTTP 500. Process supervision
and log rotation are separate host configuration, not installed by this change.
