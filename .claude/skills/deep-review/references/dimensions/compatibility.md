---
id_prefix: compat
verify: true
skip_when: no API contract, runtime, tenancy, UI/i18n, or deploy config touched
---

# Compatibility

Ensure the change works across every surface, edition, tenancy, and released client Mikka supports — not only the author's local configuration.

## Mikka Compatibility Matrix

| Axis | Variants to Verify |
| --- | --- |
| **Edition** | Mikka Cloud vs self-hosted open-source (one UI across both; fail closed on missing workbench providers; headless fallback `apps/frontend/src/headless.ts`) |
| **Hosted API contract** | `HOSTED_API_VERSION` / `HOSTED_API_FLOOR` (`docs/design/decisions/2026-11-20-1300-hosted-api-compatibility.md`) between `Mikka` engine and `Mikka-frontend` / installed clients |
| **Clients & daemon** | Web (desktop + narrow layouts), Electron Desktop (`apps/desktop/`), shared `/api/mobile` contracts (native iOS archived), and already-released `@mikka/daemon` / `@mikka/protocol` clients |
| **Tenancy** | Personal workspace vs Team workspace (member, admin, read-only/revoked) |
| **Runtime** | Node API server vs Cloudflare Workers (`cloudflare/` — no local filesystem persistence, CPU/subrequest limits) vs E2B cloud sandboxes |
| **Theme & Locale** | Light & Dark parity; `messages/zh-CN.json` and `messages/en.json` parity (`pnpm i18n:check`) |

## Quick checklist

- **Breaking API / protocol changes**: deleting, renaming, or narrowing fields on routes or `@mikka/protocol` payloads still called by released desktop, daemon, `/api/mobile`, or `Mikka-frontend` builds without bumping `HOSTED_API_VERSION`/`FLOOR` or preserving backward-compatible fallback (`2026-11-20-1300-hosted-api-compatibility.md`).
- **Cloud vs self-hosted drift**: logic assuming Cloud-only infrastructure/secrets without clean self-hosted behavior, or splitting UI behavior between Cloud and self-hosted (`AGENTS.md`).
- **Missing workbench providers**: silently succeeding or returning misleading fallbacks instead of failing closed when a required workbench provider is absent.
- **Tenancy blindness**: queries, settings, or switches assuming personal workspace while ignoring team workspace scope (or vice versa), including team switch `团队权限 › 订阅与 API Key` semantics.
- **Worker-hostile code**: local filesystem writes, process-global mutable state assumed across requests, or Node-only APIs inside `cloudflare/` Workers.
- **i18n & copy parity**: new message keys added to only one locale (`messages/zh-CN.json` vs `messages/en.json`), business literals hardcoded into `messages/*.json`, or banned terminology (`会话`, "Conversation") introduced.

## Rule sources (deep mode)

- `docs/design/decisions/2026-11-20-1300-hosted-api-compatibility.md`
- `docs/engineering/HANDBOOK.md#breaking-contracts-and-database-migrations`
- `docs/operations/build-source-of-truth.md`
- `scripts/check-i18n.mjs`

## How to check

1. For every removed/renamed route, field, or protocol type: search repo callers AND check whether released daemon/desktop/`Mikka-frontend` versions still invoke it.
2. Trace changed reads/writes through both personal and team workspace scopes, and through Cloud vs self-hosted configuration.
3. For `cloudflare/` edits, confirm zero Node-only fs/state assumptions.
4. For `messages/*.json` edits, verify key parity and glossary compliance across locales.

## Violations

- Any matrix cell demonstrably broken or silently misbehaving because of this diff.
- Uncoordinated breaking change across `HOSTED_API_VERSION`/`FLOOR` or `@mikka/protocol`.

## Not violations

- Matrix axes genuinely unreachable by the touched module (e.g., a pure DB migration has no Light/Dark check).
- Breaking changes explicitly coordinated with `HOSTED_API_VERSION`/`FLOOR` bump and documented rollout window.
