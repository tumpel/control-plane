# EDD-011: Inbound webhook connectors

Status: proposed

This EDD lets a connected connector deliver signed events that wake a named session. recall's `answer.posted` is the first consumer. Nothing in the design is recall-specific.

## Summary

Discovery reads the connector's RFC 9728 protected resource metadata, then the OpenAPI 3.1 document it names. That document's `webhooks` map is the event catalog. Its root `x-cde-webhooks` names the register and deregister operations. One receiver is one event of one connector, with a random id and its own Standard Webhooks key. The key is sealed with the tenant's envelope encryption and stays in the control plane. A delivery authenticates by signature alone. The receiver resolves to one tenant and routes `data.sessionId` only inside that tenant. The receipt commits in the transaction that creates the turn, so a duplicate returns the first turn.

## Findings

1. recall publishes `cde_webhooks_document` in its protected resource metadata, a `webhooks` map with `answer.posted`, and `x-cde-webhooks: {register, deregister}`.
2. recall's `register` takes `{url, events}` with exactly one event and returns 201 `{id, secret}`. The `whsec_` secret comes back this once.
3. recall attempts one delivery and never retries. A redelivery re-signs with the original `webhook-id`.
4. `answer.posted` carries the asking session's id as `data.sessionId`. The asker supplies that id when it posts the question.
5. The send path runs a caller's claim inside the transaction that commits the turn, for an immediate turn and for a waiting one.
6. The guest launches every harness with the offer's variables. A prebuild's setup launches with `image_environment` instead.

## Decisions

### 1. Discovery

1. The Owner enables events on a connector that is connected. Every sender call uses that connector's token through the existing grant read and refresh.
2. The control plane reads `/.well-known/oauth-protected-resource` for the connector URL, then the document `cde_webhooks_document` names.
3. Every discovery read and every bearer call goes to the connector's origin. Redirects are off. A document URL, a `servers` entry or a path on another origin fails the enable. Each read is capped at 256 KiB and 10 seconds.
4. Operation ids and `#/components` references resolve only inside that document.
5. An event name is at most 128 characters. The enable fails for an event the `webhooks` map lacks, or one whose payload schema has no required `data.sessionId`.

### 2. Registration lifecycle

1. A receiver is one event of one connector. A connector holds at most 10.
2. Enable writes the receiver with a random `receiverId` and advances the connector's `updated_at` in one transaction. The receiver is then `Registering`, and its URL `POST /v1/webhook-receivers/{receiverId}` reads back.
3. The control plane writes the central route, then calls `register` with `{url, events: [event]}`. A 201 `{id, secret}` writes the registration: the sender's id and the `whsec_` key, sealed with the tenant's envelope encryption. The receiver is then `Active`.
4. The key never enters a persona secret set, an MCP result, a log or any read.
5. A lost or failed `register` response leaves the receiver `Registering`, and the enable fails. The Owner finds a possible orphan at the sender by the receiver URL through the sender's list operation, removes it with the sender's delete operation, and disables the event. A later enable makes a new receiver with a new URL, so an orphan's deliveries answer 404.
6. Disable, disconnect and connector delete revoke acceptance first: one transaction deletes the receiver and advances `updated_at`. The control plane then calls `deregister`. A 204 or a 404 means the registration is gone. Any other answer fails the operation, and the detail names the sender's registration id and the receiver URL for removal at the sender.
7. Event replacement is a disable of each removed event and an enable of each added one, under one version check.
8. Disconnect runs the same revocation and `deregister` with the token it is about to clear, then clears the credential. A failed `deregister` fails the disconnect after revocation. A retry finds no receiver and clears the credential.
9. Every change above takes the connector's `updatedAt`. A stale one answers 409 `ConnectorChanged` and changes nothing.

### 3. Receiver boundary

The receiver checks a delivery in this order, and stops at the first failure.

1. Source limit. A Workers rate limit keyed on the client address allows 600 requests a minute. It runs before the route lookup and before any key work.
2. Bounds. The raw body is at most 4000 bytes, the delivery prompt limit, so the whole body fits the prompt. `webhook-id` is at most 255 characters, `webhook-timestamp` is decimal seconds, and `webhook-signature` holds at most 8 entries.
3. Route. The central route resolves `receiverId` to one tenant. Everything after this runs in that tenant's Durable Object.
4. Receiver. The receiver must be `Active`, and its connector must be connected.
5. Signature. The POST carries no bearer token and authenticates by signature alone. The expected value is the base64 HMAC-SHA256, keyed by the base64-decoded `whsec_` key, of the literal bytes `<webhook-id>.<webhook-timestamp>.` followed by the raw body. Any `v1,` entry that matches in constant time passes. Other versions are ignored.
6. Timestamp. A timestamp more than 300 seconds before or after now fails.
7. Tenant budget. A verified delivery spends the tenant's existing `WEBHOOK_RATE` budget.
8. Payload. The body is parsed as JSON only now. It must be a Standard Webhooks payload whose `type` equals the receiver's event, at most 128 characters, and whose `data.sessionId` is a string.
9. Session. `data.sessionId` is looked up only in the tenant's sessions. A session of another tenant answers exactly as an unknown one.
10. Send. The turn goes through the tenant's normal send path. Its prompt names the connector, the event and the `webhook-id`, and carries the body. Its origin is `Webhook` with the `receiverId` and the `webhook-id`.

A failure after step 7 appends a `WebhookDeliveryRefused` tenant event. A failure before it appends nothing.

### 4. Receipt

1. The receipt is `(receiverId, webhookId, turnId)`, unique on `(receiverId, webhookId)`.
2. The send's claim inserts it in the transaction that creates the turn, immediate or waiting.
3. The claim first reads the receipt. A duplicate, concurrent or later, answers 200 with the original `turnId` and creates nothing. That covers a lost response and a redelivery.
4. Success is durable acceptance. Dispatch belongs to the turn lifecycle. Retries and their bookkeeping stay at the sender.
5. A refusal before acceptance writes no receipt, so a redelivery after the cause is fixed can start the turn.
6. The receipt cascades with its turn, which goes with its session. After a session is deleted, a redelivery answers 404 as for an unknown session. Disabling the receiver deletes its receipts.

### 5. Status codes

Every refusal is a problem response with a code, a detail and a fix.

| Step | Case                                                          | Status | Code                              |
| ---- | ------------------------------------------------------------- | ------ | --------------------------------- |
| 1    | Source over its limit                                         | 429    | `RateLimited`, with `Retry-After` |
| 2    | Body over 4000 bytes                                          | 413    | `PayloadTooLarge`                 |
| 2    | A header missing or out of bounds                             | 400    | `InvalidRequest`                  |
| 3, 4 | Unknown receiver, `Registering`, or a disconnected connector  | 404    | `NotFound`                        |
| 5, 6 | No matching signature, or a timestamp out of tolerance        | 401    | `Unauthorized`                    |
| 7    | Tenant budget spent                                           | 429    | `RateLimited`, with `Retry-After` |
| 8    | Not JSON, another `type`, or no `data.sessionId`              | 400    | `InvalidRequest`                  |
| 9    | Unknown or foreign session                                    | 404    | `SessionNotFound`                 |
| 10   | Session Archived, Failed or Stopping, or another send refusal | 409    | the send refusal's code           |
| 10   | Deploy draining                                               | 503    | `Draining`, with `Retry-After`    |
| 10   | Accepted, or a duplicate                                      | 200    | `{turnId}`                        |

### 6. Session id

1. The shared offer sets `TUMPEL_SESSION_ID` after the secret-set variables, so a secret set cannot override it. All five harnesses get it.
2. The guest passes `TUMPEL_SESSION_ID`, and no other offer variable, into a prebuild's setup through `image_environment`.
3. The value is fixed per session. It changes the guest's launch hash once, so an existing session restarts its harness once, at its next turn start.

## Storage

1. Central D1: `webhook_receiver_routes (receiver_id PRIMARY KEY, tenant_id)`. It is the only central row.
2. Tenant: `webhook_receivers (receiver_id PRIMARY KEY, connector_id REFERENCES connectors, event, created_at, UNIQUE (connector_id, event))`.
3. Tenant: `webhook_registrations (receiver_id PRIMARY KEY REFERENCES webhook_receivers ON DELETE CASCADE, registration_id, sealed_key, created_at)`. A receiver with no registration row is `Registering`.
4. Tenant: `webhook_receipts (turn_id PRIMARY KEY REFERENCES turns ON DELETE CASCADE, receiver_id REFERENCES webhook_receivers ON DELETE CASCADE, webhook_id, UNIQUE (receiver_id, webhook_id))`.
5. Every column is NOT NULL. A delivery writes the turn's rows and one receipt.

## Changes per repository

1. tumpel/protocol: `webhooks.events` on connector create and update, the receivers with URL and state on connector read, the public delivery POST as sender wire, the `Webhook` turn origin and the `WebhookDeliveryRefused` event.
2. tumpel/supervisor: `TUMPEL_SESSION_ID` into prebuild setup.
3. tumpel/control-plane: the release pins, the offer variable, the migrations, discovery and the lifecycle, the receiver and the source rate limit binding.
4. tumpel/cli: the connector commands for webhook events and the receiver read.

## Test plan

1. control-plane unit: signature verification against a signature built per the specification, several signatures, a bad key, a timestamp 301 seconds old and 301 seconds ahead, and every bound.
2. control-plane scenarios, through the real request path: concurrent duplicates return one `turnId` and write one receipt. A valid signature naming another tenant's session answers 404 `SessionNotFound`. A refusal writes no receipt, and a redelivery then starts the turn. A stale `updatedAt` changes nothing. A lost `register` response leaves `Registering` with its URL. A redirect and a foreign-origin document fail the enable.
3. supervisor and control-plane, on dev: a turn on each of the five harnesses and a prebuild setup print the session id from their own process.
4. Dev, last: a recall `answer.posted` starts one turn. A redelivery returns the same `turnId`, and the session's turn count is unchanged. The record names recall's delivery id.

## FAQ

1. Why one receiver per event? recall registers one event per webhook, and one key per receiver keeps verification to one key.
2. Why does disconnect deregister before it clears the credential? Deregistering needs the token, and after the clear no token is left to remove the registration with.
3. Why no tenant event before verification? Anyone can POST. Only a signed delivery may write to the tenant's log.
4. Why does a duplicate answer 200? The sender's delivery log then shows the delivery as done, and the session got its turn.

## Appendix: sources

- Standard Webhooks specification: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
- RFC 9728, OAuth 2.0 Protected Resource Metadata: https://www.rfc-editor.org/rfc/rfc9728
- OpenAPI Specification 3.1.0, the `webhooks` field of the OpenAPI Object: https://spec.openapis.org/oas/v3.1.0#openapi-object
- recall at bd3025854f01e86078e09eda8348f74991d8370d (github.com/mvhenten/recall): `src/oauth.ts` lines 69-80 (metadata), `src/webhooks.ts` (one attempt, signing), `typespec/main.tsp` lines 762-769 (one event per registration), 817-823 (`data.sessionId`) and 877-881 (redelivery), `README.md` line 244 (catalog).
- tumpel/control-plane at 85658d31279ae78fb2192084768975889701dc3a: `connector-oauth.ts` line 156 (metadata fetch), `tenant-connectors.ts` lines 228-236 (version check), `envelope.ts` line 112 (`seal`), `rate-limit.ts` line 31 (`WEBHOOK_RATE`), `tenant-sessions.ts` lines 2536-2538 (claim in the turn transaction), `tenant-triggers.ts` lines 228-277 (targeted send).
- tumpel/supervisor at v0.3.0-rc.45: `crates/tumpel-guest/src/harness.rs` lines 799-817 (`image_environment` for prebuild setup).
