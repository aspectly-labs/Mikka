# Production smoke

Company-hosted deployment and credential operations are maintained in the
[private operations repository](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).
Authorized operators start with its `AGENTS.md` and `docs/operations/README.md`.

Public self-hosting and product setup remain in [the documentation index](README.md).

Existing section links are retained as navigation only.

## The account

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

## What it checks

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

### Retained browser smoke

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

### API-only smoke

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

## When it runs

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

## Required active coverage

See the [private runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/production-smoke.md).

## Scheduled cloud run canary

`.github/workflows/cloud-run-canary.yml` runs at 00:41, 06:41, 12:41 and
18:41 UTC, or manually with **Run workflow** on `main`. It uses the existing
smoke account to dispatch one official Claude Code cloud task, read the test
repository's README, verify its reply after tool execution, wait for successful
completion, and confirm cleanup. It consumes ordinary billed cloud usage on
the smoke account; the smoke email tag is not a billing exemption.
Repeated runs reuse the owner's `测试1505 cloud-run-canary` bot in the selected
workspace instead of creating a bot each time.

The job summary reports `cloud-run canary: PASS/FAIL` and elapsed time when
available. Download the `cloud-run-canary-report` artifact for `report.json`.
A failed job requires investigation: authentication, configuration, dispatch,
execution or cleanup can fail. A pass proves this account's selected cloud
path worked at that time, not every provider, model or tenant.

When a sample fails during subscription selection, `subscriptionSelectionFailure`
adds one fixed diagnostic to the existing `profile_selection` failure code:

| Value | Observation after the existing harness, model, subscription and valid connection-ID filter |
| --- | --- |
| `missing` | No matching candidate remains. |
| `ambiguous` | More than one candidate remains, including when only one belongs to the current owner. |
| `owner_mismatch` | One candidate remains and its credential owner differs from the current owner. |

The report contains no candidate list, connection IDs or owner identity in this
diagnostic. Other failure phases and successful selections omit it. The original
selection guard, failure codes and cleanup still apply; the diagnostic does not
authorize another source or establish a completed cloud run.

The ops monitor skips dispatch-success assessment when its run denominator is
zero. A green canary alongside zero real runs distinguishes a working tested
path with no demand from an untested idle path. Canary runs themselves enter
the monitor's ordinary run counts; no synthetic demand-metric exclusion is
added by this workflow. This check does not certify startup-latency targets.

## The smoke's own team

By default the API smoke (`scripts/ops/production-smoke.mjs`) depends on no
shared team and no other person's account. Each run, as the smoke account, it
makes a team named `Smoke run <tag>` through the normal `workspace.createWorkspace`
action, selects it, reads its Coordinator and computer runtime list, then deletes
it through the normal delete-team action (`workspace-settings.deleteWorkspace`) and
returns to the account's own workspace. The team is deleted whether the checks
passed or not; a team that cannot be deleted fails the run with
`smoke_team_cleanup_failed`. (2026-12-01: a database cleanup removed the shared
team's admin and every production deploy failed, so the deploy path no longer
reads data a cleanup can remove.)

Production acceptance runs that sign in as the smoke account (for example the auth,
MCP and mobile-daemon checks) select their team through
`scripts/acceptance/team-workspace.mjs`, which does the same by default: a team named
`Smoke run <UTC minute> <tag>` is made for the run and deleted when the run returns to
its own workspace. A run that stops early leaves its team behind; the next run (this
smoke runs every 15 minutes) deletes any such team older than two hours.

The smoke account itself is the one fixed dependency, made once through normal
sign-up and inbox verification. A database trigger
(`drizzle/20261201012631_smoke_account_delete_guard.sql`) refuses deleting any
`+mikka-smoke` account unless the transaction sets
`mikka.smoke_account_retirement = 'allow'`.

## Another environment's fixture team

An environment that keeps its own smoke fixture team (such as staging) passes
`SMOKE_POLICY_ADMIN_EMAIL_SHA256`, the lowercase SHA-256 of that team's admin's
lowercased address; the address itself is never passed. The smoke then selects
that team instead of making one. How a hosted environment provisions those
identities is in the private operations runbook.
