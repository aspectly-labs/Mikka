---
id_prefix: sec
verify: true
skip_when: lockfile/generated-only diff (NEVER skip for docs, copy, or skills — text leaks secrets and competitor internals)
calibration_exempt: true
---

# Security & Boundary Integrity

Injection, authorization, tenant isolation, credential boundaries, secret hygiene, and public/private repository boundaries. **Calibration-exempt**: report every credible vulnerability or hard boundary breach regardless of existing precedent or temporary lifespan.

## Quick checklist

- **SQL & JSONB injection**: raw SQL fragments or unsafe JSONB predicates bypassing `scripts/sql-safety-policy.mjs` and `lib/primitives/` parameterized helpers.
- **Route guards & tenant/workspace isolation**: new or modified API routes missing `define-route` / auth / membership guards (`scripts/route-guard-policy.mjs`) or DB queries missing workspace/user scoping compared to sibling routes.
- **Personal MCP non-shareability (`2026-11-27-1700`)**: a person's MCP server and credential may serve ONLY runs in threads that person started; zero share-to-workspace paths, grant tables, or cross-member execution leaks.
- **Model key boundary (`2026-11-27-1740`)**: personal API keys serve only that person's runs; team workspace connections serve workspace members under the team switch; zero key sharing/moving between personal and workspace scopes or grant tables.
- **Five-Tier Truth & env boundary (`docs/architecture/five-tier-truth.md`)**: zero raw `process.env` outside `lib/env/`; zero hardcoded hosts, model IDs, plan-name branches, or secrets.
- **Secrets, SSRF & log hygiene**: secrets live only in secret managers / workload delivery (never committed, written to local files, or printed); logs emit error name/code only (never tokens, full request bodies, or credentials); server-side fetches validate/allowlist user-controlled URLs (`lib/safe-url*`); shell/HTML sinks reject unsanitized input.
- **Public/private repo & competitor-source boundaries**:
  - Zero Web/Desktop/iOS UI source, CSS, fonts, hooks, or paid-library imports in public `Mikka` (`scripts/no-public-ui.test.mjs`).
  - Zero competitor file paths, bundle chunk names, offsets, or source quotes in public `Mikka` (`scripts/no-competitor-source.test.mjs`).
  - Zero private `mikka-cloud` secrets/ops leakage across the cloud boundary (`scripts/cloud-boundary-policy.mjs`).

## Rule sources (deep mode)

- `AGENTS.md` (Authority and boundaries, Core engineering invariants)
- `docs/architecture/five-tier-truth.md`
- `docs/operations/cloud-execution-and-secrets.md`
- `scripts/route-guard-policy.mjs`, `scripts/sql-safety-policy.mjs`, `scripts/cloud-boundary-policy.mjs`
- `scripts/no-public-ui.test.mjs`, `scripts/no-competitor-source.test.mjs`

## How to check

1. Trace every external input (HTTP params, headers, webhooks, tool arguments, daemon IPC, env) to SQL, shell, fetch, file-path, and log sinks.
2. Compare every touched route/query against two sibling routes for identical auth, workspace-scope, and personal-resource checks.
3. Verify MCP and model-key paths cannot cross user/workspace boundaries under `2026-11-27-1700` and `2026-11-27-1740`.
4. Scan added code, tests, comments, and prose for raw `process.env`, leaked credentials, UI/paid-library imports, or competitor source internals.

## Violations

- Any reachable injection, missing auth/tenant check, SSRF, secret leak, or raw `process.env` outside `lib/env/`.
- Any cross-user MCP or personal/workspace model-key leakage or grant-table addition.
- Any violation of `no-public-ui`, `no-competitor-source`, or `cloud-boundary-policy`.

## Not violations

- Inputs strictly constrained upstream by validated schema/enum at the trust boundary (verify and cite).
- Product-level conclusions citing a reference without private competitor internals (e.g., *"matches Capy's behavior"*, with zero competitor filenames, bundle names, offsets, or source quotes).
