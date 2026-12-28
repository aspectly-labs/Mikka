# Bot runtime deployment

Mikka builds the pinned `eve@1.9.0` agent in `apps/eve` alongside the
frontend and API. Run `pnpm build:app` to produce both services. The final
packaging step rejects different application and agent revisions.

## Routes and authentication

Clients use `/mikka/api/agents/eve/v1/…`, with the authenticated Bot scope in
the request. The eve channel authenticates the caller and checks Mikka's
session mapping. The application proxy preserves cookies, authorization,
query parameters and cancellation, and streams responses without buffering.
Only operators configure the upstream origin; a request cannot choose it.

The existing `/mikka/api/webhooks/slack` endpoint forwards the exact signed
body to eve's `/eve/v1/slack` channel. Slack signature and ownership checks
remain channel responsibilities.

## Webhook subscriptions in preview

Preview releases enable official subscriptions on the API and Eve processes.
In a local rehearsal, set `MIKKA_EVE_EVENT_SUBSCRIPTIONS=1` on both processes.
An explicit `0` disables the feature. Use the same host authorization secret
on both processes.

The GitHub App endpoint forwards the original signed body to Eve's GitHub
channel. An instance using Mikka Cloud receives the event through the existing
authenticated relay and emits it to Eve's custom channel. A hosted preview
uses the staged GitHub webhook Worker to forward signed check suites to its
paired application. Enable the production setting after the staging checks
below pass.

Codex and Claude Code open the PR with GitHub credentials and register it with
`watch_pr`. The private Eve session owns the official subscriptions for that
PR. Mikka places each matching GitHub event on the original execution thread's
queue. After that thread processes the event, its Run report returns to the
Bot that dispatched it. The PR badge reflects GitHub state independently of
task completion. Use a desktop daemon build that advertises `watch_pr` for
desktop acceptance.

GitHub, Slack, Linear and custom webhooks reach Automation rules through an
authenticated Eve channel. Mikka stores the rule, its owner and its active or
paused state. The existing clock claims each occurrence and Eve delivers it
through its schedule callback. The application uses the same occurrence ID
when it retries.

Before removing the legacy GitHub wake, verify both Codex and Claude Code with
preview-owned PRs. Exercise CI success and failure, duplicate delivery,
delivery during an active Run, and a new commit arriving before the earlier
checks finish. In the preview, check the GitHub marker, the resumed thread,
the original Bot's Run report, and a merged PR on a task that remains open.
Test event and time triggers with an active rule, a paused rule and a resumed
rule, including a gateway restart between receipt and execution.

## Node and Docker

The packaged agent lives at `.output/eve`, or `/app/eve` in the Docker image.
The API starts it as a peer Node process on a loopback port and stops it
through Nitro's close hook. No Vercel hosting, Connect or Sandbox is required.
The same Docker build copies the full application output, including eve.

The agent's local Workflow storage is independent of the application's
existing queue. It defaults to `MIKKA_DATA_DIR/eve-workflow`, or
`.cache/eve-workflow` when `MIKKA_DATA_DIR` is absent. Set
`MIKKA_EVE_DATA_DIR` to choose persistent storage. Back it up with the
application database; it contains the authoritative agent session history.
The startup binds eve's documented `.eve/.workflow-data` mount to that
directory and refuses an existing mount that points elsewhere.

Local Workflow deliveries and browser callbacks use the configured application
origin under `/mikka/api/agents`. That origin must reach the running app from
the eve process, as it must for the application's existing Workflow runtime.

For a separately supervised eve process, set `MIKKA_EVE_ORIGIN` to its HTTP
origin. Mikka then proxies to that service and starts no additional process.
The value must be an origin without credentials, a path or query parameters.
Keep that service's model and database configuration consistent with Mikka.
Keep the two hosts' clocks synchronized. Mikka signs self-hosted Eve requests
for 59 seconds. A verifier up to one second behind the issuer can accept a
new request within its existing 60-second upper bound. It rejects the
credential at the signed expiry.

`pnpm dev` starts `eve dev` before the API workers. Eve owns its authored-file
watcher; API hot replacements reuse the existing service.

## Session scratch files

The agent uses `PortableScratchSandbox` through the public
`eve/sandbox/provider` interface. Its build preparation returns portable JSON
containing the virtual filesystem and prepared skill files. The pinned
`just-bash@3.6.0` executes scratch commands in that virtual filesystem. This
uses the public Eve package without an SDK fork.

The upstream built-in `JustBashSandbox` caches prepared files in a local
directory. Mikka's provider carries those files in its JSON artifact so the
deployment can start on another machine. Session files, attachments and skill
files then persist in the existing application Postgres database, in
`eve_sandbox_sessions`. The session, owner, Bot, Workspace and surface bind
each snapshot. Session end removes that snapshot.

Each file or command operation restores and commits its snapshot in a bounded
database transaction. Concurrent replicas serialize operations for the same
session. Model generation and idle sessions hold no database client. The same
provider serves Node, Docker and Vercel; it requires no paid Vercel Sandbox.

## Verification and rollback

Run the deployment contract tests through `pnpm test:api`. They cover
same-revision packaging, queue configuration, path forwarding, signed Slack
bodies, authentication headers, cancellation and service cleanup. A successful
build is separate from live model, OAuth or Slack acceptance.

Roll back the entire application and agent output together through the
existing release flow. Preserve the agent's durable storage and Mikka
database. An eve package upgrade can strand earlier workflows, so retain
history and follow the pinned upstream session migration rules.

The main application's Workflow scanner is limited to `workflows` and `lib`.
Eve's generated `.eve` snapshots and `.output` belong to its independent World
and must never be discovered by the product compiler. Shared model descriptor
validation stays in the pure `lib/hosted-model-selection.ts` module; provider,
credential and database resolution remain on the Node side of the step boundary.

## Cloudflare World storage

The private `EveWorldAuthority` Durable Object commits the candidate run, its
start Hook, the token decision, and the first event in one SQLite transaction.
Direct starts and the queue's resilient startup call share that transaction.
The same authority handles Hook delivery, retention, explicit disposal, forced
claims and terminal run transitions. Its only external HTTP response is 404.
The Worker has no public route or workers.dev endpoint.

Run `pnpm --filter @mikka/eve-cloudflare-world test` to execute the pinned
Workflow SDK's atomic-start conformance suite and the workerd restart test.
`pnpm test:eve` includes both. The current application still starts its existing
World. Enabling the Cloudflare World for a production Eve host requires complete
official World event storage, Queue delivery, stream reads and writes, and live
Eve acceptance under the release revision.

The Cloudflare stream adapter implements the official v5 byte-stream methods
over the community StreamDO's durable chunk format. The object key includes
the run ID and stream name. Idle readers subscribe to a hibernatable change
notification and read chunks only after a write or close. The Node reader
uses a private service binding to release its subscription on cancellation,
including when an idle HTTP client disconnects. Reconnects use the native
chunk cursor. The named `WorldStreamService` entrypoint is for a trusted
host binding and the default Worker accepts no stream requests.

## Workflow inventory

`inventoryWorkflowRuns(listRuns)` scans the supplied Workflow World's pending
and running views. It groups Eve, Mikka and unclassified workflows, deduplicates
status transitions and returns deployment identifiers with hashed run identifiers.
Use a read-only storage client and retain unclassified workflows during a drain.

Authorized operators can find the managed deployment procedure in the
[private operations entry](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/README.md).

## Scheduled wake and upgrade acceptance (#3078 / #3079)

Keep the one schedule authority. The product clock owns the saved rule and its lease;
Eve's public `eve/schedules` callback owns this firing. Cloudflare may wake the selected
release; it does not own another copy of the rule, retry ledger or agent loop. A plain
reminder produces a schedule execution ID and a chat result. The authored callback starts no child session of its own; committing the report can independently wake the Coordinator and trigger model-based triage. Use a genuinely isolated, no-provider-egress staging target to qualify it.

The preview-only observer registers at `automation-clock.ts` → `events['occurrence.dispatched']`.
It hashes the platform-supplied [Cloudflare Durable Object instance ID](https://developers.cloudflare.com/containers/configuration/environment-variables/) so the callback can be joined to the actual placement, not another container in the application. No instance ID or secret is returned to public clients.
Changing or removing that one observer changes evidence only, not dispatch, session
authority or timing. Its provider contract is tested against Eve 1.9.0 from the workspace lockfile; production
emits nothing. For an upgrade, use the upstream public extension, tool, sandbox and
Workflow World interfaces where they exist in the selected version. Preserve the lockfile
and review the existing Eve, World and Graphile patches; this change adds none. Before
switching, schedule on release A, introduce B, then independently verify the old
occurrence resumes on A, writes once to the original chat, and reaches idle. A new
SDK's root-turn observation ID is not a replacement for an operation ID, lease, or
the visible result. Do not replace the selected production World to claim a staging pass.

For isolated staging only, both deployed service bindings verify their effective database destination before any Linux container wakes. A private operator holds two random integer advisory keys in an authenticated, read-only PostgreSQL transaction. Each Worker uses its own configured Neon credentials and the provider’s SQL endpoint to look up that exact backend PID, database OID and lock keys. Both return only a boolean; the transaction rolls back before any fixture is written. There is no public route, caller-supplied SQL, persistent proof row or saved secret. Unset the endpoint to disable this check; removing the two private binding methods and their shared probe does not change serving or scheduling.


The cold-start qualification is a removable observer, not an execution mechanism.
Only a private preview explicitly configured with `MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT`
participates. The Business World observes its already-signed native queue acknowledgment;
the same authenticated Node delivery carries a digest through the public Workflow SDK's
run/step context to the existing signed clock request. The Cloudflare SDK's actual cold
start and native Eve callback report bounded digests. No observer signs, claims, resumes
or saves a task. An ordinary reconciliation, a concurrently prewarmed host, or a missing
observation cannot qualify. Logging or diagnostic metadata failures must not change a native acknowledgment, retry, exception, or business result. Unset the marker to exercise the unchanged runtime without
these diagnostics; no shim, fork or upstream-private API to upgrade. Treat this as a
bounded staging experiment, not a replacement for the production Postgres World.
