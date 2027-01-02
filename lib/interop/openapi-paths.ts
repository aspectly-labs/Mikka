import { UPDATE_REQUIRED_STATUS } from '@mikka/protocol/version'
import {
  IDEMPOTENT_RESPONSE_HEADERS,
  STANDARD_RESPONSE_HEADERS,
  type OpenApiObject,
} from './openapi-schemas'

const BASE_HEADERS = [
  { $ref: '#/components/parameters/MikkaApiVersionHeader' },
  { $ref: '#/components/parameters/RequestIdHeader' },
] as const

const WRITE_HEADERS = [
  ...BASE_HEADERS,
  { $ref: '#/components/parameters/IdempotencyKeyHeader' },
] as const

const INTEROP_SECURITY = [{ personalAccessToken: [] }, { serviceKey: [] }] as const
const PAT_ONLY_SECURITY = [{ personalAccessToken: [] }] as const
const MCP_SECURITY = [{ mcpOAuth: [] }] as const

const COMMON_ERRORS: OpenApiObject = {
  '400': { $ref: '#/components/responses/InteropBadRequest' },
  '401': { $ref: '#/components/responses/Unauthorized' },
  '403': { $ref: '#/components/responses/Forbidden' },
  '404': { $ref: '#/components/responses/NotFound' },
  [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
}

const jsonResponse = (description: string, schema: OpenApiObject, idempotent = false): OpenApiObject => ({
  description,
  headers: idempotent ? IDEMPOTENT_RESPONSE_HEADERS : STANDARD_RESPONSE_HEADERS,
  content: { 'application/json': { schema } },
})

const jsonBody = (schemaRef: string, description: string): OpenApiObject => ({
  required: true,
  description,
  content: { 'application/json': { schema: { $ref: schemaRef } } },
})

const pathParam = (name: string, description: string, schema: OpenApiObject = { type: 'string', format: 'uuid' }): OpenApiObject =>
  ({ name, in: 'path', required: true, description, schema })

const queryParam = (name: string, description: string, schema: OpenApiObject, required = false): OpenApiObject =>
  ({ name, in: 'query', required, description, schema })

function discoveryAndIdentityPaths(): OpenApiObject {
  return {
    '/api/v1/openapi.json': {
      get: {
        operationId: 'getOpenApiSpec',
        tags: ['Discovery'],
        summary: 'OpenAPI 3.1.0 specification',
        description: 'Public machine-readable OpenAPI 3.1.0 document for Mikka Developer API v1 and Streamable HTTP MCP.',
        security: [],
        parameters: [...BASE_HEADERS],
        responses: {
          '200': jsonResponse('OpenAPI 3.1.0 document.', { type: 'object', additionalProperties: true }),
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
    },
    '/api/v1/llms.txt': {
      get: {
        operationId: 'getLlmsTxt',
        tags: ['Discovery'],
        summary: 'LLM-readable API and MCP guide',
        description: 'Concise plain-text Markdown reference covering authentication, /api/v1 endpoints, /api/mcp setup, and curl quickstarts.',
        security: [],
        parameters: [...BASE_HEADERS],
        responses: {
          '200': {
            description: 'Plain-text Markdown guide.',
            headers: STANDARD_RESPONSE_HEADERS,
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
    },
    '/api/v1/me': {
      get: {
        operationId: 'getCurrentPrincipal',
        tags: ['Identity'],
        summary: 'Verify bearer credential and inspect principal',
        description: 'Authenticates an `mkp_` Personal Access Token or `mksvc_` service key and returns its workspace, identity, scopes, and API version.',
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS],
        responses: {
          '200': jsonResponse('Authenticated principal metadata.', { $ref: '#/components/schemas/MeResponse' }),
          '401': { $ref: '#/components/responses/Unauthorized' },
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
    },
  }
}

function threadPaths(): OpenApiObject {
  return {
    '/api/v1/threads': {
      get: {
        operationId: 'listThreads',
        tags: ['Threads'],
        summary: 'List readable threads',
        description: 'List threads in the credential workspace that the principal may read (`threads:read` for `mkp_`, or explicit grants for `mksvc_`).',
        security: [...INTEROP_SECURITY],
        parameters: [
          ...BASE_HEADERS,
          queryParam('issueId', 'Optional task/issue UUID filter.', { type: 'string', format: 'uuid' }),
          queryParam('limit', 'Maximum rows to return (1–50, default 20).', { type: 'integer', minimum: 1, maximum: 50 }),
        ],
        responses: { '200': jsonResponse('Readable thread summaries.', { type: 'object', required: ['threads'], properties: { threads: { type: 'array', items: { $ref: '#/components/schemas/ThreadSummary' } } } }), ...COMMON_ERRORS },
      },
      post: {
        operationId: 'createThread',
        tags: ['Threads'],
        summary: 'Create and dispatch a thread',
        description: 'Submit a direct message to the workspace Bot (`threads:write`, `mkp_` PAT only). Supports retry-safe `Idempotency-Key` or body `requestId`.',
        security: [...PAT_ONLY_SECURITY],
        parameters: [...WRITE_HEADERS],
        requestBody: jsonBody('#/components/schemas/CreateThreadRequest', 'Direct thread creation payload.'),
        responses: {
          '202': jsonResponse('Thread submission accepted.', { $ref: '#/components/schemas/CreateThreadResponse' }, true),
          ...COMMON_ERRORS,
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { $ref: '#/components/responses/Conflict' },
          '413': { $ref: '#/components/responses/RequestPayloadTooLarge' },
        },
      },
    },
    '/api/v1/threads/{runId}/messages': {
      get: {
        operationId: 'readThreadMessages',
        tags: ['Threads'],
        summary: 'Read thread attempts and messages',
        description: 'Read masked thread attempts, messages, and agent output tail (`threads:read` or explicit grant).',
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS, pathParam('runId', 'Thread ID or any run UUID belonging to the thread.')],
        responses: { '200': jsonResponse('Masked thread transcript.', { $ref: '#/components/schemas/ThreadMessagesResponse' }), ...COMMON_ERRORS },
      },
      post: {
        operationId: 'sendThreadMessage',
        tags: ['Threads'],
        summary: 'Send a message to a thread',
        description: 'Queue or steer a working thread, or continue an ended thread (`threads:write` or explicit grant). Supply `key` or `Idempotency-Key`.',
        security: [...INTEROP_SECURITY],
        parameters: [...WRITE_HEADERS, pathParam('runId', 'Thread ID or any run UUID belonging to the thread.')],
        requestBody: jsonBody('#/components/schemas/SendToThreadRequest', 'Peer message to deliver to the thread.'),
        responses: {
          '202': jsonResponse('Message delivered or continuation started.', { $ref: '#/components/schemas/SendToThreadResponse' }),
          ...COMMON_ERRORS,
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/v1/threads/{runId}/stream': {
      get: {
        operationId: 'streamThread',
        tags: ['Threads'],
        summary: 'Stream live thread updates (SSE)',
        description: 'Subscribe to Server-Sent Events for masked thread messages, live chunks, and status changes (`threads:read` or explicit grant).',
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS, pathParam('runId', 'Thread ID or any run UUID belonging to the thread.'), queryParam('closeOnTerminal', 'Set to `1` to close the stream when the latest attempt reaches a terminal state.', { type: 'string', enum: ['1'] })],
        responses: {
          '200': { description: 'Server-Sent Events thread stream.', headers: STANDARD_RESPONSE_HEADERS, content: { 'text/event-stream': { schema: { type: 'string' } } } },
          ...COMMON_ERRORS,
        },
      },
    },
    '/api/v1/threads/{runId}/stop': {
      post: {
        operationId: 'stopThread',
        tags: ['Threads'],
        summary: 'Stop an active thread',
        description: 'Stop an active Foreman turn or Worker run on an owned thread (`threads:write`, `mkp_` PAT only). Idempotent when already idle.',
        security: [...PAT_ONLY_SECURITY],
        parameters: [...WRITE_HEADERS, pathParam('runId', 'Thread ID or any run UUID belonging to the thread.')],
        responses: {
          '200': jsonResponse('Thread stopped or already idle.', { $ref: '#/components/schemas/StopThreadResponse' }, true),
          ...COMMON_ERRORS,
          '400': { $ref: '#/components/responses/BadRequest' },
          '413': { $ref: '#/components/responses/RequestPayloadTooLarge' },
        },
      },
    },
  }
}

function botPaths(): OpenApiObject {
  return {
    '/api/v1/bots': { // semantic-lint-allow: no-direct-tenant-sql — OpenAPI route path literal, not SQL
      get: {
        operationId: 'listBots',
        tags: ['Bots'], // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag name, not SQL
        summary: 'List discoverable bots', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI summary text, not SQL
        description: 'List active Bots in the workspace visible to the principal (`bots:read` or explicit grant).', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI description text, not SQL
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS],
        responses: { '200': jsonResponse('Discoverable Bots.', { type: 'object', required: ['bots'], properties: { bots: { type: 'array', items: { $ref: '#/components/schemas/InteropBot' } } } }), ...COMMON_ERRORS }, // semantic-lint-allow: no-direct-tenant-sql — OpenAPI response schema, not SQL
      },
    },
    '/api/v1/bots/{botId}/messages': { // semantic-lint-allow: no-direct-tenant-sql — OpenAPI route path literal, not SQL
      get: {
        operationId: 'readBotMessages',
        tags: ['Bots'], // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag name, not SQL
        summary: 'Read Bot chat messages',
        description: 'Read masked messages from a Bot owner chat when authorized (`bots:read` or explicit grant).', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI description text, not SQL
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS, pathParam('botId', 'Bot UUID.'), queryParam('limit', 'Maximum messages to return (1–40).', { type: 'integer', minimum: 1, maximum: 40 })],
        responses: { '200': jsonResponse('Masked Bot chat transcript.', { $ref: '#/components/schemas/BotChatResponse' }), ...COMMON_ERRORS },
      },
      post: {
        operationId: 'sendBotMessage',
        tags: ['Bots'], // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag name, not SQL
        summary: 'Send a peer message to a Bot',
        description: 'Deliver idempotent peer evidence to a Bot and wake it for a turn (`bots:write` or explicit grant). Supply `key` or `Idempotency-Key`.', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI description text, not SQL
        security: [...INTEROP_SECURITY],
        parameters: [...WRITE_HEADERS, pathParam('botId', 'Bot UUID.')],
        requestBody: jsonBody('#/components/schemas/SendToBotRequest', 'Peer message for the Bot.'),
        responses: { '202': jsonResponse('Peer event recorded for the Bot.', { $ref: '#/components/schemas/SendToBotResponse' }), ...COMMON_ERRORS, '409': { $ref: '#/components/responses/Conflict' } },
      },
    },
  }
}

function artifactAndDrivePaths(): OpenApiObject {
  const driveScopes = { type: 'string', enum: ['bot', 'thread', 'environment', 'workspace'] }
  return {
    '/api/v1/artifacts': { // semantic-lint-allow: no-direct-tenant-sql — OpenAPI route path literal, not SQL
      get: {
        operationId: 'listArtifacts',
        tags: ['Artifacts'], // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag name, not SQL
        summary: 'List readable artifacts', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI summary text, not SQL
        description: 'List artifacts in the credential workspace (`artifacts:read` or explicit grant).', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI description text, not SQL
        security: [...INTEROP_SECURITY],
        parameters: [
          ...BASE_HEADERS,
          queryParam('runId', 'Optional run UUID filter.', { type: 'string', format: 'uuid' }),
          queryParam('issueId', 'Optional task/issue UUID filter.', { type: 'string', format: 'uuid' }),
          queryParam('limit', 'Maximum rows to return (1–100, default 20).', { type: 'integer', minimum: 1, maximum: 100 }),
        ],
        responses: { '200': jsonResponse('Readable artifacts.', { type: 'object', required: ['artifacts'], properties: { artifacts: { type: 'array', items: { $ref: '#/components/schemas/InteropArtifact' } } } }), ...COMMON_ERRORS }, // semantic-lint-allow: no-direct-tenant-sql — OpenAPI response schema, not SQL
      },
    },
    '/api/v1/artifacts/{artifactId}': { // semantic-lint-allow: no-direct-tenant-sql — OpenAPI route path literal, not SQL
      get: {
        operationId: 'readArtifact',
        tags: ['Artifacts'], // semantic-lint-allow: no-direct-tenant-sql — OpenAPI tag name, not SQL
        summary: 'Read artifact version content',
        description: 'Read one artifact version (latest when `version` is omitted; `artifacts:read` or explicit grant).', // semantic-lint-allow: no-direct-tenant-sql — OpenAPI description text, not SQL
        security: [...INTEROP_SECURITY],
        parameters: [...BASE_HEADERS, pathParam('artifactId', 'Artifact UUID.'), queryParam('version', 'Optional 1-based version number.', { type: 'integer', minimum: 1 })],
        responses: { '200': jsonResponse('Artifact metadata and bounded content.', { $ref: '#/components/schemas/ArtifactDetailResponse' }), ...COMMON_ERRORS },
      },
    },
    '/api/v1/drive/volumes': {
      get: {
        operationId: 'listDriveVolumes',
        tags: ['Drive'],
        summary: 'List shared Drive volumes and head entries',
        description: 'List folders and default folder entries for a Drive scope (`drive:read` or explicit grant).',
        security: [...INTEROP_SECURITY],
        parameters: [
          ...BASE_HEADERS,
          queryParam('scope', 'Shared Drive scope.', driveScopes, true),
          queryParam('scopeId', 'Target scope UUID (botId, runId, environmentId, or workspaceId).', { type: 'string' }),
          queryParam('prefix', 'Optional literal path prefix filter.', { type: 'string', maxLength: 1024 }),
        ],
        responses: { '200': jsonResponse('Drive volume listing and head entries.', { $ref: '#/components/schemas/DriveListingResponse' }), ...COMMON_ERRORS },
      },
      put: {
        operationId: 'writeDefaultDriveFile',
        tags: ['Drive'],
        summary: 'Write or delete a file in the default scope volume',
        description: 'Compare-and-swap file write using `expectedDigest` and `mutationId` (`drive:write` or explicit grant). Creates the default volume on first write.',
        security: [...INTEROP_SECURITY],
        parameters: [...WRITE_HEADERS],
        requestBody: jsonBody('#/components/schemas/DriveWriteRequest', 'Versioned Drive write payload.'),
        responses: {
          '200': jsonResponse('Drive write applied or replayed.', { $ref: '#/components/schemas/DriveWriteResponse' }),
          '409': { $ref: '#/components/responses/Conflict' },
          '413': { $ref: '#/components/responses/PayloadTooLarge' },
          ...COMMON_ERRORS,
        },
      },
    },
    '/api/v1/drive/volumes/{volumeId}/files': {
      get: {
        operationId: 'readDriveVolumeFiles',
        tags: ['Drive'],
        summary: 'List files or read a single file in a volume',
        description: 'Reads one file when `?path=` is given, otherwise lists the volume head entries (`drive:read` or explicit grant).',
        security: [...INTEROP_SECURITY],
        parameters: [
          ...BASE_HEADERS,
          pathParam('volumeId', 'Drive volume identifier.', { type: 'string' }),
          queryParam('path', 'File path to read; omit to list volume entries.', { type: 'string', maxLength: 1024 }),
          queryParam('prefix', 'Optional literal prefix when listing entries.', { type: 'string', maxLength: 1024 }),
          queryParam('encoding', 'Content encoding when reading a file.', { type: 'string', enum: ['utf8', 'base64'] }),
        ],
        responses: {
          '200': jsonResponse('Single file or volume listing.', {
            oneOf: [{ $ref: '#/components/schemas/DriveFileResponse' }, { $ref: '#/components/schemas/DriveListingResponse' }],
          }),
          '413': { $ref: '#/components/responses/PayloadTooLarge' },
          ...COMMON_ERRORS,
        },
      },
      put: {
        operationId: 'writeDriveVolumeFile',
        tags: ['Drive'],
        summary: 'Write or delete a file in a specific Drive volume',
        description: 'Compare-and-swap file write into the named volume (`drive:write` or explicit grant).',
        security: [...INTEROP_SECURITY],
        parameters: [...WRITE_HEADERS, pathParam('volumeId', 'Drive volume identifier.', { type: 'string' })],
        requestBody: jsonBody('#/components/schemas/DriveWriteRequest', 'Versioned Drive write payload.'),
        responses: {
          '200': jsonResponse('Drive write applied or replayed.', { $ref: '#/components/schemas/DriveWriteResponse' }),
          '409': { $ref: '#/components/responses/Conflict' },
          '413': { $ref: '#/components/responses/PayloadTooLarge' },
          ...COMMON_ERRORS,
        },
      },
    },
  }
}

function grantAndMcpPaths(): OpenApiObject {
  const grantKinds = { type: 'string', enum: ['thread', 'artifact', 'bot', 'task', 'chat'] }
  const subjectKinds = { type: 'string', enum: ['bot', 'run', 'service'] }
  return {
    '/api/v1/grants/{kind}/{resourceId}': {
      get: {
        operationId: 'listResourceGrants',
        tags: ['Grants'],
        summary: 'List agent and service grants on a resource',
        description: 'List bot, run, and service grants for a resource (`grants:read`, `mkp_` PAT of resource owner or workspace admin).',
        security: [...PAT_ONLY_SECURITY],
        parameters: [...BASE_HEADERS, pathParam('kind', 'Resource kind.', grantKinds), pathParam('resourceId', 'Resource UUID.')],
        responses: {
          '200': jsonResponse('Resource access grants.', {
            type: 'object',
            required: ['resource', 'grants'],
            properties: {
              resource: { type: 'object', required: ['kind', 'id'], properties: { kind: grantKinds, id: { type: 'string', format: 'uuid' } } },
              grants: { type: 'array', items: { $ref: '#/components/schemas/AgentGrant' } },
            },
          }),
          ...COMMON_ERRORS,
        },
      },
      put: {
        operationId: 'putResourceGrant',
        tags: ['Grants'],
        summary: 'Create or replace an agent or service grant',
        description: 'Grant `canDiscover`, `canReadContent`, or `canSteer` to a bot, run, or service identity (`grants:write`, resource owner `mkp_` PAT only).',
        security: [...PAT_ONLY_SECURITY],
        parameters: [...WRITE_HEADERS, pathParam('kind', 'Resource kind.', grantKinds), pathParam('resourceId', 'Resource UUID.')],
        requestBody: jsonBody('#/components/schemas/PutGrantRequest', 'Grant subject and capabilities.'),
        responses: {
          '200': jsonResponse('Created or updated grant.', { type: 'object', required: ['grant'], properties: { grant: { $ref: '#/components/schemas/AgentGrant' } } }),
          ...COMMON_ERRORS,
        },
      },
    },
    '/api/v1/grants/{kind}/{resourceId}/{subjectKind}/{subjectId}': {
      delete: {
        operationId: 'deleteResourceGrant',
        tags: ['Grants'],
        summary: 'Revoke an agent or service grant',
        description: 'Revoke one grant on a resource (`grants:write`, resource owner or workspace admin `mkp_` PAT).',
        security: [...PAT_ONLY_SECURITY],
        parameters: [
          ...BASE_HEADERS,
          pathParam('kind', 'Resource kind.', grantKinds),
          pathParam('resourceId', 'Resource UUID.'),
          pathParam('subjectKind', 'Granted subject kind.', subjectKinds),
          pathParam('subjectId', 'Granted subject UUID.'),
        ],
        responses: {
          '200': jsonResponse('Revocation outcome.', { type: 'object', required: ['revoked'], properties: { revoked: { type: 'boolean' } } }),
          ...COMMON_ERRORS,
        },
      },
    },
    '/api/mcp': {
      get: {
        operationId: 'openMcpStream',
        tags: ['MCP'],
        summary: 'Open Streamable HTTP MCP event stream',
        description: 'MCP Streamable HTTP SSE stream for authenticated OAuth 2.1 clients. Also exposes interop tools such as `read_run_diff`.',
        security: [...MCP_SECURITY],
        parameters: [...BASE_HEADERS],
        responses: {
          '200': { description: 'Server-Sent Events stream.', headers: STANDARD_RESPONSE_HEADERS, content: { 'text/event-stream': { schema: { type: 'string' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
      post: {
        operationId: 'sendMcpRpc',
        tags: ['MCP'],
        summary: 'Send Streamable HTTP MCP JSON-RPC message',
        description: 'Invoke Mikka MCP tools and protocol lifecycle requests over Streamable HTTP JSON-RPC 2.0.',
        security: [...MCP_SECURITY],
        parameters: [...BASE_HEADERS],
        requestBody: {
          required: true,
          description: 'MCP JSON-RPC 2.0 request or notification.',
          content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
        },
        responses: {
          '200': jsonResponse('MCP JSON-RPC 2.0 response.', { type: 'object', additionalProperties: true }),
          '202': { description: 'JSON-RPC notification accepted.', headers: STANDARD_RESPONSE_HEADERS },
          '401': { $ref: '#/components/responses/Unauthorized' },
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
      delete: {
        operationId: 'closeMcpSession',
        tags: ['MCP'],
        summary: 'Terminate Streamable HTTP MCP session',
        description: 'Close an active MCP Streamable HTTP session.',
        security: [...MCP_SECURITY],
        parameters: [...BASE_HEADERS],
        responses: {
          '200': { description: 'Session closed.', headers: STANDARD_RESPONSE_HEADERS },
          '401': { $ref: '#/components/responses/Unauthorized' },
          [String(UPDATE_REQUIRED_STATUS)]: { $ref: '#/components/responses/UpgradeRequired' },
        },
      },
    },
  }
}

export function buildInteropPaths(): OpenApiObject {
  return { ...discoveryAndIdentityPaths(), ...threadPaths(), ...botPaths(), ...artifactAndDrivePaths(), ...grantAndMcpPaths() }
}
