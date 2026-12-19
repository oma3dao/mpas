# Routing and Notification Conformance

The routing conformance cases are executable tests in the SDK and CLI packages:

- `sdk/protocol/tests/lib/routing.test.ts` covers envelope structure, multi-recipient behavior, Action payload discrimination, layered idempotency equivalence, regenerated routing metadata, and fail-closed unknown scopes.
- `sdk/protocol/tests/lib/approval-requirements.test.ts` covers satisfied, pending, and unreachable approval expressions, immutable-decision conflicts, and override authority.
- `sdk/protocol/tests/lib/routing-clients.test.ts` covers common Action submission, Verifier polling and response delivery, and notification client context.
- `cli/tests/coordination/routing.test.ts` covers the complete relayed Action round trip, sole Proposer-selected Verifier addressing, recipient isolation, response correlation, expired-envelope rejection, bounded relay retry, hash-binding validation, requirements validation, idempotent envelope rebuilding, and capped delivery polling.
- `cli/tests/coordination/store.test.ts` covers first-decision-final coordination, unreachable-workflow rejection, and pre-creation Action/requirements validation.
- `cli/tests/coordination/websocket.test.ts` covers one-use tickets, notification-on-connect for outstanding work, and explicit `404` rejection of wrong-path upgrades.
- `cli/tests/adapter/adapter-api-server.test.ts` covers the required direct-Verifier enveloped and bare request forms implemented by the demo Credential Adapter.

These cases supplement the existing HTTP Message Signature vectors under `conformance/http-message-signatures/`. RFC 9421 authentication, DID equality, nonce ordering, and generic error behavior remain covered by `cli/tests/coordination/coordination-auth.test.ts`.


## CLI and generated bridge acceptance

The [Proposer CLI plan](../../docs/features/proposer-cli-mcp/plan.md#validation-record)
records the local package and service commands. The signed negative cases
in `cli/tests/coordination/coordination-auth.test.ts` and
`cli/tests/adapter/adapter-api-server.test.ts` check recipient cardinality,
identity, audience, body integrity and nonce ordering. The enforcing service
authorizes review candidates independently from relay response copies.

`cli/tests/scripts/qualify-proposer.mjs` runs two Verifiers on one relay,
checks signed polls, WebSocket isolation, routing audit entries, dropped
responses and upstream writes. It compiles the unchanged generator output
and sends its `additionalRecipients` form to both receivers, with a
single-recipient positive control. Generic envelope and response-copy
coverage remains in the SDK and routing suites.
