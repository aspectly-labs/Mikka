# Development workflow

Standing rules for how work moves from a branch to `main`. Decision:
[`2026-11-01-1440-dev-workflow-local-first`](design/decisions/2026-11-01-1440-dev-workflow-local-first.md);
ownership as Alex set it on 2026-11-03, with dependency-based delivery under
[#2984](https://github.com/alexj11324/Mikka/issues/2984) (§ 5).
Use `AGENTS.md` and the accepted decision hierarchy when another document
disagrees, then update the lower-priority document.

## 1. Local first

Build, run the services and the daemon, and do end-to-end acceptance locally,
in the session's own cloud Linux container. A pull request can be opened at
any time, and opening one never waits for, or stops, local building and
verification.

When a new engineering task uses Docker Cloud Sandbox, **start on a fresh Medium sandbox by default**; do not reuse a prior task's machine merely because it is stopped or available. Reuse is limited to the same task or one of its lanes after ownership, cleanliness, health and authorization are verified, or to an existing environment Alex explicitly authorizes. Move to Large only on demonstrated need; do not start at Small. When a sandbox is disk-full, contaminated or persistently broken, preserve work and switch to a fresh or verified-clean same-task instance instead of prolonged cleanup (**Replace-first**). Follow the [cross-repo sizing, freshness and replacement standard](engineering/HANDBOOK.md#local-first-development-discipline).

CI is the final gate, not the place to find out whether something works.
**Development loop:** reproduce the failure on the actual local API, CLI,
daemon or UI, run focused checks red→green, then build and verify the affected
application locally against isolated inputs. **Checkpoint-first applies to every
engineering environment, not just Docker:** commit coherent changes in small
increments and push promptly to the owned remote development branch or existing
Draft PR. Aim to preserve a checkpoint within 30 minutes of meaningful unpushed
progress and before long tests, handoff, environment replacement or stopping.
Inspect staged changes and secret/privacy boundaries, run applicable lightweight
checks, and verify the remote SHA. Mark known incomplete or red checkpoints as
unvalidated. Never wait for full acceptance merely to save code, create empty
commits, upload sensitive artifacts, or treat a push as permission to run final CI.
**Keep debugging locally rather than treating every Draft push/Actions run as
another experiment**. A Draft
runs lightweight required aggregators that fail closed; switch to Ready for review only
after local proof, which triggers the complete protected CI on that same SHA.
A remote failure that can be reproduced locally returns to the local loop;
commit the fix, verify it locally, and request the final protected result again.
Nobody sits waiting on CI, a merge or a deploy to check what can be checked
locally. External-only release and OAuth checks keep their original ownership.

Ordinary acceptance follows [`acceptance.md`](acceptance.md): a local
application, a real isolated database and, when the flow uses one, a real
daemon. Ordinary acceptance goes through the API and CLI
(`pnpm test:local-loop`, [local-runtime.md](local-runtime.md)), and a UI change
is checked with screenshots of a local production build of the official UI
(this repository plus `mikka-hosted-ui`, [one UI](design/decisions/2026-11-08-2133-one-ui.md)) under
[1520](design/decisions/2026-11-01-1520-no-browser-tests-in-ci.md) and
[2225](design/decisions/2026-11-01-2225-api-cli-acceptance-and-backend-owner.md).
The general browser suite is retired. Retained targeted Desktop, Analytics and
self-hosted jobs keep the scopes in the
[workflow reference](../.github/workflows/README.md).

### Local preflight and Ready handoff

Use the existing Nx/CI dependency graph to **plan** the affected work, not the whole CI suite:

```sh
pnpm local:plan
pnpm local:check --test=test:groups             # example: run the actual owning script
# Reproduce the failure and repeat focused checks until green, then commit and push.
pnpm local:ready --test=test:groups --accept=test:local-loop
pnpm local:mark-ready --pr=1234                 # verifies exact HEAD and calls gh pr ready
```

This is not a new test registry: `local:plan` reads `scripts/ci/graph.mjs` and `scripts/ci/select.mjs`. When the graph conservatively requires global checks, the developer must **choose and execute an actual focused test** for the changed behavior; full trusted CI remains later. `local:ready` records successful tests and a real product acceptance command or existing local acceptance report under the ignored `.cache/dev-local/local-first/<HEAD>.json`. The report is not uploaded automatically and is **not** a cryptographic attestation; include the source SHA, commands, exits and applicable acceptance link/summary in the PR. For docs-only or tool-only work with no product behavior change use a substantive `--no-product-change='docs: reason'` or `tooling: reason` and preserve actual related test evidence where required. Do not claim a skipped check was run.

The existing [CONTRIBUTING Before Ready requirement](../CONTRIBUTING.md) to pass the full `pnpm check` still applies. `local:ready` records the chosen scripts; a focused script does not waive that requirement. Where applicable, `pnpm local:ready --test=check` runs and records that same full command in one invocation, with the original product-acceptance or substantive no-product-change argument, so the full check need not be repeated solely to create the Ready record.

The **Ready for review** handoff requires a **clean commit** and invalidates evidence if the source diff or base identity changes. GitHub UI/CLI may still allow a human to mark Ready without it; the owning Agent must use this supported handoff, and the remote CI remains the final independent protection. If CI reveals a locally reproducible failure, return to the local red→green loop rather than repeatedly dispatching Actions. CI/staging remain necessary for protected provider, OAuth, registry, migration and release gates outside the local environment.

## 2. Hot reload

Debugging and pipeline runs use source with hot reload.

| Part | Command |
| --- | --- |
| Web application and API | `pnpm dev` (`apps/api/scripts/dev.mjs`, Vite + Nitro) |
| Daemon | `pnpm daemon` (`tsx` on `packages/daemon` source) |

Vite serves the frontend and proxies API requests to Nitro's development
worker at the same origin. The API uses Hono, and the Workflow runtime uses
the local world. Development state lives under `.cache/dev-runtime/<port>/`.
The default origin is `http://localhost:3000/mikka`.

For production screenshots of a UI change, run
`NITRO_PRESET=node-server pnpm build:app`, then `pnpm start` in cloud Linux
with the isolated database configured. The build
emits the Vite frontend and Nitro Node server into `.output`. Startup validates
`.output/mikka-build.json` and serves the compiled application. Node 22 (latest
22.x) and Node 24 are supported; the manifest records the build runtime. `pnpm build` also builds the subscription worker, generates the Agent
UI, runs type checks and invokes migrations. The official Web release is built
by `cloudflare-api-image.yml` and deployed to Cloudflare
([build source of truth](operations/build-source-of-truth.md)); Vercel is retired.

Runtime and frontend build configuration lives in
`apps/api/nitro.config.ts` and `apps/frontend/vite.config.mjs`.

## 3. Environment

One command sets up a container: `eval "$(scripts/dev/bootstrap-local.sh)"`
([local-bootstrap.md](local-bootstrap.md)). Put it in
the cloud environment's setup script so every session starts ready. It
provides:

- **Node 24** is what Mikka builds, tests and ships on. Bootstrap uses **24**
  from `.node-version`; production images stay on 24. CI runs only Node 24
  ([2026-11-22-1430](design/decisions/2026-11-22-1430-ci-node24-only.md)):
  Node 22 is no longer tested, though `engines` still reads `>=22`.
  `local-device-node22.yml` builds and starts the app and packaged Eve on 24 and
  runs the daemon/installer tests.
- **PostgreSQL 17** at `127.0.0.1:5432`, database `mikka_e2e`; migrations with
  `pnpm migrate` (it runs by itself when every target is a loopback database;
  a remote database off Vercel still needs `MIGRATE=1` and `--allow-remote`).
  If the box has no server, start one locally — e.g.
  `docker run -d --name mikka-pg -e POSTGRES_USER=e2e -e POSTGRES_PASSWORD=e2e-local-only -e POSTGRES_DB=mikka_e2e -p 127.0.0.1:5432:5432 postgres:17`
  — point the application URLs at it
  (`export E2E_DATABASE_URL=postgresql://e2e:e2e-local-only@127.0.0.1:5432/mikka_e2e`
  with `MIKKA_DATABASE_URL` and `DATABASE_URL` set to the same value), then
  `pnpm migrate`. A missing local dependency is installed, never a
  reason to leave a database suite to CI.
- **Chromium** for UI screenshots: the container's
  `/opt/pw-browsers/chromium`. Never run `playwright install`.

`dev:local` retains its DeepSeek Flash setup. Its paid API-key path does not
gate acceptance or a merge. Live model acceptance follows the two subscription
paths in [acceptance.md](acceptance.md#live-model-acceptance). See the
[local model setup](local-runtime.md#which-model-local-runs-use) for the
existing harness's limits.

The required CI database matrix initializes its disposable PostgreSQL 17 service
with `max_locks_per_transaction=512`. Four package lanes, each with concurrent
test files, can tear down several full-migration schemas at once. PostgreSQL's
lock table is shared across databases, so separate suite clones still compete
for it; the default 64 can fail `DROP SCHEMA ... CASCADE` with SQLSTATE `53200`.
This startup setting increases CI lock-table capacity without reducing test
parallelism or bypassing cleanup. It does not change application or production
database configuration.

Signup limits never block local work. In local test-account mode
(`localTestAccountsMode`, `scripts/test-accounts/database-target.mjs`) and
outside Vercel, the signup and verification limits default to CI's (1000 per
IP and 10000 overall each hour, instead of 5 per IP), and Better Auth's
sign-up rule rises from 3 to 100 per 10 seconds (`lib/abuse/signup.ts`). This
holds for `pnpm dev` and `pnpm start` alike. A limit set explicitly
(`MIKKA_SIGNUP_*_HOURLY`, `MIKKA_VERIFICATION_*_HOURLY`) still wins;
production is unchanged.

## 4. CI variables

Never set `GITHUB_ACTIONS`, `RUNNER_ENVIRONMENT`, `GITHUB_RUN_ID` or any other
CI variable to get past a test guard. A suite that runs only on a
GitHub-hosted runner is left to CI.

Database suites decide by the database, not the runner: they run wherever every
application database URL is a loopback `*_e2e` database
(`disposableDatabase` in `tests/helpers/e2e-target.mjs`) and skip or refuse
otherwise. The shared test-account bootstrap supports local mode and
GitHub-hosted CI, plus a separately bound Docker bootstrap
(`scripts/test-accounts/bootstrap.mjs`). Its CI entry requires
`GITHUB_ACTIONS`. Local mode uses its own disposable-database and revision
checks. These account-pool guards also apply to any retained targeted consumer.
The general browser suite is retired, while targeted jobs retain their
source-bound scope in the [workflow reference](../.github/workflows/README.md).

Local test accounts: the local mode (`MIKKA_LOCAL_TEST_ACCOUNTS=1` with a
loopback `*_e2e` database) is described in
[`test-accounts.md`](test-accounts.md#local-mode-a-developers-own-disposable-database).

## 5. Ownership and merging

Alex set the ownership rules on 2026-11-03
([`2026-11-03-2359`](design/decisions/2026-11-03-2359-issue-owner-merges-and-accepts-in-production.md)).
The [SDLC delivery decision](design/decisions/2026-11-20-1640-sdlc-delivery.md)
defines the default for new work, and
[no batch or integration PRs](design/decisions/2026-11-27-1930-no-batch-prs.md)
withdraws every batch exception (Alex, 2026-11-27).
They replace the coordinator-merges rule, the push-fixes-to-main rule and the
old module owners (backend was Codex's).

1. **One owner.** Work is assigned through a GitHub issue to one agent
   (currently ChatGPT Pro sessions; earlier Codex and Cursor). That agent
   owns it end to end: code, PR, merge, deploy check and production
   acceptance. It resolves every blocker itself and keeps going until the
   goal is met in production, without stopping to wait for anyone (Alex,
   2026-11-05). When Alex grants an owner full permissions on its issue,
   that grant overrides the limits in this document for that issue.
   Full permissions are for finishing the goal, not for spending: size
   machines and paid resources to the actual need and stop each one as soon
   as its step is done.
2. **No direct pushes.** Nobody pushes to `main`. Every change goes through a
   PR from a branch based on `main`. Each PR contains one independently
   verifiable and deliverable change; true atomic dependencies follow rule 3.
3. **The owner merges.** Each PR is merged by its owner, the agent that
   leads its issue (Alex, 2026-11-05). A Pro owner always has the right to
   merge its own PRs on its own: when CI is green on the latest head and the
   PR is mergeable, it merges, without waiting for or handing the PR to
   anyone. Merge an independently valid change as soon as its own proof and
   release window permit; the number of ready PRs is not a dependency.
   **No batch or integration PRs.** Every PR targets `main`; never merge PRs
   into another PR's branch or gather them on a session or epic branch.
   Changes that depend on each other land in order, each green on `main` by
   itself (expand–contract, a flag, or stacked PRs under rule 4). Every merge
   uses a normal merge commit: no squash, rebase, force push or direct main push.
   **A PR reaches `main` only through the Mergify merge queue**
   ([2026-11-29-1700](design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md)):
   to merge, the owner comments `@Mergifyio queue` on the PR, which is its
   explicit merge intent. Never merge with the merge button, the merge API,
   `gh pr merge`, GitHub auto-merge or an agent's merge tool. This applies to
   people, Claude, Codex, GPT, Antigravity and Devin agents and bots alike.
   A break-glass merge outside the queue needs Alex's direct approval recorded
   in the PR before it merges. GitHub branch protection cannot enforce this
   here, so [`merge-via-queue.yml`](../.github/workflows/merge-via-queue.yml)
   fails every `main` push whose commit is not the merge commit of a PR that
   `mergify[bot]` merged, naming the PR and who merged it (an approved
   break-glass merge stays red there; the approval in the PR explains it).
   See the [queue owner guide](ci/merge-queue.md) for candidate checks,
   withdrawal and pausing. While review findings are open, keep the PR a draft;
   nothing enqueues a Ready PR on its own.
   Each issue retains its owner and acceptance criteria. A UI change merges only after the owner has reviewed its
   screenshots and attached them to the PR.
   A change to auth, signup, privilege or credentials says so in the PR.
4. **Stacked PRs** merge in order. After a base merges, retarget the next PR
   to `main`.
   Do not merge `main` into a PR mechanically: each new candidate reruns its
   applicable CI. Read the effective branch protection; its settings cannot
   be inferred from workflow YAML or a permission-denied administration API.
   Merge `main` normally when protection requires it, there is a conflict,
   or a relevant landed change requires integration verification. Do not
   weaken protection to avoid that work.
5. **After the merge** the PR owner verifies the merge SHA, records the
   post-merge regression and links its CI. For an official hosted change,
   link the merged public source and the pinned UI Overlay when applicable to
   the [existing release owner and window](https://github.com/alexj11324/Mikka/issues/1954).
   Public GitHub Actions builds the product, and the release owner stages and
   promotes its verified immutable artifacts following the
   [build and release contract](operations/build-source-of-truth.md). A
   promoter's dispatched `pipeline-stage` of current `main` is promotable like a
   merge-triggered one, and is how a staging run that failed before any write is
   retried ([2026-12-01-0900](design/decisions/2026-12-01-0900-dispatched-staging-promotable.md)).
   Pending production migrations use the reviewed database window and the
   `production-migrate-database` phase. Record code delivery while a change
   awaits promotion. Record production acceptance after the serving release,
   public/UI source pair and requested behavior have been verified. Continue
   independent protected merges subject to active owner release windows.
   UI changes use CI and local production-build screenshots for interaction,
   navigation, layout, refresh and copy. Check real providers and external
   services with the shared account and a real task as described in
   [acceptance](acceptance.md). Record the acceptance time, original run,
   versions and result with secrets and personal data omitted. Follow the
   [production smoke coverage](production-smoke.md) for the released surface.
   A mobile-only change records the actual OTA run and update group when
   published. Desktop and E2B use their existing source and receipt checks.
   Respect any active release window announced by the owner and report the
   decision when a platform skips or defers a candidate.
6. **If production breaks,** fix forward with a new PR, or revert through a
   revert PR. Never delete deployments, revoke shared tokens, change
   production Neon settings or create paid resources without Alex.
7. **The coordinator** (a Claude Code session) writes issues, reviews and
   verifies. It merges only the PRs it leads itself; every other PR is merged
   by its own owner. Review findings go on the PR as comments for the owner.
8. A documentation conflict is resolved by whoever merges: they edit the
   documents directly.

### Reuse exact proof and diagnose failures

**Git-first recovery:** begin from the existing task's remote branch/PR and verified
checkpoint in a healthy checkout. Recover old local or sandbox state only for
material missing work/evidence, with bounded effort; preserve unrecovered unique
state, and safely rebuild a small missing change when faster. Confirm single-writer
ownership; never force push, overwrite other work, or assume a local SHA is remote.
See the [shared standard](engineering/HANDBOOK.md#local-first-development-discipline).

Keep a recovery branch and Draft PR while implementing. Mark it Ready for review when
the source, focused regression and review are ready; this activates the
existing deferred checks without an empty commit. Drafts run the required
aggregators, which fail closed while expensive selected jobs wait for Ready;
external GitGuardian remains active. Update the owning issue's existing
progress record with the exact
head, original run/attempt/job, result and next action. A queue entry or an old
head's green check is not new acceptance.

For a failed run, preserve the original error and first classify product code,
test expectation, fixture/database state or environment failure. Reproduce the
failure with fixed source and inputs, fix its owner, and verify that same case.
Do not rerun a test until it happens to pass. When only an infrastructure job
failed and source, toolchain and relevant inputs are unchanged, use GitHub's
native failed-job or single-job rerun only when the workflow's runbook permits
it and its prerequisite artifacts and external state still exist. For example,
E2B's finalizer removes failed private candidates, so its
[existing recovery procedure](../.github/workflows/README.md#cloud-worker-template-release)
requires a complete replacement candidate run. Preserve successful jobs' original run
and attempt identities. A code, dependency, fixture or environment change
invalidates affected proof and requires the applicable checks again.

Use the [existing timing collector](ci/test-ownership.md#measure-before-choosing-faster-infrastructure)
for queue, execution and attempt measurements. Report sample denominators,
failed/cancelled samples and unavailable timestamps explicitly. Ready-to-merge
time starts at the recorded transition for that PR, not an inferred commit;
merge-to-acceptance ends only at a successful receipt for that exact version.
Code merge, image build, staging acceptance and production acceptance are
separate outcomes. An external release dependency does not hold unrelated
safe changes out of main.

Before any merge, verify the affected API/CLI flow and required CI checks.
UI changes also need screenshots of a production build of the official UI
(`pnpm build:app`, `pnpm start`, with `mikka-hosted-ui`) in a cloud Linux or Docker sandbox, against its
own isolated PostgreSQL database (`mikka_e2e`). Isolated screenshot harnesses
use their leased owner/peer fixtures ([`test-accounts.md`](test-accounts.md)).
Shared-team and external-service acceptance follows the shared SMOKE account
contract in [`acceptance.md`](acceptance.md). Pull requests and branches have no
automatic Vercel Preview. Local acceptance builds are separate from official
GitHub Actions artifacts, automatic staging and protected production promotion;
follow the [current build and release contract](operations/build-source-of-truth.md).

## 6. Rule IDs and migrations

Before designing a backfill, identify who still needs the data. For fixtures the owner
has confirmed are disposable, clear the named records and their dependent test history,
then exercise the current schema on fresh data. Check that the new entry point works.
Keep this cleanup out of migrations distributed to self-hosted installations.

The current pre-launch decision covers the old Mikka test history only. Preserve
accounts, credentials, billing, audit events and migration ledgers. An environment name
or a quiet period never establishes that a dataset is disposable. For real or unclassified
data and supported client contracts, follow the upgrade procedure below.

The coordinator assigns rule IDs (`R-xx`) when it writes the issue. Migration
IDs are generated automatically, following the
[Rails-style migration decision](design/decisions/2026-11-11-1151-automatic-migration-ids.md).

To add a database migration:

1. From the repository root, run `pnpm migration:new add_project_notes`.
   It creates `drizzle/YYYYMMDDHHMMSS_add_project_notes.sql`.
2. Write the SQL in that file. The generated header targets
   `MIKKA_DATABASE_URL`; use `-- target: DATABASE_URL` for the workspace database.
3. Run `pnpm check:migrations` and `pnpm test:migrations`. Verify the SQL against
   an isolated database, covering both a fresh replay and an upgrade from the
   preceding deployed schema.

The generator takes the later of the current UTC second and the latest local
migration ID plus one second. It reserves IDs atomically across this clone's
Git worktrees and advances automatically on a collision, including concurrent
invocations. There are no Agent ranges or manually allocated timestamps.

The runner sorts pending files and checks each full filename against that
database's `schema_migrations` ledger. A missing file runs even if its timestamp
is older than an already executed file. Independent branches can merge in
either order without renumbering; SQL dependencies still need to merge first.

Keep inherited `main` migrations and every executed migration under their
original names with their original SQL. Add a corrective migration for changes.
The checker (`scripts/check-migrations.mjs`) rejects malformed or duplicate IDs,
changes to inherited history, and any new `DROP COLUMN` (including shorthand
`DROP name`) unless preceded by a
`-- migrate: contract #<issue> <reader-cutover/backfill/rollback evidence>`
header. The script checks the marker syntax only; human/agent review must verify
that the cited evidence actually proves all live readers switched and backfills
completed (the marker is a reviewed exception, not automated proof of cutover).
Use expand-backfill-contract across separate migrations (add tables/columns and
compatible readers/writers first, switch code and backfill, then contract later);
deployment rollback restores code and artifacts, not deleted data. For breaking
hosted API and internal `API ↔ Eve ↔ Task ↔ World` contracts (three-step
`HOSTED_API_VERSION` / `HOSTED_API_FLOOR` cutover and immutable old-caller
release fixtures), see
[Three-step breaking contracts](engineering/HANDBOOK.md#breaking-contracts-and-database-migrations)
and [hosted API compatibility](design/decisions/2026-11-20-1300-hosted-api-compatibility.md).
Independent clones can still collide: regenerate an unexecuted migration with
the command before merging, while retaining every executed file. Existing
historical aliases and transaction rules remain in force.

## 7. E2B templates

Build versioned Mikka templates on top of E2B's official `desktop`, `claude`
and `codex` templates. All preinstalled Mikka software lives under `/opt/mikka`.
The official CLI packages, Node/npm, system files and their layout remain
intact: adding files is allowed; deleting or overwriting originals is not
([Alex's #1505 clarification](design/decisions/2026-11-03-1430-official-e2b-templates-unchanged.md)).

A worker change on `main` is reported by `e2b-official-runtime.yml`. When the
Cloudflare deployment workflow's serving-release observation shows that commit
as current main, the workflow applies its input checks before entering the
release through the reusable `e2b-template.yml` candidate builder. A push alone
builds no candidate. The build checks every protected original file's hash,
type, mode, owner and link before and after installation. Publication requires
the template to build, both official CLIs to start and the execution fence to
open. E2B uses the user's own key, so no live subscription run precedes template
publication ([#2789](https://github.com/alexj11324/Mikka/pull/2789)). Templates
contain no identity or credential.
The final E2B boot has a separate, recorded check for only the provider-owned
runtime fields established by the official-only control experiment; see the
decision's exact-path policy. A fresh verification VM is destroyed before
creating any timed sample, so the file scan cannot warm the measured VM.
Production, model probes and subscription acceptance share the release's CLI
manifest and resolver. A retained VM receives that manifest with its staged
worker release; activating or rolling back the worker selects the matching
manifest without rebuilding its repository or session.

Publication uses the existing `e2b-official-runtime-release` concurrency group,
with the source bound to the Cloudflare serving receipt. Initial automatic
runtime selection requires the observed source to be current main and the
workflow's recorded source. Subsequent gates recheck that same served commit
and its membership in main's history; later merges do not replace its bytes or
invalidate publication ([#2699](https://github.com/alexj11324/Mikka/pull/2699)).
An authorized manual dispatch on main can publish an earlier still-served
commit after the same receipt and history checks. Respect any release window
explicitly declared by the #1752/#1954 owner; an offline push run does not
itself open a publication window. See the source and recovery contract in the
[release workflow](../.github/workflows/README.md#cloud-worker-template-release).

Each build gets unique candidates. Publication verifies their original source,
run, attempt and report digests, then retains the complete immutable release
report for the existing private Cloudflare API deployment. Publishing template
IDs does not select them in production. The #1954 release owner promotes the
matched application and worker artifacts and retains previous templates and
release receipts for rollback. Use that existing rollback procedure and a
normal rollback PR when code changes; preserve its source and admission gates.
Do not change template aliases or production configuration by hand.

The release finalizer closes this attempt's labelled instances and removes its
exact private candidates, verifying cleanup and recording a receipt. Public
and previous images remain. Rerun the full workflow after a failed candidate
release so the removed candidates are rebuilt.

## 8. Reaching a local service from outside

Identify the current environment's supported ingress before exposing a local
service. The issue-owned Docker adapter uses a verified HTTPS publication
([Docker environment](operations/desktop-docker-test-environment.md)). Earlier
managed cloud sessions allowed outbound traffic only through a port-443 proxy,
which blocked `cloudflared` on port 7844. Recheck that network boundary in the
current session and record the actual failure. Keep production credentials in
their existing delivery environment.

## 9. Parallel work and stalls

- Independent work runs in parallel, with subagents and independent execution capacity: plan separate build/static, isolated database/runtime and other remediation lanes where dependencies permit. Use multiple freshly provisioned or verified-clean same-task Medium Docker Cloud Sandboxes within authorized capacity rather than serializing independent work on one busy machine. Follow the [cross-repo allocation, isolation, exact-source and cleanup standard](engineering/HANDBOOK.md#local-first-development-discipline). Record resource or quota blockers and continue unaffected work.
- For an instance-specific environment blocker, preserve exact source and essential evidence, then replace the disposable sandbox after a short bounded diagnosis; do not scan or repair entire historical dependency trees. For controller/transport disconnects, recover access or hand off to a new authorized session without duplicate writers; continue unaffected lanes. Keep old disks with unrecovered unique work and verify lifecycle status. See the Handbook's Replace-first rule.
- A step that makes no progress for 5 minutes is stopped: change the approach,
  or move it to the background with a timeout.
- When the cause is unknown, and before any fix, read the tool's official
  documentation and put the link in the report.
- Run long commands (builds, full suites, starting the dev server) in the
  background with a notification and an explicit timeout. No foreground
  `sleep` loops and no polling of log files.

## 10. Do, then report

Do not sit idle waiting for the coordinator. Anything within these rules,
do it first and report after. Only real decisions (product direction,
permissions, production changes) wait for an answer. Every report includes
the next step you are taking, so the coordinator does not need to reply
before you continue.

## 11. CI is not a pause

While CI runs, start the next task. When there is none, ask for one in the
same message as the report.
