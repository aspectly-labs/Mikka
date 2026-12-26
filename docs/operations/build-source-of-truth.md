# Official build ownership and Cloudflare release

**Current architectural decision (Alex, 2026-11-13): GitHub Actions builds from public Mikka; Cloudflare deploys the verified artifacts.** The repository containing a source file is not necessarily the CI trigger repository, and the CI provider is not the source of truth. This page supersedes conflicting *instructions* in historical notes, but does not rewrite release evidence.

**[Native mobile](../design/mobile.md) is archived.** Its build and OTA workflows remain disabled.

The product Web app at `/mikka/` and the Electron renderer share one interface. Develop both in [Mikka-frontend](https://github.com/aspectly-labs/Mikka-frontend). Official builds still consume the pinned legacy overlay until cutover. The marketing site and documentation live separately in `mikka-web`.

## One supported product architecture

| Responsibility | Owner | Boundary |
| --- | --- | --- |
| Product source, Node API, Eve, Task runtime, official Web/Desktop build root | [public Mikka](https://github.com/alexj11324/Mikka) | Official build starts from a pinned public commit |
| Legacy overlay during cutover | private `mikka-hosted-ui` | Checked out **read-only**, by exact approved SHA, into ignored `.hosted-ui/` in the public workspace |
| CI execution and product compilation | Public Mikka GitHub Actions | Pin source and original successful run, artifact ID and digest; use the existing public runners |
| Production hosting and image Registry | Cloudflare Workers / Containers | Deploy the verified artifacts through the existing publisher |
| Company deployment, secrets, staging, cutover and rollback | private `mikka-cloud`, issues #1953 and #1954 | Only the release owner promotes a verified immutable artifact; no private code committed to the public repository |

Public/Fork PRs build the public server and compatibility contracts only. Never supply paid UI checkout credentials, production database URLs, or deployment privileges to arbitrary PR code. The official client is assembled from one public source SHA and one private UI SHA; there is **no second community UI**.

## Actual migration state versus target

The original official release workflow `.github/workflows/web-deploy.yml` used a **public-root** checkout, then obtained `HOSTED_UI_READ_KEY` through a trusted identity and installed the private UI under `.hosted-ui/`. That source boundary was correct.

The temporary private-UI Cloudflare-native builder is retired. Its old `publication=none` receipts and historical OCI issuer instructions do not authorize a release.

The supported flow is public Mikka GitHub Actions → pinned, read-only private UI checkout when required → immutable Web/API/Eve/Task/World artifacts → the existing private operations publisher → Cloudflare staging and production. Keep the original source pins, customer secret isolation, authenticated Registry digest, database/Workflow recovery and rollback checks. Respect active release windows.

Protected API, Eve, Task and Cloud Services publishers use the existing Cloudflare workload identity to request a 15-minute Registry credential from Cloudflare's Containers API immediately before reading or publishing images. Read phases request only pull access; publication requests push and pull. Eve and Task publication replace the earlier pull-only Docker login with this fresh publication credential before pushing the verified image. Credentials stay in the consuming step, outside compiler environments. The compiler does not depend on a copied Registry password stored in GitHub Secrets. The existing Cloudflare identity needs Containers Edit for this API and container deployment.

A build keeps its original reviewed source pair when later main merges arrive. The actual main workflow authenticates the public revision; the selected UI revision must belong to its main history. Compilation and publication recheck the original checkouts and receipt, without replacing their bytes or requiring a moving branch to remain unchanged.

For a shared World authority hotfix, `.github/workflows/cloudflare-world-deploy.yml` retrieves the successful original public build artifact on the GitHub runner, verifies its digest and source, and invokes the pinned private operations publisher. It uses prebuilt modules without compiling the product again. The deployment does not depend on a Codex workspace downloading a build artifact. The private operations release plan pins both previous World versions and preserves their signing identity and physical storage.

Backend-only work (Eve / Task) should not import paid UI source unless a reviewed, independently testable build dependency truly requires it. Docker must send only required build context, not the entire dependency or Git-history tree.

## Service builds and release manifests

`cloudflare-api-image.yml` is the public content-addressed producer for an actual
`push` to `main` by the release owner or the pinned GitHub merge queue/Mergify
bot identity. The bot's stable ID and login must match; a Mergify attempt may be
re-run only by that bot or the release owner. Automatic staging verifies the
same provenance and the complete original artifacts. An authorized promoter
can promote a Mergify staging run through a separate manual dispatch. A source-only
run with no release manifest remains unusable. It does not manufacture a manual-dispatch
event. The existing `cloudflare-runtime-release` protection rejects PR merge
refs, including the owner's same-repository PRs. That rule remains intact: PRs
run the existing credential-free image qualifications, and Registry publication
starts after merging into main. Pre-merge Registry publication is therefore
blocked by the current environment policy, not verified acceptance. Forks
receive no Registry, Cloudflare or private UI credentials. The old
manual publishers remain available for release-owner operations already in
progress; they are not the automatic build path.

The producer reads `docs/operations/releases/deploy-build-inputs.json` from a
fixed read-only operations checkout. Its exact schema is `version: 1` and
`overlaySource`, a lowercase 40-character commit SHA. The independent build input
selects the reviewed UI for upcoming builds; serving release requests retain
their original source pair and migration baseline. Missing or invalid build
input stops the plan without falling back to a serving release request. Only
API and Web check out that exact UI commit and verify its membership in the UI
repository's main history. Every required official provider must be present.
Compilers receive a filtered environment without checkout, Registry or
deployment credentials.

`config/service-build-inputs.json` records the six service input boundaries.
`scripts/release/service-builds.mjs` hashes sorted file names, file bytes, file
type, executable permission and declared build parameters. A new Git commit or
run ID alone does not change a context. Import-closure checks reject omitted
public source dependencies. Database migrations have a separate identity covering
both SQL and the code and runtime that check and execute it.

| Service | Actual input boundary | Output |
| --- | --- | --- |
| Web | Frontend, shared client/server contracts, public build settings and pinned official UI | Worker plus `web.tar.gz` containing `site/` and `proof/renderer-manifest.json` |
| API | Node API, shared application code, runtime resources, World business adapter, and the frontend shell currently embedded by the API compiler | OCI image, ingress Worker and the generated `routes.json` |
| Eve | Eve entry points, reachable shared modules, and declared tools and runtime resources | OCI image and runtime Worker |
| Task | Daemon/protocol sources, pinned CLI harness, task runtime, sandbox Dockerfile and image qualification inputs | OCI image and machine Worker |
| World | Cloudflare World source and its shared deployment/session-control contracts | Original World module archive format |
| LiteLLM | Proxy image/configuration, Worker and its shared protocol-fields module | OCI image and runtime Worker |

Shared code is an explicit dependency, not an assumption that all six services
are independent. In particular, the API still embeds the frontend shell and the
LiteLLM protocol gate executes the application's gateway handler. That gate is
separate from image content: every trusted candidate runs it, using the cached
immutable image when the proxy inputs are unchanged. A change
confined to `deploy/litellm` leaves the other five contexts unchanged. Task sends
only its selected files to Docker. Eve installs, compiles, and bundles from an
isolated copy of its selected inputs. Non-code resources and explicitly declared
packaging inputs are kept, along with shared modules imported from its entry
points. An unrelated shared module can change without invalidating Eve's image.
Web excludes the listed server-only attachment and Drive storage implementation files from its context.
The release planner verifies their server-only import, which the browser bundler rejects if any renderer tries to include it.

Before building, `service-plan` checks for a successful original service job
and its unexpired artifact for each context. It reads the container manifest
from Cloudflare by the image digest recorded in that receipt, so a later
publication under the context tag cannot displace a verified image. If no
verified image is available, the context tag is checked for build diagnostics
and the service is rebuilt and qualified. Only HTTP 404 means an absent image.
Authentication or digest failures stop the run. Service/cache artifacts are
retained for 90 days, and expiration requires fresh qualification. New
publication verifies the Registry manifest digest against Docker's published
digest and records the local image ID for the private
publisher's independent platform-image check. Release decisions use immutable
digests, never a mutable tag.

### Qualification ownership

Main builds use `service-build (<service>)` in the unified producer. The legacy
automatic image jobs still qualify every PR without credentials; their manual
publication jobs remain unchanged. These are moved
gates, not deleted gates:

| Existing gate | Unified producer execution |
| --- | --- |
| Task Node contract tests and Python native-history test | `TASK_TESTS` and `TASK_HISTORY` in `Build and verify service` |
| Task Dockerfile's standard device-handoff test and pinned CLI installation | The same Task Dockerfile, built from the declared minimal context |
| Task offline non-root capability checks and review-listener isolation | `scripts/release/verify-task-image.sh`, preserving both original Docker commands |
| API container start verification and ingress forwarding/service-binding contracts | `cloudflare/api/start.test.mjs` and `cloudflare/api/ingress/*.test.mjs` in `API_INGRESS_TESTS` before API compilation |
| Web release preparation, deployment-pin forwarding and public asset/version contracts | `cloudflare/web/*.test.mjs` in `WEB_TESTS` before Web compilation |
| LiteLLM Worker cold-start budget, request cancellation and request-conversion contracts | `cloudflare/litellm/*.test.mjs` before new publication and during cached-image qualification |
| LiteLLM offline health/master-key guard | The unchanged `deploy/litellm/offline-check.sh` |
| Both CLI protocols through LiteLLM and a local fake provider; seven passes and zero skips | The unchanged `deploy/litellm/conversion-check.sh` before new publication, or `litellm-qualification` after independently pulling and checking the cached platform image |
| Eve network-isolated compilation and portable Node image | The same `build-cloudflare-eve-image.sh` with standalone resource packaging, followed by the same Eve Dockerfile |
| World authority dry-run bundle and module checksums | `service-build (world)`, preserving `modules/**`, `source.txt` and `SHA256SUMS` |
| API image self-verification | The existing `start.mjs verify-image` command, explicitly under BuildKit `--network=none` |

### Consumer contract

Each built service uploads `service-<service>-<runId>-<attempt>` with
`service-receipt.json`. Artifact paths are relative to that original GitHub
artifact archive. API uses keys `ingress` and `routes`; Web uses `assets`,
`worker` and `gateway`; Eve, Task and LiteLLM use `worker`. World uses `worker` with the path
`SHA256SUMS`; the checksum list verifies every module and `source.txt`. World's
only additional archive member is `service-receipt.json`.

After the service upload succeeds, a small
`service-cache-<service>-<context digest without sha256:>` artifact records its
original artifact ID. Cache lookup verifies this archive's GitHub digest, the
original service job and all its build/publication/upload steps. Another service
may have failed in that older run; this does not discard a separately successful
service build. Cancelled or incomplete workflows cannot supply release artifacts.
A full retry writes `service-build-plan-<runId>-<attempt>` and consumers use
the actual planning job's artifact ID. A failed-job retry retains that earlier
plan and successful services from their original attempts; the final collector
verifies each original job and selects only its successful full artifact. Only the small discovery cache pointer may be replaced during
that retry; the original service archives and final manifests remain immutable.
The final candidate manifest's workflow must still succeed in full, including
the latest LiteLLM qualification.

Job `release-manifest` verifies these artifact digests and uploads
`release-manifest-<runId>-<attempt>` with member `release-manifest.json` in its
`Upload release manifest` step. Every service carries its own original
`sourceCommit`, `overlayCommit`, `release` and
`build: {runId, runAttempt, artifactId, workflow}`. Container services also carry
`localImageId`, `imageDigest` and a digest-pinned `image`. API and Web retain their
original UI SHA; services without UI use `null`. Reuse preserves this metadata
and all artifact bytes; it does not relabel an old build as a new run.

A service's legacy deployment digest covers its image digest and named artifact
digests. It excludes the newer candidate's commit, run ID and `reused` marker.
The private publisher verifies the original workflow/job/upload step and archive
before using any service. It then compares the candidate with the deployed
manifest, rather than treating every main merge as a six-service deployment.
Build success alone does not authorize production promotion.

### Worker runtime declaration and identity

The service readers support an optional `workerRuntime` declaration. The first
schema supports only LiteLLM's single `artifacts.worker` at
`workers/litellm.mjs`. API ingress, Web's Worker and gateway, Eve, Task, and
World's module archive require separate reviewed contracts; a declaration on
any of those services is rejected. World's `SHA256SUMS` is not a LiteLLM module.
New LiteLLM builds emit this declaration in their original `service-receipt.json`.
The producer uses the same parsed runtime config passed to the Worker bundle,
binds the build's original source and actual Worker bytes, and validates the
declaration before image publication. Flags are copied into ASCII order; duplicate
or malformed values fail instead of being silently removed. Other services keep
their original receipt shape.

The declaration has exactly these fields (hashes below illustrate the format):

```json
{
  "version": 1,
  "service": "litellm",
  "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "workerArtifact": {
    "name": "worker",
    "path": "workers/litellm.mjs",
    "digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "compatibilityDate": "2026-11-01",
  "compatibilityFlags": ["nodejs_compat"]
}
```

Both objects reject unknown or missing fields. `version` must be the number
`1`; `sourceCommit` must equal the original service's 40-character lowercase
SHA, and `workerArtifact` must match the named artifact's exact path and digest.
The service name is fixed to `litellm`, including the original archive receipt's
top-level `service` when present. Reuse keeps the original declaration, source,
artifact and build tuple, even when the composition manifest has a newer SHA.

`compatibilityDate` is a real calendar date written as `YYYY-MM-DD`.
`compatibilityFlags` is an array of at most 64 unique names in ASCII ascending
order; each name matches `[a-z][a-z0-9_]{0,95}`. An empty array is an explicit
declaration. This validates syntax and immutable identity; it does not establish
that Cloudflare supports a flag/date combination or authorize changing a live
Worker's configuration.

When `workerRuntime` is absent, `serviceDigest` keeps its original JSON preimage
byte for byte: `{imageDigest, artifacts}`, with named artifact digest pairs
sorted by artifact name. Historical receipts are not rewritten or upgraded.
A present `null`, `undefined`, malformed object or unsupported schema version
is rejected, including by the historical reader; it cannot fall back to the
legacy identity.

A valid declaration selects service identity v2, whose JSON preimage has keys
in this order: `{version: 2, imageDigest, artifacts, workerRuntime}`. The nested
declaration's keys follow the example order, including `workerArtifact`;
input property insertion order does not change the hash or mutate the receipt.
The declaration's schema version **1** and the identity's version **2** are
separate domains. The date, flags, original service source and Worker artifact
identity are all covered by the v2 digest. A runtime-only change therefore
changes that service's deployment identity even if its image and module bytes
stay the same. Composition metadata and `reused` still do not relabel it.

The same validation runs through original service cache selection, successful
attempt collection, authenticated candidate ZIP reading, forward planning and
historical comparison. Existing workflow, source, archive and migration gates
remain required. Reader code is itself part of the shared build context, so a
reader change may naturally rebuild services without emitting new declarations.

The compatible readers and private source-authenticated publisher precede producer
emission. New builds emit declarations without upgrading old cache receipts or
changing a reused service's original source, artifact or build tuple. Source
runtime values are recorded as built; the producer does not select live runtime
transitions or override the private receiver's policy.

Keep the rollout boundaries separate:

1. Land compatible readers while the producer continues to emit legacy receipts.
2. Add and verify the private receiver's explicit runtime capability. It must
   compare the declaration with the original source/config, apply reviewed
   compatibility policy, reject unsupported changes before writes, verify actual
   native state, and preserve original-version rollback.
3. Only then enable declaration emission in the producer. Use the existing
   protected staging, native readback and rollback verification before any
   production promotion. A bundle dry-run or source config alone does not prove
   the live runtime configuration.

### Migration identity and admission

New release candidates require `migrations.version: 3`. `migrations.files` stays
the complete, sorted SQL snapshot under `drizzle/`. The separate
`migrations.execution` object contains exactly `entrypoint`, `files`, `runtime`
and `contextDigest`; its entrypoint is `scripts/migrate.mjs`.

`scripts/release/migration-inputs.mjs` follows the existing migrator's static
imports, re-exports and literal dynamic imports. The fixed roots also include
`scripts/check-migrations.mjs` and `scripts/migration-steps.mjs`, which the private
publisher imports during admission, and every tracked pnpm hook
(`pnpmfile.cjs|mjs|js`, with or without a leading dot). Hook module dependencies
follow the same closure rules. A module may import Node builtins, exact tracked
relative `.mjs`/`.js` files and the bare package `pg`; anything else stops
planning. `execution.files` is that module closure plus every tracked `.npmrc`.

The identity is narrowed to the migrator's own runtime. It does not hash
`package.json` files, `pnpm-workspace.yaml`, `patches/` or `pnpm-lock.yaml` as
whole files, so adding an unrelated UI dependency leaves it unchanged.
`execution.runtime` records instead, with keys in this order:

- `imports`: for each bare package the closure imports, `{importer, key, name}`.
  The importer is the module's nearest ancestor directory listed in the
  lockfile's `importers` (the repository root is `.`), which must declare the
  package exactly once among `dependencies`, `devDependencies` and
  `optionalDependencies`. `key` is pnpm's resolved snapshot key, so a version,
  peer or `(patch_hash=…)` change changes it. Sorted by importer, then name.
- `lockfileVersion`: `'9.0'`; any other lockfile format stops planning.
- `nodeMajor`: the major of `.node-version` (`24`, `v24`, `24.11` and `24.11.1`
  are all `24`). A minor or patch change keeps the identity.
- `packages`: the transitive closure of those keys through each snapshot's
  `dependencies` and `optionalDependencies`, one
  `{dependencies, integrity, key, optionalDependencies}` per snapshot key, sorted
  by key. Edges are `[name, key]` pairs sorted by name. `integrity` is the
  package's `resolution.integrity`, which must be the resolution's only field
  and a SHA-512 SRI value.

A reference is resolved by pnpm's rule: a bare version belongs to the
dependency's own name, and a reference carrying its own name is an npm alias.
Any reference with a protocol (`link:`, `workspace:`, `file:`, git or tarball
URLs), a missing snapshot or package entry, a resolution other than integrity
alone, a non-SHA-512 integrity or an unknown snapshot field stops planning, as
does a closure of more than 256 packages.

The builder runs in credential-bearing release jobs without installing
dependencies, so it reads the lockfile with a dependency-free reader of the exact
subset pnpm writes for lockfile v9: two-space block mappings, one-line block
sequence items and one-line flow collections of plain or single-quoted scalars,
every value a string as in YAML's failsafe schema. Anchors, aliases, tags,
comments, multi-line or double-quoted scalars, tabs, carriage returns and
duplicate keys stop planning. The private verifier parses the same Git bytes with
a full YAML parser, so a misreading here can only make the two identities differ.

The scanner parses source without linking or evaluating it. Computed imports,
import attributes, alternate module loaders, missing dependencies, file symlinks
and symlinked parent directories stop planning. Node 22's parser metadata is
accepted only with its existing import-attribute information; unsupported older
metadata is rejected. The parser host's version is never part of a digest.

The independent private verifier reproduces each digest from the fixed source's
Git bytes and file modes. Files are sorted and unique. SHA-256 starts with UTF-8
`JSON.stringify(parameters)` followed by a NUL byte; each file adds
`JSON.stringify([path, 'file', executable, byteLength])`, a NUL byte and its exact
bytes. Git mode `100644` maps to executable `0`, and `100755` maps to `73`.
Execution parameters, in that property order, are
`{version: 3, kind: 'migration-execution', entrypoint: 'scripts/migrate.mjs', runtime}`
with `runtime` as above. The aggregate applies the same algorithm to the SQL
files with `{version: 3, kind: 'migrations', execution: execution.contextDigest}`.

Identity format versions: a change to what the identity covers or how it is
hashed gets a new `version`. Only the newest version admits a new candidate.
Older receipts stay readable as recorded: version 2 (which hashed `.node-version`,
`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, workspace manifests,
`patches/`, `.npmrc` and hooks whole beside the module closure, with parameters
`{version: 2, kind, entrypoint}`) and the SQL-only receipt without a version. The
service plan treats a previous manifest of an older version as a migration
change. The private publisher recomputes the authenticated baseline in the new
version from that baseline's own source, so a format change alone is not an
executor change.

Every forward candidate path requires the complete v3 contract. The historical
reader retains older receipts for baseline evidence or rollback without
rewriting them or treating them as execution authorization. A private publisher must
independently reconstruct the baseline from its authenticated source and compare
the execution inputs before importing candidate checkers, planning or obtaining
deployment/database credentials. Execution changes require independent review;
unchanged execution still must pass the original SQL admission rules. Neither a
changed digest nor an already-applied database ledger grants migration permission.

For development diagnosis, keep five different facts separate: the committed
SQL snapshot, the migration executor and its import/runtime inputs, backfills,
the database's historical migration ledger, and that database's actual pending
set. A source-only comparison can detect executor incompatibility and pin SQL,
executor and backfill code identities. It does not prove backfill business safety
or results, historical ledger state, or the pending set without inspecting the
intended isolated database. Never
replace an authenticated deployed baseline with the PR base, latest main or an
unrelated Desktop release. Use the existing private
[deployment runbook](https://github.com/alexj11324/mikka-cloud/blob/main/docs/operations/deploy-pipeline.md)
and verifier, preserving source pins and the distinction between a committed
bootstrap selection and a previous published manifest. A local diagnostic does
not authorize deployment or migrate a shared database. Production migration
and promotion remain with #2897/#1954.

## Production promotion switch

**Paused: production promotion, Desktop publication, the production mobile OTA
and npm `latest` need an explicit promoter (Alex, 2026-11-27).** Staging still
deploys every merge to `main`, and the daemon still publishes to npm `next`.
Promotion is gated on evidence, not on who triggers it: the owner and agents may
promote, but only through an explicit dispatch whose evidence holds. A merge
never promotes by itself.

Why: from about 18:00 UTC on 2026-11-26, every merge to `main` staged, then
promoted production (`pipeline-production`), and that promotion started a
Desktop release by itself; the overlay-sync bot also moved the hosted UI build
pin off the frozen `2ca0b543`. The gates did not catch a broken Desktop: hosted
CI became browser-free (hosted #385) and the Desktop route-allowlist guard skips
when it has no hosted checkout. Desktop `2026.10000.1939` shipped broken to every
user. Continuous deployment comes back once the gates listed below exist.

### The policy

One reviewed file, private `mikka-cloud`
`docs/operations/releases/deploy-pipeline.json` on `main`, is authoritative:

| Field | Meaning |
| --- | --- |
| `autoProduction` (`false` now) | `true`: an eligible merge-triggered staging run promotes production and then chains Desktop. Mergify staging always requires a promoter dispatch. `false`: only a promoter's `pipeline-promote` dispatch, or a promoter's [one-button release](#one-button-release), promotes. |
| `mobileProduction` (`false` now) | `true`: under the archived release procedure, `mobile-next-update.yml` `publish` may write `next` directly. `false`: only `stage` then `promote` are available after resumption. |
| `promoters` | `{id, login, note}` per GitHub identity allowed to dispatch a promotion. Both the stable id and the login must match. Missing or empty: nobody promotes. `github-merge-queue[bot]`, `mergify[bot]` and `github-actions[bot]` are refused even if listed. |
| `requiredChecks` | Per target (`production`, `desktop`, `mobile`), extra evidence checks: `{name, kind: "builtin"}` (implemented in `scripts/release/release-checks.mjs`) or `{name, kind: "check-run", repository: "public", checkRun, workflow}` (a successful check run of that name on the released public commit, created by GitHub Actions (app id 15368) for a job of that name that itself succeeded, in a successful `push` run on `main` of exactly that workflow file in this repository; a `pull_request` run, even from a branch or fork named `main`, never counts). The Desktop route guard is mandatory in code whatever the list says. An unknown check fails the release. |

Readers fail closed: a missing, unreadable or malformed file, or any field of the
wrong type, admits no promotion. The private publisher also refuses an automatic
(`workflow_run`) promotion unless `autoProduction` is `true` or the run is a promoter's
one-button release, and before every
production write it re-reads the file on private `main`: any change stops a
running promotion.

`config/release-promoters.json` in this repository is the public copy of
`promoters`. Each promotion job's `if` embeds exactly that list
(`promoterGateExpression()` in `scripts/release/release-policy.mjs`, checked by
`scripts/release/release-policy.test.mjs`), so a non-listed actor's dispatch, or
a re-run of a listed actor's dispatch by someone else (`github.triggering_actor`),
never starts the job and never reaches a secret. The scripts then require the
private list to equal the public copy (`promotersDiverged` otherwise) and check
the actor id, login and re-run actor again. Change both lists in the same pair of
PRs.

Current promoters:

| Identity | Evidence (read-only, 2026-11-27) |
| --- | --- |
| `alexj11324` (183887963) | Owner. 832 of 848 `workflow_dispatch` runs in `aspectly-labs/Mikka` from 2026-10-26 to 2026-11-26 (the other 16 are `github-actions[bot]`). Claude Code, Codex and Cursor sessions act through this account's OAuth. |
| `devin-ai-integration[bot]` (158243242) | Devin. Authored 86 of the last 500 PRs and triggers `pull_request` runs; commits in all three repositories. No dispatch seen yet. |

Not listed: no `claude[bot]` or other Claude GitHub App activity was found;
`mikka-github[bot]` (325300657) only authors merge commits, and
`mikka-aspectly-labs[bot]` is the overlay-sync automation, so both are merge or
automation identities; `capy-ai[bot]` (last commit 2026-11-11) and `tembo[bot]`
(commits 2026-11-23/24, no runs) were not seen dispatching or authoring PRs.
No Antigravity identity was found.

### What each promotion checks, in order

Promotion jobs only start on `refs/heads/main`, and the promotion scripts also
require `GITHUB_WORKFLOW_REF` to be the workflow on `refs/heads/main` and
`GITHUB_WORKFLOW_SHA == GITHUB_SHA`. Those checks only prove that *main's own*
workflow file is running; they do not stop a repository writer from pushing a
branch with an edited workflow that leaves the checks out. The real boundary is
the identity behind the secrets: the Infisical OIDC identity
(`2cf9fa19-b9db-4c08-8ca0-b31859f2cbac`) must only trust tokens whose claims are
`ref: refs/heads/main` (and, for deployment, the `cloudflare-runtime-release`
environment and this workflow's `job_workflow_ref` on main). That binding is an
**owner action** in Infisical; until it is verified, treat a branch-edited
workflow as able to read the same secrets. The order of secrets is:

1. Job `if`: repository, `main`, and the committed promoter gate. No secret yet.
2. A read-only `mikka-cloud` contents token is minted from the existing source
   App (Infisical `GITHUB_APP_ID`/`GITHUB_APP_PRIVATE_KEY`), only to read the policy.
3. Evidence gates with that token and `github.token` only.
4. Only then deployment, signing, Expo or npm publication credentials.

Production (`pipeline-promote`): this run's real actor and re-run actor are
promoters on current private `main`; the named staging run is a successful
merge-triggered (`workflow_run`) run, or a `pipeline-stage` a promoter (actor and
re-run actor) dispatched on `main` that staged the CI build of exactly the commit
it was dispatched at, whose `pipeline` job deployed and uploaded
receipts, passed, was not rolled back, and is **still the current staging
baseline** (a later staging run or a `pipeline-rollback` makes it
unpromotable); it staged exactly `promote_source` and the producer's manifest;
`cloud_source_sha` is current private `main`; the candidate contains what
production serves (no downgrade); and every `requiredChecks.production` entry
passes. The private publisher re-checks the promoters, the staging evidence
(`stagingEvidence`) and the downgrade rule before any write.

Production (automatic, `workflow_run`): the public selector re-reads and
validates the policy at the operations commit it deploys, requires
`autoProduction: true` there, and applies the same daemon floor and
`requiredChecks.production` gates to the candidate's `sourceCommit` before any
deployment input is exported or credential read. Two manual gates are not run:
the current-staging-baseline check and the downgrade comparison. Both hold by
construction, because the workflow-level `cloudflare-application-deployment`
concurrency group runs this run's staging and production jobs with no other
deployment in between (so its own staging result is the current baseline), and
the candidate was `main` when staging selected it inside that group, and `main`
(protected, never rewritten) contains every commit production can already
serve.

The automatic selector holds production back (`status=not-ready`) instead of
failing the run when the evidence could still arrive for the same commit:

- a listed check-run has no successful run on the commit: still queued or
  running, not started, or finished as failure, cancelled or timed out. A
  check-run entry whose `checkRun` name or `workflow` path matches nothing is
  held back the same way, forever, not failed;
- npm `latest` is below the candidate's `MIN_DAEMON_VERSION`, or the npm registry
  did not answer (`npmLatestDaemon` returns undefined), which is held back the
  same way, not failed.

Production is then skipped, the run still succeeds and no failure issue is
filed. The select step writes a step summary with the reason, the cause code
and the recovery: dispatch `pipeline-promote` with that `pipeline_run` and
`promote_source` once the check passes or npm `latest` meets the floor. A check
that finished unsuccessfully is headed as a likely real failure and annotated
as an error; a pending or never-started one as a wait. Only these fail the
run: a `builtin` check the selector does not implement, a policy that fails its
schema or cannot be read (including a malformed `requiredChecks` entry),
`autoProduction` not `true` at the pinned operations commit, and every
integrity refusal (manifest, artifact, run or actor).

Desktop (a `desktop-release.yml` dispatch): the dispatcher and re-run actor are
promoters; the receipt is verified as before (a manual `pipeline:` receipt must
come from a promoter's `pipeline-promote`); then, after the hosted checkout and
before any Apple credential, `release-checks.mjs run desktop` runs the Desktop
UI API route contract (`desktop-route-guard`): `pnpm run
test:desktop-release-guard` from the product checkout being packaged, after
checking the exact public commit and hosted SHA. The script runs
`scripts/ui-api-routes.test.mjs` (every API route the official UI requests
exists on the server with its method) and the renderer request scanner's own
tests; the Desktop app keeps no client-side route list. It fails unless the TAP
summary shows at least three tests, all passed, none skipped, todo or
cancelled, and it passes `MIKKA_REQUIRE_OFFICIAL_UI=1`, which makes the
contract fail instead of skip without the hosted checkout. Then
every listed Desktop check runs. A product commit without that package script
cannot be released. Desktop never starts by itself from a deployment dispatch
(`gateway-observe`, `pipeline-promote`).

The retained iOS publishing procedure is under [Archived mobile OTA](#archived-mobile-ota).

npm daemon (`publish-daemon.yml`): a main push publishes to the `next` dist-tag
only. A promoter dispatch with `staged_run` publishes current main to `latest`
only if that run is a successful push run of this workflow that published, is in
main's history, and no daemon input path changed since
(`scripts/release/daemon-promotion.mjs`), and the dispatcher and re-run actor
are promoters on the private `main` list (read with the read-only token, which
must equal the public copy); the package checks run again, and `latest` never
moves backwards. **`latest` must move before production:** a production
candidate whose `MIN_DAEMON_VERSION` (`packages/protocol/src/device.ts`) is above
npm `latest` would refuse every installed daemon, so `pipeline-promote` refuses
it (`pipeline_daemon_latest_behind`); promote the daemon to `latest` first. This applies to every promotion, automatic
or manual (the selector reads the declaration at the start of a line in the
candidate commit and ignores comments).

### Cloud Services staging and promotion

Dispatch `cloud-services-stage` with the reviewed `cloud_source_sha` and the
original qualification run, attempt, and artifact. Once staging passes, any
listed promoter can dispatch `cloud-services-promote` with the same inputs,
the successful stage's run ID in `pipeline_run`, and its attempt in
`cloud_stage_attempt`. Promotion checks the staging receipt against the active
staging deployment and requires the candidate to contain the production
baseline. Use `cloud-services-production` only during a production incident.

### Break-glass phases that bypass the staging evidence

These `cloudflare-app-deploy.yml` `deploy-application` phases still write
production without a staged pipeline run or the `autoProduction` flag:
`service-production` (per-service release from `service-release.json`),
`production-web`, `production-api`, `production-*` in general, and
`cloud-services-production`. They carry none of the `pipeline-promote` evidence,
so they stay **owner-only** (Alex, 2026-11-27), and so do `eve-retire` (stops
production Eve hosts) and `gateway-observe` (runs funded model acceptance and
chains the E2B runtime release): the job `if` and the private operator require
`alexj11324` as both actor and re-run actor (`BREAK_GLASS_PHASES` in
`scripts/release/release-policy.mjs`). Agents promote through `pipeline-promote` or `cloud-services-promote`. The remaining manual phases (`stage-*`, `gateway-prepare`,
`service-stage`, `cloud-services-stage`, `pipeline-stage`, `pipeline-rollback`)
need any promoter, on a reviewed operations commit.
`gateway-observe` and `service-production` still chain the E2B runtime release
by itself (not Desktop). Use them only for recovery, and record why.

### Rebuild main with the current overlay pin

A build's UI overlay is fixed when it is built, and staging admits only a build
whose overlay equals the current `deploy-build-inputs.json` `overlaySource`. To
build current `main` with the current pin without waiting for a merge, a promoter
or the release bot (`mikka-aspectly-labs[bot]`) dispatches the build workflow on
`main` with no overlay input:

```sh
gh workflow run cloudflare-api-image.yml --repo aspectly-labs/Mikka --ref main
```

It builds `main` HEAD (it refuses if `main` moved before planning), and its
completion starts staging like a merge. A promoter's rebuild then follows
`autoProduction` (or, with `-f release=production`, is a [one-button release](#one-button-release)); the release bot's only stages (production waits for a
promoter's `pipeline-promote`). Never re-run a build: a re-run deletes
the earlier attempt's artifacts, and a re-run attempt of a rebuild is not
accepted. Decision
[2026-12-01-1200](../design/decisions/2026-12-01-1200-rebuild-main-with-current-pin.md).

### One-button release

A promoter releases current `main` with the current overlay pin to production and
Desktop with one dispatch:

```sh
gh workflow run cloudflare-api-image.yml --repo aspectly-labs/Mikka --ref main -f release=production
```

The run is named `Release main to production`. Its completion stages `main`; the
staging run then promotes production as `autoProduction: true` would, through every
same gate (required checks, daemon floor, no downgrade, the private re-read before
each write), and the promotion chains the Desktop release. The deployment run ends
with a `release-summary` job: what staging and production did, what
`/mikka/api/version` serves, and whether Desktop starts. A candidate that is not ready
yet is held back and stays promotable with `pipeline-promote`. Only a promoter, in the
committed list and the private policy, as dispatcher and re-run actor, gets
production; the release bot's rebuild only stages whatever it asks for. Decision
[2026-12-01-1500](../design/decisions/2026-12-01-1500-one-button-release-main.md).

The Desktop workflow retains the verified, notarized installer candidate for
seven days. If GitHub publication fails, rerun the failed `publish` job within
that window to reuse the same installers and version. The job rechecks production
Web before publishing. The Desktop run and its resulting GitHub Release complete
the one-button release.

For a served commit whose workflow files differ from current `main`, GitHub
requires `Workflows: write` as well as `Contents: write`. Install a dedicated
Desktop release GitHub App on the public Mikka repository with those repository
permissions. Set the repository variable `DESKTOP_RELEASE_APP_ID` and store
`DESKTOP_RELEASE_APP_PRIVATE_KEY` in Infisical `prod:/platform`. The publication
job runs on `main`, reads the key via the existing OIDC identity and mints a
short-lived token
for the current repository. Without that configuration, the job uses its normal
`GITHUB_TOKEN`, which GitHub accepts when the workflow files match.

### Promote while paused (owner or agent)

1. Pick a successful run of `cloudflare-app-deploy.yml` whose `pipeline` job
   staged the candidate (`pipeline-production` shows skipped) and that is still
   the latest staging writer, and the commit it staged (its head SHA). Check
   staging yourself. If there is none (main has not been merged since, or the
   last staging run failed before any write), stage current `main` yourself:

   ```sh
   gh workflow run cloudflare-app-deploy.yml --repo aspectly-labs/Mikka --ref main \
     -f phase=pipeline-stage -f cloud_source_sha=<mikka-cloud main> \
     -f qualification_run=0 -f qualification_artifact=0
   ```

   Leave `release_run` empty: the run stages the CI build of the `main` commit it
   was dispatched at (decision
   [2026-12-01-0900](../design/decisions/2026-12-01-0900-dispatched-staging-promotable.md)).
   If `main` moves on before it leaves the deployment queue it stages nothing
   (`superseded`). A `release_run` replay of any other build is not promotable.
2. As a listed promoter, dispatch on `main`:

   ```sh
   gh workflow run cloudflare-app-deploy.yml --repo aspectly-labs/Mikka --ref main \
     -f phase=pipeline-promote -f pipeline_run=<run> -f promote_source=<commit> \
     -f cloud_source_sha=<mikka-cloud main> -f qualification_run=0 -f qualification_artifact=0
   ```

   (`qualification_*` are required by the form; `pipeline-*` phases ignore them.)
3. After production is verified, dispatch `desktop-release.yml` on `main` with
   `cloudflare_receipt: pipeline:<promotion run id>:<attempt>`.

Agents use the same commands through their own identity (Devin) or the owner's
OAuth. Do not re-run someone else's promotion run: a re-run by a non-promoter is
refused.

**When a candidate cannot be promoted.** A staging run that failed before any
write (`artifacts`, `existing-resources`) is not retried by re-running it (a
re-run erases the receipt the gate reads); dispatch a fresh `pipeline-stage`
(step 1), which becomes the promotable writer. A failure after a write still
needs recovery first. A promotion also requires the
candidate's overlay to equal the current `deploy-build-inputs.json`
`overlaySource`, so merging an overlay-sync PR after a candidate was staged makes
that candidate unpromotable; restaging the same build does not help (its overlay
is fixed when it is built), so rebuild `main` with the current pin (above); its
staging run then becomes the candidate. **Long pauses:** the receipt artifacts
are kept 90 days. Once the production or staging baseline's receipts expire,
`priorDeployment` fails closed; recover with the existing reviewed bootstrap
(`stage-all` for staging) before promoting.

The Desktop and runtime verifiers read `https://app.aspectlylabs.com/mikka/api/version`.
It is a known flake: on 2026-11-27 it briefly answered
`{"error":"deploymentVersionUnavailable"}` (HTTP 200) before answering build
`01a4a7dcd076`, overlay `24d3aa2a` again. `readProductionVersion` retries only
that unavailability or a non-200, four requests in total with 2, 4 and 8 second
backoff (it skips the shared reader's immediate 503 retries), then fails closed;
an answer that names a build is final.

Production at the pause is deployment run 45913824441 (`main` `0e259f65f`,
services built at `01a4a7dcd076`, UI overlay `24d3aa2a`). It was not rolled back.

### Before setting `autoProduction` back to `true`

Each must exist and pass, listed in `requiredChecks` where it is a check, with
evidence linked in the `mikka-cloud` PR that flips the flag:

- the Desktop UI API route contract in release CI with the hosted checkout (now
  mandatory in `desktop-release.yml`);
- browser end-to-end tests on hosted UI pull requests;
- a smoke test of the signed Desktop build before publication;
- a Desktop beta channel with staged rollout;
- the private publisher's own checks that the candidate is still the current
  staging baseline and that every `requiredChecks.production` check run passed
  (today only the public selector enforces these, before the private publisher
  re-checks the promoters, the staging evidence and the downgrade rule);
- the Infisical OIDC identity bound to `refs/heads/main` claims (owner action, above);
- the daemon floor check (`MIN_DAEMON_VERSION` against npm `latest`) in the private
  publisher too, not only in the public selector.
- a held-back automatic promotion (`not-ready`) opens, or updates, one
  "production held back" issue naming the run, the check and the recovery
  dispatch, so it is not visible only in a green run's step summary.

### Archived mobile OTA

**Historical reference only.** These were the three phases of `mobile-next-update.yml`.

| Phase | Who | Needs | Publishes to |
| --- | --- | --- | --- |
| `stage` (default) | any repository writer | nothing from the policy | EAS branch `next-staging`, which neither the `next` nor the `production` channel may serve; uploads `mobile-ota-stage-<run>-<attempt>` |
| `publish` | a promoter | `mobileProduction: true` | `next` users directly |
| `promote` | a promoter | a readable policy and a promoter's successful `stage` run | republishes that run's exact update group to `next` |

`publish` and `promote` read the policy before any other secret, then re-read it
(the blob must not have changed) and run the listed mobile checks right before
`EXPO_TOKEN`. `promote` requires a stage run of this workflow on `main`, started
and not re-run by others than promoters, whose workflow commit is in main's
history, whose receipt names the same `hosted_ui_ref`, runtime and platform, and
whose update group `eas update:view` still shows on `next-staging`. It then
re-verifies that app revision and runs `eas update:republish --group <staged
group> --destination-branch <next branch>`.

There is **no build today whose channel maps to `next-staging`**, so a staged OTA
cannot be run on a device yet. Until one exists, checking a staged update means
its stage run's own checks plus `eas update:view <group>`. The intended method is
an EAS build profile (for example `next-staging`, `channel: next-staging`)
installed through internal TestFlight.

Before setting `mobileProduction` back to `true`, these items must pass:

- an end-to-end mobile smoke test on the release build, run against the staged
  update before it reaches `next`;
- a staged OTA rollout channel (`--rollout-percentage` on `next`, or an
  equivalent staged channel) with a documented stop/rollback step.

## What current docs are authoritative?

Read in this order for an active engineering operation: `AGENTS.md`, [documentation index](../README.md), this page, relevant active design/operations references, and **latest main source plus the actual current #1953/#1954 release selection**. Dated audits, archived screenshots, older handoffs and `docs/design/decisions.md` are historical context only. Remove obsolete records once their active references are replaced; preserve current security, migration, recovery and release evidence.

**Repo size caveat:** Removing tracked history documents reduces a working tree or checkout size, but does not erase prior Git objects or necessarily reduce the repository size reported by GitHub. Never force-push rewritten shared Git history just to shrink it.
