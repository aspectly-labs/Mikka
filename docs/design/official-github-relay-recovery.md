# Design Doc: Recover the official GitHub compatibility relay before changing ACK

- **Status:** In Review
- **Owner:** GPT production-audit agent
- **Tracking issue:** [#3417](https://github.com/aspectly-labs/Mikka/issues/3417)
- **Target repository:** `aspectly-labs/Mikka`
- **Related specs:** [GitHub Cloud bridge](../self-hosting-github-cloud.md), [due timers](../../lib/due-timer.ts), [primitive contracts](../architecture/primitives.md)

## 1. Problem and scope

The ordinary GitHub webhook route waits for the private compatibility relay after
dispatching the official application's existing work. A slow private response
therefore delays the acknowledgement by up to the relay's eight-second budget.
An in-memory callback alone cannot own delivery after that response: a process
can stop before the callback runs.

This design moves only the public-to-private compatibility relay to a durable
receipt. The official business `afterJob` work, the CI edge's workflow-result
queue, self-hosted ingress, and private outbox consumers keep their current
owners. Completing this relay does not establish that all webhook work has a
durable acknowledgement.

## 2. Current ownership

`app/api/webhooks/github/route.ts` verifies the original raw-body HMAC and calls
`dispatchVerifiedGitHubWebhook`, then awaits `relayOfficialGitHubWebhook`.
The relay chooses its endpoint exclusively from deployment configuration and
forwards only the original body, event, delivery ID and signature. The private
receiver independently verifies that signature and associates delivery with its
current installation and credential. Its existing encrypted outbox and dedupe
remain the owner of delivery to self-hosted installations.

Some official business effects are already durable before the response; others
remain in `afterJob`. They are outside this change. The self-hosted receipt table
does not store a replayable body and is not reused for a different authority.

The existing `dueTimer` workflow already has a fixed-kind registry, one hook
owner per kind, a persisted next-due time, duplicate-start retirement, a final
empty-queue check, and a bounded lifetime with handoff. Its slow cron caller is
the recovery owner when a post-commit arm is lost. The relay uses this existing
mechanism; it does not add an interval, queue, service, or polling endpoint.

## 3. Two independent releases

| Release | Executable behavior | Existing ingress |
| --- | --- | --- |
| A | Add receipt schema, encrypted store, fenced processor, fixed due-timer kind and independent hourly recovery. | Still awaits the current relay. No historical delivery is backfilled. |
| B | After A is serving production and is the compatible rollback predecessor, commit the receipt before returning the original successful response; register only an arm hint after commit. | Signature, response shape, community behavior and business dispatcher ownership remain unchanged. |

A includes the actual consumer and recovery path, not only a future table. It
accepts no new public route and does not enable the ingress producer. Tests can
exercise the same store and processor without sending an external webhook.

## 4. Receipt and processor contract

The application PostgreSQL store is the only durable relay owner. A new additive
table records an opaque receipt ID, deployment stage, App ID, delivery ID,
bounded event, request digest, configured-target digest, creation/expiry times,
state, attempts, next-attempt time and fenced lease. Pending rows also contain a
sealed body/signature envelope. Terminal rows do not contain that envelope.

- The unique identity is deployment stage, App ID and delivery ID. An exact
  duplicate reuses its original receipt. A changed event, body, signature or
  configured target under that identity is a conflict, not a replacement.
- The envelope uses the existing `sealSecret`/`openSecret` primitive and
  `WORKSPACE_SECRETS_KEY`. A relay-specific AAD binds its opaque row ID and
  immutable scope/digests. No new key, key store or secret delivery is needed.
- The existing one-million-byte body limit remains. The stored envelope has a
  separate encoded-size bound. Schema constraints reject malformed identifiers,
  hashes, state/secret combinations, negative attempts and incomplete leases.
- Retryable payloads expire after 24 hours, matching the existing compatibility
  relay's recovery window. Minimal terminal dedupe metadata is retained for
  seven days, then removed in bounded housekeeping. This is a new, explicit
  storage bound; it is not a claim about GitHub's own archive retention.
- A processor claims one due row with `FOR UPDATE SKIP LOCKED` and a new lease
  token. It releases the SQL transaction before HTTP. Completion, retry and
  expiry updates must match that token and the pending state.
- Processing checks the current deployment stage, App and fixed target again.
  It verifies the stored request digest and original HMAC before forwarding.
  It never re-signs an old body with a new secret or selects another recipient
  after configuration drift. A temporarily invalid configuration or key leaves
  an explicit retryable outcome until the payload's expiry.
- The processor retains the original eight-second HTTP budget and bounded
  per-receipt backoff. A pass has one shared processing deadline, at most 35
  seconds, and a four-row cap. Pool checkout, SQL and HTTP body cancellation
  consume that same deadline. The hourly branch's final next-due read shares
  it too; the due-timer runner instead makes a separate two-second next-due
  read after its processing pass. Each SQL transaction is
  also capped at two seconds using the existing transaction owner, a real
  PostgreSQL cancellation request, and local lock/statement timeouts. A late
  pool connection is discarded before it can start a query. One failing HTTP
  receipt cannot stop later due rows. Database errors fail that pass; they do
  not turn an uncommitted or unfinished delivery into success.
- Connection cleanup has one two-second budget outside the processing deadline,
  within the relay branch's existing 40-second caller budget. The cancellation
  control connection retains its own one-second cap; its EOF is not an ACK from
  the original SQL. The transaction owner observes that SQL and, before any
  COMMIT was sent, the original connection's ROLLBACK ACK before releasing its
  authorization lease. If cleanup cannot be confirmed, it discards the connection
  and propagates cleanup-unknown rather than reporting a known cancellation or
  deferred receipt. Transport close alone does not prove server-side completion.
  No new completion transaction starts after the shared deadline. A sent COMMIT
  is never rolled back or retried: a lost result stays unconfirmed, and a late
  positive ACK retains committed semantics. An unfinished lease remains reclaimable.
- A remote acceptance followed by a lost local completion is replayed with the
  same delivery identity and bytes. The private receiver's existing idempotency
  remains authoritative. This is at-least-once transport, not an exactly-once
  HTTP claim.

The due-timer registry adds one closed `official-github-relay` kind. A workflow
receives only that fixed job identifier; raw body, ciphertext, signature,
recipient and secret never enter workflow arguments, events or return values.
The job reads its bounded due set from its own database and returns only the
earliest next timestamp. Existing kinds, ownership and intervals remain intact.

## 5. Recovery and ordering

The hourly suggestions route runs relay recovery as an independent settled
branch. A failed GitHub redelivery or Factory monitor branch cannot suppress it,
and relay failure cannot hide the other branches' real results. The same
processor owns both the durable timer and hourly fallback.

After processing and its bounded next-due read, the optional fixed-kind arm hint
uses the existing request `afterJob` queue. Waiting for that hint is capped at
one second after the response; it cannot hold the HTTP response open. The
existing Workflow SDK may finish a hint after that wait ends, but the callback
has only the fixed kind: it cannot complete a receipt, re-sign a payload or
select another target. Losing that callback is still covered by the durable
receipt and the existing hourly reader, not by the in-memory callback itself.

| Boundary | Recovery owner |
| --- | --- |
| Commit succeeds; process stops before arm | The existing hourly branch finds the due row and arms the existing timer. |
| A new receipt is earlier than the current next time | The post-commit hint wakes the held hook; a lost hint is covered by hourly recovery. |
| Two starts or repeated hints race | The existing due-timer token chooses one workflow; per-row lease tokens also fence processors. |
| A process stops while holding a receipt | Lease expiry makes the same row due; the next timer or hourly pass retries its unchanged bytes. |
| HTTP succeeds; completion commit is lost | The original ID is retried; the private receiver deduplicates it. |
| Timer errors, is cancelled, or loses its token | The pending row remains authoritative; hourly recovery starts or wakes a timer again. |
| Pending payload expires | A bounded pass erases the ciphertext and records expiry; no later timer can revive it. |

The hourly branch is an existing slow recovery mechanism, not a new polling
loop. A new producer cannot be enabled merely because these source paths exist.
The observed 21:00 UTC natural hourly call still failed on the previously
deployed `7f23` version; a healthy, version-bound release and recovery observation are
required before B and the separately held private ACK change can proceed.

## 6. Authority and privacy

There is no new endpoint. The existing hourly route keeps `auth: cron-secret`,
`origin: any`, `workspace: none`. B keeps the existing webhook route's
`auth: webhook-signature`, `origin: any`, `workspace: none` and validates before
persisting. Neither route accepts a caller-chosen recipient, App, stage or
workflow kind. PAT and user sessions cannot invoke the privileged recovery path.

Official relay receipts are scoped to the runtime's App and environment. They
do not grant a workspace permission. The downstream broker keeps its current
installation, tenant, credential and revocation checks. Community and
self-hosted paths are unchanged.

Only closed outcome codes and aggregate counts may be logged or returned by
the cron. No payload, ciphertext, signature, URL, request headers, raw error
message or secret is exported. No new tracing attributes are needed.

## 7. Migration and rollback

Generate the additive application-store migration with `pnpm migration:new`.
Keep every inherited migration immutable. Verify fresh replay, prior-schema
upgrade, and repeated application. There is no historical backfill or direct
production SQL operation.

A can roll back before B produces receipts. Once B accepts durable receipts,
the rollback floor is A or a later compatible consumer. Returning to a build
without the consumer can strand a commit whose arm hint was lost; it is not a
safe recovery claim. A later correction must preserve the reader/processor and
pending rows. Deployment rollback does not undo a database commit or a private
receiver's accepted delivery.

No hosted client or installed-client request shape changes. The internal fixed
job kind is introduced with its reader in A; B only uses a reader that has
already been released.

## 8. Verification and release gates

Focused verification uses actual loopback HTTP and isolated PostgreSQL 17.
Admission, encryption, SQL transactions, leases and private HMAC verification
stay real. No live GitHub, real recipient, model call or new resource is used.

Required cases cover commit-before-ACK and rollback-before-ACK, exact versus
altered replay, process loss before arm, lease loss, late completion fencing,
current App/stage/target refusal, ciphertext tampering, expiry and housekeeping.
Deadline regressions use an exhausted real pool, a blocked real PostgreSQL row
lock and an actual authenticated HTTP request with an unsettled Workflow hint.
They verify no late database write, server-side cancellation before unlocking,
and a response before the hint is released.
The two hourly directions are tested independently: one failed existing branch
must not skip relay work, and relay failure must not erase another result.
Existing due-timer owner tests cover lost token, earlier due time, duplicate
wake, empty exit and restart; new cases bind the fixed relay kind to its own
processor without arbitrary payloads.

Before Ready, run the original full `pnpm check`, the relevant real PG/HTTP
owner, migration checks and the exact-source production build under the
existing isolated execution gate. UI verification is not applicable because no
UI changes. Source success is not production success: A and B each use the
normal protected release, immutable source/manifest checks and compatible
rollback proof. The issue remains open for business-after, edge, private-hourly
and production latency acceptance.

## 9. Alternatives

| Option | Reason not selected |
| --- | --- |
| Move the relay into an ordinary callback | There is no durable owner after a commit/start interruption. |
| Put raw signed input directly in workflow arguments | The configured business World does not currently expose a proven argument-encryption and terminal-erasure contract. |
| Add raw input to the existing CI result queue | That queue has a different owner and bounded projection; this would change its message and privacy contract. |
| Use the self-hosted receipt table | It records a different authority and has no replayable body. |
| Add a service, queue or periodic poller | Existing PG, due timer and hourly recovery provide the required boundaries. |

## 10. Rollout observations

A's recovery is enabled when applicable and reports only bounded counts. It
does not start an empty timer when no receipt is due. B is a separate release
cutover, not a permanent feature flag. Pending age, retry/expiry counts, exact
source and normal ACK latency are the acceptance evidence after release;
retained trace samples do not establish a population SLO.
