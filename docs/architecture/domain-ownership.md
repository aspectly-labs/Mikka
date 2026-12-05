# Backend domain ownership matrix

This is the initial B02 ownership matrix for the backend governance program in #3484. It is derived from the accepted work-domain ADR (`docs/design/decisions/2026-11-07-2300-work-domain-model.md`), the work-domain API contract (`docs/design/work-domain-api.md`), current `app/actions/*` public action groups, `lib/*` implementation ownership and `lib/db/*` schema ownership. It is an ownership contract for new work, not permission to bypass existing authorization or migration owners.

When this matrix and code disagree, treat the disagreement as an architecture finding: either change code ownership deliberately or correct the matrix with evidence in the same PR.

## Cross-domain invariants

- Workspace is the only tenant boundary. Team, Project, account ownership, organization role and billing plan are not tenant boundaries.
- Server action/Desktop RPC/route implementations own authorization at the entry point; shared clients, realtime invalidations and UI view models never invent authority.
- Canonical business writes go through the owning action/service in the same transaction boundary as their state transition. Cross-domain reads are allowed when they do not mutate another domain's facts.
- Realtime sockets carry invalidation keys/revisions only, not business content or authorization.
- Existing owners of security, release, database migration and production deployment remain unchanged.

## Domain matrix

| Domain | Canonical business owner | State/data owner | Public consumers may use | Known architecture pressure |
| --- | --- | --- | --- | --- |
| Account, Identity, Passkey, Session | `app/actions/account.ts`, `app/actions/passkeys.ts`, `lib/auth*`, `lib/account/` | `user`, `passkey`, auth/session tables in `lib/db/schema.ts`; PAT/mobile token tables in `lib/db/token-schema.ts` | Auth routes, desktop/web handoff, account/settings RPC actions | Browser/native handoff must stay bearer/PKCE scoped; never expose cookie or cache proof cross-origin |
| Organization, Workspace, Membership, Team | `app/actions/workspace.ts`, `app/actions/teams.ts`, `app/actions/team-relations.ts`, `lib/workspace-admin/`, `lib/conversation-organization.ts` | Workspace/team tables in `lib/db/team-schema.ts`, `lib/db/workspace-schema.ts` and tenant fields in `lib/db/schema.ts` | Workspace switching, membership/admin actions, tenant-scoped resource reads | Workspace selection is a preference input only; server membership and PAT scope remain authoritative |
| Project, Environment, Repository binding | `app/actions/projects.ts`, `app/actions/project-resources.ts`, `app/actions/environments.ts`, `lib/project-resources/` | `lib/db/project-schema.ts`, `workspace_project_tasks`, environment/resource binding tables, repository settings in `lib/db/schema.ts` | Versioned project/environment/resource RPC actions with optimistic revisions | Project ownership follows the 2026-11-07 ADR; retired JSON/name/creator paths are migration evidence only, never a second authority |
| Device, Daemon, local execution capability | `app/actions/devices.ts`, `app/actions/agents.ts` device sections, `packages/daemon`, `lib/daemon-*`, `lib/devices/` | `devices`, `deviceCode`, `device_tokens`, `device_repos` in `lib/db/schema.ts` | Device registration/tokens/status and daemon claim/heartbeat contracts | Device gateway consumes ticket/presence cryptography only through `@mikka/protocol` public exports; independent deployment packaging remains B01/B04 work |
| Bot, Agent, Thread, Task, Run | `app/actions/bots.ts`, `app/actions/agents.ts`, `app/actions/issues.ts`, `app/actions/task-domain.ts`, `app/actions/task-runs.ts`, `lib/coordinator/`, `lib/eve/`, `apps/eve` | `bots`, `agents`, `agent_runs`, `issues`, `run_messages`, `coordinator_*` tables in `lib/db/schema.ts` | Canonical server actions/Desktop RPC and Eve/coordinator submission/receipt flow | New Thread creation is the Eve/coordinator `create_and_dispatch` plus stable submission ID and dispatch receipt path; clients must not invent a direct parallel `createThread` contract |
| Artifact, Capture, Checkpoint, PR, Review | `app/actions/artifacts.ts`, `app/actions/review-settings.ts`, `lib/artifacts/`, `lib/captures/`, `lib/code-review/` | `artifacts`, `artifact_versions`, `run_checkpoints`, `run_publications`, capture/review tables in `lib/db/schema.ts` | Artifact/capture read actions, versioned artifact writes, review settings and existing GitHub/PR integrations | Artifact content and versions are canonical server facts; HTML/raw rendering remains a client sandbox boundary, not a trust grant |
| Settings, Permissions, Resource access | `app/actions/settings*.ts`, `app/actions/personal-policy.ts`, `app/actions/app-policy.ts`, `lib/settings/`, `lib/resource-access/` | Settings tables plus `workspace_app_policies` in `lib/db/app-policy-schema.ts`; content ACL state in resource-access storage | Typed settings/actions and resource ACL predicates | UI may project capability but never infer permission; server actions must fail closed |
| Integration, GitHub, Slack, Telegram, Linear, MCP | Owning action files (`linear-sync.ts`, `telegram.ts`, etc.), `lib/github/`, `lib/slack/`, `lib/telegram/`, `lib/linear-sync/`, `lib/mcp/` | Integration connection/link/outbox tables in `lib/db/schema.ts`; secrets in `lib/db/secrets-schema.ts` | Existing integration actions, webhook routes, scoped MCP tools | Webhooks are ingress triggers, not owners of product state; they must hand off to the canonical domain action/service |
| Billing, Usage, Quota, Subscription | `app/actions/billing.ts`, `app/actions/usage.ts`, `lib/billing/`, `lib/usage/`, `cloudflare/litellm`, `packages/subscription-worker` | Billing/usage/subscription tables and entitlement/ledger state owned by the billing implementation | Billing/settings actions, usage reads, subscription worker and LiteLLM metering contracts | Usage/metering facts and product entitlement must not be independently reimplemented in UI or provider adapters |
| Automation, Schedule, Webhook, Notification | `app/actions/automations.ts`, `app/actions/desktop-notifications.ts`, `lib/schedules/`, `lib/live/notify.ts`, integration webhook modules | Schedule/automation/webhook state in `lib/db/schema.ts` and schedule stores | Schedule/automation RPC actions and existing webhook/cron entry points | Avoid duplicate schedulers/state machines; Cloudflare cron/queue and existing Eve/runtime ownership are preferred native mechanisms |
| Realtime invalidation and presence | `lib/live/`, `lib/builtin-gateway/`, `cloudflare/device-gateway`; wire schemas/capability cryptography in `@mikka/protocol/live*` and `@mikka/protocol/device-*` | Live revision counters/channel keys; Durable Object presence/session runtime state | `/api/live/ticket`, invalidation-only websocket keys/revisions | Shared live wire contracts now have a downward owner in `packages/protocol`; application orchestration stays in `lib/live/`, and gateway runtime state stays in the Worker |
| API contract, browser transport, client protocol | Backend producer: `lib/desktop-rpc/`, `lib/web-connection/`, `packages/protocol`; consumer input: MikkaUI #4 | Hosted API/RPC versions, action schemas, wire errors and compatibility floor | Existing same-origin `/api/rpc`, cross-origin `/api/desktop/rpc` adaptation, `/api/v1` machine interop | `@mikka/protocol` is still a private workspace package, not a versioned browser SDK artifact; producer/consumer file ownership must be written before implementation |

## Ownership rules for new work

1. A new business fact gets exactly one owning domain row and one write path. If a second module must write it, first record why the existing owner cannot and update this matrix.
2. Shared wire schemas move downward into `packages/protocol` or an explicitly owned runtime contract package. Application implementation must not move upward into shared packages.
3. A route may compose multiple domain reads, but mutations must delegate to the owning domain action/service and preserve its transaction/idempotency contract.
4. Background jobs, webhooks, queues and cron triggers are delivery mechanisms. They do not become business owners merely because they observe an event first.
5. Provider-specific code belongs at the provider boundary. Product domains consume normalized capability results and must not encode provider implementation details unless that provider is the product contract.

## Current evidence-backed remediation priorities

The machine-readable graph (`pnpm architecture:graph`) confirms these first-order boundary problems at the 2026-12-05 baseline:

- The first `cloudflare/device-gateway` reverse-dependency slice is remediated by moving closed live/ticket wire schemas and HMAC capability validation into `packages/protocol`; gateway application implementation no longer imports root `lib/device-gateway-ticket` or `lib/live/*` implementation.
- `cloudflare/api/ingress` and `cloudflare/litellm` have cyclic implementation imports.
- Root application/tests have a large amount of source-relative coupling to `packages/daemon` and Cloudflare deployment units.

The desktop/frontend runtime cycle is remediated by moving the shared RPC transport, transport state and snapshot-read classification into `lib/client-runtime`; remaining unresolved items stay in the shrink-only ledger. Do not add new edges in these directions; remove entries only with behavior-preserving code movement or an explicitly owned shared contract.
