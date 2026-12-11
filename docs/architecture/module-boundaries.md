# Backend module and package boundaries

This document is the Tier 1 contract for the modular-monolith backend, workspace packages, independent Cloudflare services, and standalone services. It is enforced by `pnpm check:architecture-boundaries`; when prose and the executable gate disagree, update both in the same pull request.

## Ownership zones

| Zone | Role | Dependency direction |
| --- | --- | --- |
| `app/`, `lib/`, `apps/api/`, `tests/` | Modular monolith application core and its owning integration tests | May consume shared packages through package exports; must not bypass those exports with relative paths |
| `packages/protocol` | Versioned wire contracts, shared schemas, IDs and platform-independent protocol primitives | Depends only on external libraries; must not reverse-depend on application, daemon, script or test implementation |
| `packages/daemon` | Device daemon runtime and public daemon client contracts | May consume `packages/protocol`; internals are owned by the daemon package and are not a public API for the monolith |
| `packages/eve-cloudflare-world` | Eve World adapter and queue transport implementation | Must not reverse-depend on the application core; shared runtime contracts move downward into this package or protocol |
| `packages/renderer-build` | Browser/desktop renderer build transforms shared by web and installed application builds | Build-time contracts only; must not reverse-depend on `apps/desktop` or `apps/frontend` implementation |
| `apps/desktop`, `apps/frontend`, `apps/eve` | Application/deployment units | May consume shared packages through declared dependencies and exports; application-to-application implementation imports require explicit architecture review |
| `cloudflare/*` | Independently deployed Workers/services, including manifestless Worker directories discovered from `wrangler.jsonc` and the Web release unit | May share contracts through a package only when that package is part of the service's actual install/build closure; otherwise existing source coupling is recorded as shrink-only debt |
| `services/*` | Independently built services | Same package/export rule as Cloudflare services |

## Executable rules

`node scripts/architecture-boundaries.mjs` parses TypeScript AST static imports, re-exports, dynamic imports and `require()` calls, including direct `createRequire(...)` factories and identifiers initialized from them; an alias is not a visibility bypass. It covers relative paths, the `@/` alias, package subpath imports, workspace manifests and package cycles. The gate fails on:

1. an in-repo package import not declared in the importer's `package.json`;
2. a package subpath missing from the owning package `exports` map or pointing at a missing file;
3. a new relative-path or alias import that crosses into another package/deployment unit;
4. a shared package reverse dependency into application, script, test, application-unit or independent-deployment implementation, including one laundered through package exports;
5. an independent deployment unit depending on an application unit or another deployment unit through package exports (relative source coupling is already rejected or recorded as shrink-only debt; exports must not become a bypass);
6. Node server builtins in browser application source;
7. a new package dependency cycle.

`node --test scripts/architecture-boundaries.test.mjs` contains positive examples and deliberate violations for each rule. `scripts/architecture-boundary-baseline.json` is a shrink-only ledger of debt present at the 2026-12-05 baseline. It exists to make new violations zero while historical violations are removed; it is not a permanent exemption. Do not add entries, increase counts, or use it to hide a new file/spec/importer/target pair. The gate also compares the ledger with the target branch ledger, so a change cannot pass by adding a violation and its baseline entry in the same PR. Remove stale entries in the same PR that removes the debt.

## Machine-readable dependency graph

`pnpm architecture:graph` serializes the same analyzer result as stable JSON. Use `pnpm architecture:graph --output <file>` for an audit artifact. The graph is generated, not a checked-in snapshot: it records the exact Git revision and dirty state, every package/deployment unit's ownership zone and dependency declarations, grouped importer→target edges, every source location that forms an edge, cyclic edges and current violation counts. Treat the JSON as evidence for analysis and remediation planning; the executable boundary gate remains the merge constraint.

Ownership zones are intentionally coarse and map to real deploy/ownership units: application monolith, shared contract, runtime integration package, device runtime package, browser application, desktop shell, application runtime, Cloudflare deployment unit, independent service and shared build-time renderer transforms. They do not create new packages or deployment units.

## Build and side-effect ownership

- `pnpm build:app` / `pnpm build:server` are the pure application compilation entries.
- `pnpm build` is the existing release-oriented orchestration entry: subscription-worker build, installation build, full typecheck, then the explicitly ordered database migration side effect. Migration remains a release side effect, never a cacheable pure-build output.
- `pnpm check:build-boundaries` is the executable contract for that separation. It rejects migrations or database configuration hidden inside pure build entrypoints and includes deliberate violation fixtures; it runs as part of `pnpm check:architecture-boundaries`.
- Nx (`nx.json`, `scripts/ci/graph.mjs`, `scripts/ci/select.mjs`) is the existing affected-task planner. It already derives reverse dependencies from real imports and marks `build`, `test`, `typecheck` and `check` uncached. Turborepo is therefore not introduced; adding a second task orchestrator would duplicate ownership without evidence of additional correctness.
- Database migration, deployment, real E2E, security checks and fault/recovery drills must run as real side-effecting acceptance and must never be represented as cache hits.

## Current remediation contract

The first enforced remediation slice fixed the missing `@mikka/eve → @mikka/protocol` dependency declaration and moved root-owned protocol consumers from source-relative imports to declared exports (`@mikka/protocol/task-mcp` and `@mikka/protocol/task-workspace-storage` were exported because they already had real cross-owner consumers). The task environment execution guard is likewise owned by `@mikka/protocol/task-env`: it is the shared interpretation of assignment `taskEnv`/`taskSecrets` fields for both the device runtime and the hosted control plane, not daemon-internal implementation. The disposable candidate-device acceptance harness is owned by `packages/daemon/acceptance`: it exercises device enrollment, bootstrap custody and daemon runtime internals, so it is not root E2B tooling even though the template builder hashes it as a build input. The Node-only Eve session-control wake correlation contract is owned by `@mikka/protocol` because it is a shared cross-runtime contract consumed by the application monolith and the Cloudflare World adapter. Pure loopback/internal host constants are likewise owned by `@mikka/protocol/host-constants`: they are versioned service/wire facts shared by the application core and Cloudflare deployment units whose release closure explicitly includes protocol inputs. LiteLLM public protocol-field projection, gateway-generation ID parsing and hosted-call identity encoding/decoding are owned by the corresponding `@mikka/protocol` exports because they are wire/correlation contracts shared by the application model gateway, API ingress and LiteLLM converter rather than application-internal implementation. The legacy daemon edge-cutoff classification and refusal contract is owned by `@mikka/protocol/daemon-edge-cutoff` because it is a versioned Web-standard wire/edge contract shared by the public Web gateway and private API ingress, not application-internal implementation; both deployment units declare their protocol dependency instead of importing application source. Release identity validation/composition remains application runtime ownership until the zero-install release-tooling protocol distribution contract exists; environment selection also remains in the application runtime. Independent Cloudflare services may consume only the protocol exports included in their actual install/build closure; zero-install operational scripts still require the versioned protocol distribution contract in MikkaUI #4 / Mikka #3484. Any remaining coupling outside that closure is recorded in the shrink-only ledger rather than hidden.

Daemon workspace metadata and build/test capabilities that already have cross-owner consumers must be consumed through explicit `@mikka/daemon` exports. The package metadata export is the single source of the daemon package version, `harness-pins` is the pinned harness catalogue fact, `build-cloud-worker` is the daemon-owned cloud-worker build capability, `install-capture-tools` is the daemon-owned pinned FFmpeg toolchain installer used by CI, `rpc-server` is the daemon RPC implementation contract used by exact protocol fixtures, and `test-mcp-client` is the explicit harness-test MCP client contract. These exports are private workspace ownership contracts, not browser SDK/runtime authorization.

The desktop package's privacy-preserving SQL query diagnostic harness is likewise test-only owned implementation. Cross-package diagnostic consumers use the explicit `@mikka/desktop/test/query-diagnostics` export rather than a relative path or a `createRequire` bypass; that export is a workspace test visibility contract, not desktop runtime or browser SDK authorization.

Desktop RPC output ownership is producer-side: `lib/desktop-rpc/output-schemas.ts` freezes stable vertical-slice output contracts under the compatibility policy in [desktop-rpc-contracts.md](desktop-rpc-contracts.md), while `scripts/check-desktop-output-schemas.mjs` is the shrink-only ledger. New RPC actions must either ship an output schema in the same change or make the unfrozen count grow, which the gate rejects; removing a frozen schema is always a violation. Runtime validation happens before wire encoding in ordinary and batched RPC dispatch, so schema drift fails closed as a server error instead of becoming an untyped client contract.
