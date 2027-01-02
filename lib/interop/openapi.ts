import { HOSTED_API_FLOOR, HOSTED_API_VERSION, UPDATE_REQUIRED_STATUS } from '@mikka/protocol/version'
import { BASE_PATH, withBasePath } from '@/lib/base-path'
import { API_SCOPES, READ_ONLY_API_SCOPES } from '@/lib/tokens/format'
import { buildInteropPaths } from './openapi-paths'
import {
  buildInteropComponents,
  HEADER_API_FLOOR,
  HEADER_API_VERSION,
  HEADER_IDEMPOTENCY_KEY,
  HEADER_REQUEST_ID,
  type OpenApiObject,
} from './openapi-schemas'

const INTEROP_OPENAPI_VERSION = '3.1.0' as const

function normalizeServerUrl(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '')
  if (BASE_PATH && trimmed.endsWith(BASE_PATH)) return trimmed
  return `${trimmed}${BASE_PATH}`
}

/** Deterministic OpenAPI 3.1.0 specification covering all public `/api/v1/**` routes and `/api/mcp`. */
export function buildInteropOpenApiSpec(origin: string): OpenApiObject {
  const serverUrl = normalizeServerUrl(origin)
  return {
    openapi: INTEROP_OPENAPI_VERSION,
    info: {
      title: 'Mikka Developer API',
      version: String(HOSTED_API_VERSION),
      summary: 'Public Workspace Interop REST API (/api/v1) and Streamable HTTP MCP Server (/api/mcp).',
      description: [
        'Programmatic access to Mikka Threads, Bots, Artifacts, Shared Drive, Resource Access Grants, and Streamable HTTP MCP.', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI overview text, not SQL
        `Send \`${HEADER_API_VERSION}: ${HOSTED_API_VERSION}\` on requests and \`${HEADER_IDEMPOTENCY_KEY}\` on retries of mutating operations.`,
        `Responses echo \`${HEADER_REQUEST_ID}\`, \`${HEADER_API_VERSION}\`, and \`${HEADER_API_FLOOR}\`.`,
      ].join(' '),
    },
    servers: [{ url: serverUrl, description: 'Mikka API server' }],
    tags: [
      { name: 'Discovery', description: 'Machine-readable API schema and LLM documentation.' },
      { name: 'Identity', description: 'Bearer credential verification.' },
      { name: 'Threads', description: 'Create, list, read, and message workspace threads.' },
      { name: 'Bots', description: 'Discover Bots and exchange peer messages.' }, // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag metadata, not SQL
      { name: 'Artifacts', description: 'List and read versioned thread artifacts.' }, // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag metadata, not SQL
      { name: 'Drive', description: 'Compare-and-swap shared Drive folders and files.' },
      { name: 'Grants', description: 'Manage explicit bot, run, and service access grants.' },
      { name: 'MCP', description: 'Streamable HTTP Model Context Protocol endpoint.' },
    ],
    paths: buildInteropPaths(),
    components: buildInteropComponents(BASE_PATH),
  }
}

/** Concise Markdown documentation for AI agents and developers (`GET /api/v1/llms.txt`). */
export function renderInteropLlmsTxt(origin: string): string {
  const serverUrl = normalizeServerUrl(origin)
  const openApiUrl = `${serverUrl}/api/v1/openapi.json`
  const mcpUrl = `${serverUrl}/api/mcp`
  const oauthResourceUrl = `${serverUrl}/.well-known/oauth-protected-resource`
  const mcpConfig = JSON.stringify({ mcpServers: { mikka: { url: mcpUrl } } }, null, 2)

  return [
    '# Mikka Developer API & MCP',
    '',
    `> Base URL: \`${serverUrl}\``,
    `> OpenAPI 3.1.0: ${openApiUrl}`,
    `> MCP OAuth Discovery: ${oauthResourceUrl}`,
    '',
    '## Authentication',
    '',
    '- **Personal Access Token (`mkp_`)**: Workspace-scoped bearer token created in Settings -> API. Cookies never authenticate `/api/v1`.',
    `  - All scopes: \`${API_SCOPES.join('`, `')}\``,
    `  - Read-only scopes: \`${READ_ONLY_API_SCOPES.join('`, `')}\``,
    '- **Service Key (`mksvc_` / `mksvc_org_`)**: Non-human team workspace identity key. Authorized only by explicit resource grants; never inherits member access.',
    '- **MCP OAuth 2.1**: External MCP clients authenticate to `/api/mcp` via RFC 9728 discovery at `/.well-known/oauth-protected-resource`.',
    '',
    '## Standard Headers & Error Contract',
    '',
    '- `Authorization: Bearer <mkp_... | mksvc_...>`',
    `- \`${HEADER_API_VERSION}: ${HOSTED_API_VERSION}\` (server floor: \`${HOSTED_API_FLOOR}\`; invalid or unsupported versions return HTTP \`${UPDATE_REQUIRED_STATUS}\` with \`error: "update_required"\`).`,
    `- \`${HEADER_IDEMPOTENCY_KEY}: <key>\` on mutating requests; reuse across retries of the same intent and rotate when changing input.`,
    `- Every response echoes \`${HEADER_REQUEST_ID}\`, \`${HEADER_API_VERSION}\`, and \`${HEADER_API_FLOOR}\`.`,
    '- Structured errors follow `MikkaErrorContract` (`code`, `category`, `httpStatus`, `retryable`, `requestId`, single `primaryAction`) or interop refusal codes (`interop_not_found`, `interop_invalid_request`, `interop_scope_required`, `interop_drive_conflict`).',
    '',
    '## Public Endpoints',
    '',
    '- `GET /api/v1/openapi.json` — OpenAPI 3.1.0 specification (public)',
    '- `GET /api/v1/llms.txt` — This documentation guide (public)',
    '- `GET /api/v1/me` — Verify `mkp_` or `mksvc_` credential and inspect principal/scopes',
    '- `GET /api/v1/threads` — List readable threads (`threads:read`)',
    '- `POST /api/v1/threads` — Create and dispatch a direct thread (`threads:write`, `mkp_` only)',
    '- `GET /api/v1/threads/{runId}/messages` — Read masked thread attempts and messages (`threads:read`)',
    '- `POST /api/v1/threads/{runId}/messages` — Send or steer a thread message (`threads:write`)',
    '- `GET /api/v1/threads/{runId}/stream` — Stream live thread updates over SSE (`threads:read`)',
    '- `POST /api/v1/threads/{runId}/stop` — Stop an active thread (`threads:write`, `mkp_` only)',
    '- `GET /api/v1/bots` — List discoverable Bots (`bots:read`)', // semantic-lint-allow: no-direct-tenant-sql — llms.txt markdown documentation, not SQL
    '- `GET /api/v1/bots/{botId}/messages` — Read masked Bot chat messages (`bots:read`)', // semantic-lint-allow: no-direct-tenant-sql — llms.txt markdown documentation, not SQL
    '- `POST /api/v1/bots/{botId}/messages` — Send peer message to a Bot (`bots:write`)', // semantic-lint-allow: no-direct-tenant-sql — llms.txt markdown documentation, not SQL
    '- `GET /api/v1/artifacts` — List readable artifacts (`artifacts:read`)', // semantic-lint-allow: no-direct-tenant-sql — llms.txt markdown documentation, not SQL
    '- `GET /api/v1/artifacts/{artifactId}` — Read artifact version content (`artifacts:read`)', // semantic-lint-allow: no-direct-tenant-sql — llms.txt markdown documentation, not SQL
    '- `GET /api/v1/drive/volumes` — List shared Drive folders and files (`drive:read`)',
    '- `PUT /api/v1/drive/volumes` — Write/delete a file in the default scope folder (`drive:write`)',
    '- `GET /api/v1/drive/volumes/{volumeId}/files` — List or read files in a specific volume (`drive:read`)',
    '- `PUT /api/v1/drive/volumes/{volumeId}/files` — Write/delete a file in a specific volume (`drive:write`)',
    '- `GET /api/v1/grants/{kind}/{resourceId}` — List bot/run/service grants (`grants:read`, `mkp_` only)',
    '- `PUT /api/v1/grants/{kind}/{resourceId}` — Create or replace a grant (`grants:write`, owner `mkp_` only)',
    '- `DELETE /api/v1/grants/{kind}/{resourceId}/{subjectKind}/{subjectId}` — Revoke a grant (`grants:write`, `mkp_` only)',
    '- `GET | POST | DELETE /api/mcp` — Streamable HTTP MCP server (also exposes interop tools including `read_run_diff`)',
    '',
    '## Connect an MCP Client',
    '',
    `Configure your Streamable HTTP MCP client with \`${mcpUrl}\` (OAuth 2.1 metadata is served at \`${oauthResourceUrl}\`):`,
    '',
    '```json',
    mcpConfig,
    '```',
    '',
    '## Quickstart (`curl`)',
    '',
    '```bash',
    '# 1. Verify your bearer token and inspect scopes',
    `curl -sS "${serverUrl}/api/v1/me" \\`,
    '  -H "Authorization: Bearer $MIKKA_TOKEN" \\',
    `  -H "${HEADER_API_VERSION}: ${HOSTED_API_VERSION}"`,
    '',
    '# 2. List readable threads',
    `curl -sS "${serverUrl}/api/v1/threads?limit=10" \\`,
    '  -H "Authorization: Bearer $MIKKA_TOKEN" \\',
    `  -H "${HEADER_API_VERSION}: ${HOSTED_API_VERSION}"`,
    '',
    '# 3. Create a thread with an idempotency key',
    `curl -sS -X POST "${serverUrl}/api/v1/threads" \\`,
    '  -H "Authorization: Bearer $MIKKA_TOKEN" \\',
    '  -H "Content-Type: application/json" \\',
    `  -H "${HEADER_API_VERSION}: ${HOSTED_API_VERSION}" \\`,
    `  -H "${HEADER_IDEMPOTENCY_KEY}: $(uuidgen)" \\`,
    '  -d \'{"message":"Summarize recent workspace status"}\'',
    '```',
    '',
    `Path prefix: \`${withBasePath('/api/v1')}\``,
    '',
  ].join('\n')
}
