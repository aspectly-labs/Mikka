# Mikka documentation

Start with the [Engineering Handbook](engineering/HANDBOOK.md) for Mikka's
authoritative 6-stage SDLC and Three-Tier Documentation Architecture across
`Mikka`, `mikka-hosted-ui`, and `mikka-cloud`. Development and agent rules live
in [`AGENTS.md`](../AGENTS.md) and [the contribution guide](../CONTRIBUTING.md).

## Set up and contribute

- [Engineering Handbook](engineering/HANDBOOK.md) is the Tier 1 Living Standard
  covering specification, architecture primitives, static gates, verification,
  fail-closed promotion, and blameless COE. Use its templates for
  [design docs](engineering/templates/design-doc.md),
  [UI specs](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/templates/ui-spec.md), and
  [COE postmortems](engineering/templates/coe-postmortem.md).
- [Development workflow](dev-workflow.md) covers issue ownership, local work,
  pull requests, merging and release follow-through.
- [Cloud Linux bootstrap](local-bootstrap.md) prepares the isolated database,
  dependencies and development tools.
- [Local runtime](local-runtime.md) starts the application and daemon and
  describes the API/CLI acceptance driver.
- [Cloud development access](cloud-preview.md) explains access to an
  application running inside a cloud development environment.
- [Dependency-aware CI](ci/incremental.md) explains affected checks, fallback
  coverage and required gates.
- [Mergify merge queue](ci/merge-queue.md) covers cutover verification, owner
  requests, combined candidate checks, priority, batching, and rollback.
- [Workflow reference](../.github/workflows/README.md) maps CI and release jobs.
- [Test ownership and CI cost](ci/test-ownership.md) explains regression
  ownership, consolidation evidence and CI performance measurements.

## Understand the product and design

- [Design entry point](design/README.md) defines source priority and which
  document owns each kind of rule.
- UI rules, UI-only decision records, design research and screenshots, and
  research derived from competitor apps live in the private hosted repository
  ([design docs](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/README.md),
  `mikka-hosted-ui/docs/research/`); links into it work for people with access.
- [Design System v2](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/design-system.md) is the executable visual and
  interaction standard (tokens, restricted primitives, viewport budgets, the
  7-state contract, copy density and automated enforcement) across Web and
  Electron, including their narrow layouts.
- [Glossary](design/glossary.md) defines bots, chats, threads and Agents.
- [Rules](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/rules.md), [components](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/components.md) and
  [copy](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/copy.md) guide product and UI changes.
- [Effective design and product rules](design/README.md) are read first. Tier 2
  dated [decision records](design/decisions/README.md) preserve immutable
  provenance with explicit `Status:` headers (`Accepted` or `Superseded by`);
  superseded entries and the [legacy decision log](design/decisions.md) are not active instructions.
- [Feature specification template](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/spec-template.md) supplies the
  structure for a feature specification.
- [Execution rules](execution-rules.md) describe model and machine selection.
- [Settings](settings.md) maps personal and workspace settings.
- [7-layer primitive architecture](architecture/primitives.md) maps Mikka's
  executable UI, error, route-guard, conversation-protocol, SQL-safety, ops and
  rule-as-code primitives to their owning modules and CI gates.
- [Backend module and package boundaries](architecture/module-boundaries.md)
  defines ownership zones, export-only package access, reverse-dependency rules,
  package-cycle prevention, shrink-only debt accounting, machine-readable dependency
  graph generation, and pure-build versus migration side-effect ownership.
- [Backend domain ownership matrix](architecture/domain-ownership.md) records
  canonical business owners, state/data owners, public consumer contracts and
  current evidence-backed architecture-remediation priorities.
- [Five-Tier Truth Model & anti-hardcoding gates](architecture/five-tier-truth.md)
  separates structural code invariants (T1), validated env boundaries (T2),
  authoritative domain/billing catalogs (T3), mutable runtime configuration (T4),
  and parameterized localized copy (T5), enforced by zero-baseline gates G1–G6
  and full-repository semantic AST linting.
- [Anti-bloat & hard-boundary engineering standard](architecture/anti-bloat-and-boundaries.md)
  defines Parse, Don't Validate, Hard Boundaries vs. Speculative Defense, the
  Trigger-Evidence Rule, shrink-only AST and dead-code ratchets, and the
  subtraction-first blind review protocol across backend subsystems and
  `Mikka-frontend/`.
- [Stripe Billing Meters & Credit Grants migration boundary](architecture/stripe-billing-meters.md)
  defines the canonical Stripe-native usage metering and credit-grant adapter
  (`lib/billing/stripe-meters.ts`) versus local PostgreSQL admission and thread-cost
  attribution boundaries.

## Connect and run Mikka

- [Community self-hosting](self-hosting.md) deploys the public server and connects clients.
- [Existing self-hosted releases and upgrades](self-hosted-updates.md) covers published images, backups, migration gates and signed release notifications.
- [Self-hosted model credentials](self-hosting-byok.md),
  [realtime](self-hosting-realtime.md) and
  [GitHub cloud connection](self-hosting-github-cloud.md) cover their setup.
- [MCP](mcp.md) connects external agents and documents the available tools.
- [GitHub App setup](github-app-manifest.md), [Telegram](telegram.md),
  [Slack](slack-bot.md) covers integrations. [Linear sync](linear-sync.md) is retired (2026-11-24) and kept for reference.
- [Desktop](../apps/desktop/README.md) covers the Electron client.
- [Native iOS](design/mobile.md) records the retained source, existing releases, and acceptance evidence during the current development pause.

## Verify and operate

- [Acceptance process](../.agents/acceptance/PROCESS.md) defines runner/checker
  reviews, required evidence, verdicts, reuse, and PR declarations.
- [Acceptance project adapter](../.agents/acceptance/PROJECT.md) maps local
  commands, scripted boundaries, accounts, and runtime proof.
- [Runtime acceptance](acceptance.md) covers specific identities, OAuth,
  deployed origins, and production exceptions.
- [Released protocol fixtures](release-fixtures/README.md) preserve published
  callers that contract tests execute against current services.
- [Isolated test accounts](test-accounts.md) describes the loopback account pool
  and its application, database and lease boundaries.
- [UI review checklist](review-checklist.md) applies before presenting UI.
- [Current build source of truth](operations/build-source-of-truth.md) separates public-root official builds, private UI Overlay, Cloudflare CI and the transitional OCI publisher.
- [Cloud execution and secrets](operations/cloud-execution-and-secrets.md) defines E2B machine execution authority, LiteLLM-only managed model egress, task Secret isolation, native Task MCP delivery and additive E2B releases.
- [Shared web and desktop runtime](operations/web-runtime.md) documents build
  outputs, startup and rollback.
- [Hosted operations](operations/README.md) directs authorized operators to the private deployment and credential runbooks.
- [Zero-residency baseline](operations/zero-residency-baseline.md) inventories Cloudflare and Oracle compute residency with per-service ownership for epic #3076.
- [Web deployment](operations/web-deploy.md) and [production smoke](production-smoke.md) retain links to their private operating guides.
- [Tracing](operations/tracing.md) locates requests and database queries.
- [Configuration contracts](operations/config-contracts.md) is the generated
  inventory of Tier-4 runtime configuration keys and Tier-3 workspace capability
  owners, verified mechanically by G6 (`pnpm check:config-contracts`).
- [Semantic lint calibration](operations/semantic-lint-calibration.md) documents
  the four full-repository semantic AST lint rules, allowlists, and calibration
  results for `pnpm lint:semantic`.
- [Hosted credential operations](infisical-cloud.md) points to the private operating guide.

- [Inbox API](inbox-api.md) defines pending, snoozed and completed items, actions, permissions and live refresh.

## Historical media and large evidence

Keep current design decisions, product contracts, operating guides, and active
acceptance evidence in their authoritative locations. A completed task's dated
research screenshots or very large raw evidence payloads may be moved out of
the working tree **only after** confirming its current file references, linking
back to an immutable commit containing the original bytes, and preserving the
summary, version binding, checksums and recovery instructions.

For future large visual evidence, prefer a durable artifact location with a
known retention policy and link it from the PR/issue and the concise repository
receipt. Do not use expiring CI artifacts as the sole archival copy. Never
delete active issue evidence, executable fixtures, decision records or release
proof just because a file looks old or unreferenced. Removing a tracked file
reduces the present checkout, **not** the repository's existing Git history;
do not rewrite shared history to reduce size.

## Update documentation

Dated audits and screenshot snapshots are not a second source of operating instructions. Consult live code, accepted current rules and the active release owner first; use Git history only when investigating old evidence.

Use [`update-docs`](../.claude/skills/update-docs/SKILL.md) to discover affected
pages and [`technical-documentation`](../.claude/skills/technical-documentation/SKILL.md)
to verify facts and improve writing. Use
[`writing-for-agents`](../.claude/skills/writing-for-agents/SKILL.md) for Agent
instructions. Sources, pinned revisions and licenses are listed in the
[project skill registry](../.claude/skills/README.md).

Check each changed command, path and behavior against the implementation and
the applicable accepted decisions. Keep related README sections aligned and
link to the document that owns a topic. Historical reports under `acceptance/`,
`integration/`, `reviews/` and evidence folders describe their recorded revision
and environment. Preserve their results when updating current operating guides.
