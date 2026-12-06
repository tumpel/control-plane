# EDD-011: Inbound webhook connectors

Status: proposed

This EDD lets a connected connector deliver signed events that wake a named session. recall's `answer.posted` is the first consumer. Nothing in the design is recall-specific.

## Summary

An Owner enables events on a connector. The control plane finds the sender's event catalog through RFC 9728 metadata and an OpenAPI 3.1 document, then registers one receiver per event. Each receiver has a random URL and its own Standard Webhooks key, sealed in the tenant. A delivery authenticates by signature alone, routes only inside its receiver's tenant and starts at most one turn per `webhook-id`. Every turn carries `TUMPEL_SESSION_ID`, so a session can name itself to a sender.

## Findings

1. recall publishes `cde_webhooks_document` in its protected resource metadata. That OpenAPI document holds a `webhooks` map with `answer.posted` and a root `x-cde-webhooks: {register, deregister}`.
2. recall's `register` takes `{url, events}` with exactly one event and returns 201 `{id, secret}`. The `whsec_` secret comes back this once.
3. recall attempts one delivery and never retries. A redelivery re-signs with the original `webhook-id`.
4. `answer.posted` carries the asker's session id as `data.sessionId`, which the asker supplies.
5. The send path checks session state, credentials and drain before it runs a caller's claim. The claim runs inside the transaction that commits the turn, immediate or waiting.
6. A prebuild's setup launches with `image_environment`. Harness turns launch with the offer's variables.

## Decisions

1. Authorization. Enable, event replacement, disable, disconnect and delete each require an Owner's bearer token and the connector's current `updatedAt`. A stale `updatedAt` answers 409 `ConnectorChanged` and changes nothing. The public receiver takes no bearer token and authenticates by signature alone.

2. Discovery. Enable requires a connected connector, and every sender call uses its token through the existing grant read and refresh. The control plane finds the metadata with the existing RFC 9728 lookup, which tries the path-scoped well-known URL first. It then reads the document that `cde_webhooks_document` names.

3. Origin and bounds. Every discovery read and bearer call goes to the connector's origin, with redirects off. A document, `servers` entry or path on another origin fails the enable. Each read is capped at 256 KiB and 10 seconds. Operation ids and `#/components` references resolve only inside the document.

4. Catalog. An event name is at most 128 characters. Enable fails for an event the `webhooks` map lacks, or one whose payload schema has no required `data.sessionId`.

5. Receiver. A receiver is one event of one connector, because recall registers one event per webhook. It has a random UUID `receiverId` and the URL `POST /v1/webhook-receivers/{receiverId}`. A central D1 route maps `receiverId` to its tenant.

6. Reservation. Enable inserts the receiver and advances `updatedAt` in one transaction. The receiver is `Registering`, and its URL reads back. The control plane writes the route, then calls `register` with `{url, events: [event]}`.

7. Completion. A 201 `{id, secret}` writes the registration, the sender's id and the `whsec_` key sealed with the tenant's envelope encryption, only if `updatedAt` still equals the reservation's value. The receiver is then `Active`. The key never enters a persona secret set, an MCP result, a log or any read.

8. Stale completion. When another change moved `updatedAt` during the call, the completion writes nothing, so acceptance stays revoked. It removes that attempt's route and calls `deregister` when a token remains. Otherwise, or when that fails, the enable answers 409 `ConnectorChanged`, and the detail names the receiver URL and the sender's registration id.

9. Registration failure. A sender refusal runs the guard of decision 7. If the guard holds, it deletes that attempt's receiver and route, and the enable fails with the sender's status and bounded detail. Otherwise it changes nothing, and the enable answers 409 `ConnectorChanged`. A lost response or a timeout leaves the receiver `Registering` with its URL. The Owner finds the orphan by that URL through the sender's list operation and removes it with the sender's delete operation.

10. Removal. Disable, disconnect and delete revoke acceptance first: one transaction deletes the registration and the receiver. Then the route goes, and `deregister` runs with the connector's token. Disconnect clears the credential last, guarded by the `updatedAt` its revocation wrote. A concurrent credential change stays in place, and the disconnect answers 409 `ConnectorChanged`. A failed `deregister` fails the operation and names the URL and the sender's registration id. A retry finds no receiver. Event replacement disables each removed event and enables each added one.

11. Admission. Before the D1 route lookup, `receiverId` must be a UUID, and a Workers rate limit keyed on the client address allows 600 requests a minute. Before any key work the receiver checks: the raw body is at most 4000 bytes, `webhook-id` is at most 255 characters, `webhook-timestamp` is at most 12 decimal digits, and `webhook-signature` is at most 8 entries and 1024 characters.

12. Verification. The route resolves `receiverId` to one tenant, and the rest runs in that tenant's Durable Object. The receiver must be `Active` and its connector connected. At least one `v1,` entry must equal, compared in constant time, the base64 HMAC-SHA256 under the base64-decoded `whsec_` key of the literal bytes `<webhook-id>.<webhook-timestamp>.` and the raw body. Nonmatching entries beside it do not fail it. A timestamp more than 300 seconds old or ahead fails.

13. Payload. A verified delivery spends the tenant's `WEBHOOK_RATE` budget. Only then is the body parsed as JSON. Its `type` must equal the receiver's event, and `data.sessionId` must be an `EntityId`. A failure from here on appends a `WebhookDeliveryRefused` tenant event. Earlier failures append nothing.

14. Receipt. The receipt is `(receiverId, webhookId, turnId)`, unique on `(receiverId, webhookId)`. A valid delivery's receipt is read before the send path, so a replay during drain or after archive answers 200 with the accepted `turnId`. The send's claim reads it again and inserts it in the turn's transaction, so concurrent duplicates share one turn. A refusal writes no receipt.

15. Retention. A receipt lives until its session is deleted, when it cascades with its turn. Disable keeps receipts, because a replay to a removed route answers 404 before any receipt is read.

16. Routing and prompt. `data.sessionId` is looked up only in the tenant's sessions, so a foreign session answers as an unknown one. The prompt reserves room for the connector, the event and the `webhook-id`, then carries as much of the verified body as fits the 4000-character delivery prompt limit. A cut body ends with a marker. Success is durable acceptance. Dispatch belongs to the turn lifecycle, and retries stay at the sender.

17. Session id. The shared offer sets `TUMPEL_SESSION_ID` after the secret-set variables, for all five harnesses. The guest passes it, and no other offer variable, into a prebuild's setup through `image_environment`. The value is fixed per session, so an existing session restarts its harness once, at its next turn start.

## Status codes

| Decision | Case                                                          | Status | Code                              |
| -------- | ------------------------------------------------------------- | ------ | --------------------------------- |
| 11       | Source over its limit                                         | 429    | `RateLimited`, with `Retry-After` |
| 11       | Raw body over 4000 bytes                                      | 413    | `PayloadTooLarge`                 |
| 11       | A header missing or out of bounds                             | 400    | `InvalidRequest`                  |
| 11, 12   | Malformed or unknown receiver, `Registering`, or disconnected | 404    | `NotFound`                        |
| 12       | No matching signature, or a timestamp out of tolerance        | 401    | `Unauthorized`                    |
| 13       | Tenant budget spent                                           | 429    | `RateLimited`, with `Retry-After` |
| 13       | Not JSON, another `type`, or a bad `data.sessionId`           | 400    | `InvalidRequest`                  |
| 14       | Accepted, or a duplicate                                      | 200    | `{turnId}`                        |
| 16       | Unknown or foreign session                                    | 404    | `SessionNotFound`                 |
| 16       | Session Archived, Failed or Stopping, or another send refusal | 409    | the send refusal's code           |
| 16       | Deploy draining                                               | 503    | `Draining`, with `Retry-After`    |

## Storage

1. Central D1: `webhook_receiver_routes (receiver_id PRIMARY KEY, tenant_id)`.
2. Tenant: `webhook_receivers (receiver_id PRIMARY KEY, connector_id REFERENCES connector_names (connector_id), event, created_at, UNIQUE (connector_id, event))`.
3. Tenant: `webhook_registrations (receiver_id PRIMARY KEY REFERENCES webhook_receivers ON DELETE CASCADE, registration_id, sealed_key, created_at)`. A receiver with no registration row is `Registering`.
4. Tenant: `webhook_receipts (turn_id PRIMARY KEY REFERENCES turns ON DELETE CASCADE, receiver_id, webhook_id, UNIQUE (receiver_id, webhook_id))`. `receiver_id` carries no foreign key, because a receipt outlives its receiver.
5. Every column is NOT NULL. A delivery writes the turn's rows and one receipt.

## Changes per repository

1. tumpel/protocol: `webhooks.events` on connector create and update, the receivers on connector read, the public delivery POST as sender wire, the `Webhook` turn origin and `WebhookDeliveryRefused`.
2. tumpel/supervisor: `TUMPEL_SESSION_ID` into prebuild setup.
3. tumpel/control-plane: the pins, the offer variable, the migrations, the lifecycle, the receiver and the source rate limit binding.
4. tumpel/cli: the connector commands for webhook events and the receiver read.

## Test plan

1. Unit: verification against a signature built per the specification, several entries, a bad key, timestamps 301 seconds old and ahead, every bound, a nonmatching entry beside a matching one, and a body cut to fit the prompt.
2. Scenarios, through the real request path: concurrent duplicates share one `turnId` and one receipt. A replay after archive and during drain returns the accepted `turnId`. A valid signature naming another tenant's session answers 404. A refusal writes no receipt. A stale completion leaves the receiver revoked. A redirect and a foreign-origin document fail the enable.
3. Dev: a turn on each harness and a prebuild setup print the session id from their own process.
4. Dev, last: a session posts a recall question with `$TUMPEL_SESSION_ID`, and the answer starts one turn. After recall redelivers it, the record names recall's delivery id, both attempt outcomes with the same accepted `turnId`, and the session's turn count before and after the redelivery. Pass: the first attempt adds one turn, and the redelivery leaves the count unchanged.

## FAQ

1. Why a key per receiver? Verification then tries exactly one key.
2. Why does a duplicate answer 200? The sender's delivery log shows the delivery as done, and the session already has its turn.

## Appendix: sources

- Standard Webhooks specification: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
- RFC 9728, OAuth 2.0 Protected Resource Metadata: https://www.rfc-editor.org/rfc/rfc9728
- OpenAPI Specification 3.1.0, the `webhooks` field of the OpenAPI Object: https://spec.openapis.org/oas/v3.1.0#openapi-object
- recall at bd3025854f01e86078e09eda8348f74991d8370d (github.com/mvhenten/recall): `src/oauth.ts` lines 69-80 (metadata), `src/webhooks.ts` (one attempt, signing), `typespec/main.tsp` lines 762-769 (one event per registration), 817-823 (`data.sessionId`) and 877-881 (redelivery), `README.md` line 244 (catalog).
- tumpel/protocol at 060e0c0c62331e6c4854b8f83f916b86b7f44e13: `typespec/lib/models.tsp` line 12 (`EntityId`).
- tumpel/control-plane at 85658d31279ae78fb2192084768975889701dc3a: `connector-oauth.ts` lines 121-126 and 149-158 (RFC 9728 lookup), `tenant-connectors.ts` lines 228-236 (version check), `migrations/tenant/0064_connectors.sql` line 1 (`connector_names`), `envelope.ts` line 112 (`seal`), `rate-limit.ts` line 31 (`WEBHOOK_RATE`), `tenant-sessions.ts` lines 2556-2577 (send checks) and 2536-2538 (claim in the turn transaction).
- tumpel/supervisor at v0.3.0-rc.45: `crates/tumpel-guest/src/harness.rs` lines 799-817 (`image_environment` for prebuild setup).
