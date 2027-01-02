import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { errorCatalog } from '@/lib/primitives/error-catalog'
import { API_SCOPES } from '@/lib/tokens/format'
import { INTEROP_ERRORS } from './errors'

export type OpenApiObject = Record<string, unknown>

export const HEADER_REQUEST_ID = 'X-Request-Id'
export const HEADER_API_VERSION = 'X-Mikka-Api-Version'
export const HEADER_API_FLOOR = 'X-Mikka-Api-Floor'
export const HEADER_IDEMPOTENCY_KEY = 'Idempotency-Key'

const ERROR_CODES = Object.keys(errorCatalog)
const ERROR_CATEGORIES = [...new Set(Object.values(errorCatalog).map(rule => rule.category))]
const ERROR_ACTIONS = [...new Set(Object.values(errorCatalog).flatMap(rule => rule.actions))]
const INTEROP_ERROR_CODES = ['authRequired', ...Object.keys(INTEROP_ERRORS)]

const uuid = { type: 'string', format: 'uuid' } as const
const isoDateTime = { type: 'string', format: 'date-time' } as const
const nullableString = { type: ['string', 'null'] } as const
const nullableUuid = { type: ['string', 'null'], format: 'uuid' } as const

export const STANDARD_RESPONSE_HEADERS: OpenApiObject = {
  [HEADER_REQUEST_ID]: { $ref: '#/components/headers/RequestId' },
  [HEADER_API_VERSION]: { $ref: '#/components/headers/MikkaApiVersion' },
  [HEADER_API_FLOOR]: { $ref: '#/components/headers/MikkaApiFloor' },
}

export const IDEMPOTENT_RESPONSE_HEADERS: OpenApiObject = {
  ...STANDARD_RESPONSE_HEADERS,
  [HEADER_IDEMPOTENCY_KEY]: { $ref: '#/components/headers/IdempotencyKey' },
}

function coreSchemas(): OpenApiObject {
  return {
    MikkaErrorPrimaryAction: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ERROR_ACTIONS },
        target: { type: 'string', description: 'Optional safe relative app route for recovery.' },
      },
    },
    MikkaErrorContract: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'category', 'httpStatus', 'retryable', 'primaryAction'],
      properties: {
        code: { type: 'string', enum: ERROR_CODES },
        category: { type: 'string', enum: ERROR_CATEGORIES },
        httpStatus: { type: 'integer' },
        retryable: { type: 'boolean' },
        resetAt: { type: ['string', 'null'], format: 'date-time' },
        sourceCode: { type: 'string' },
        requestId: { type: 'string' },
        param: { type: 'string' },
        primaryAction: { $ref: '#/components/schemas/MikkaErrorPrimaryAction' },
      },
    },
    MikkaErrorEnvelope: {
      type: 'object',
      required: ['error'],
      properties: { error: { $ref: '#/components/schemas/MikkaErrorContract' } },
    },
    InteropError: {
      type: 'object',
      required: ['error'],
      properties: {
        error: { type: 'string', enum: INTEROP_ERROR_CODES },
        detail: { type: 'string' },
        headDigest: { type: 'string' },
        headVersionId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
      },
    },
    UpgradeRequiredError: {
      type: 'object',
      required: ['error', 'minVersion', 'message', 'minApiVersion', 'cause'],
      properties: {
        error: { const: 'update_required' },
        minVersion: { type: 'string' },
        message: { type: 'string' },
        minApiVersion: { type: 'integer', minimum: 0 },
        cause: {
          type: 'object',
          required: ['code', 'version', 'minimum'],
          properties: {
            code: { type: 'string', enum: ['api_version_missing', 'api_version_invalid', 'api_version_below_floor'] },
            version: { type: ['integer', 'null'] },
            minimum: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    MeResponse: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['principalKind', 'workspaceId', 'userId', 'scopes', 'apiVersion'],
          properties: {
            principalKind: { const: 'account' },
            workspaceId: uuid,
            userId: { type: 'string' },
            scopes: { type: 'array', items: { type: 'string', enum: [...API_SCOPES] } },
            apiVersion: { const: HOSTED_API_VERSION },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['principalKind', 'workspaceId', 'serviceIdentityId', 'scopes', 'apiVersion'],
          properties: {
            principalKind: { const: 'service' },
            workspaceId: uuid,
            serviceIdentityId: uuid,
            scopes: { type: 'array', maxItems: 0, items: { type: 'string' } },
            apiVersion: { const: HOSTED_API_VERSION },
          },
        },
      ],
    },
  }
}

function threadSchemas(): OpenApiObject {
  return {
    ThreadSummary: {
      type: 'object',
      required: ['runId', 'rootRunId', 'issueId', 'status', 'title', 'ownedByOwner', 'updatedAt'],
      properties: {
        runId: uuid,
        rootRunId: uuid,
        threadId: uuid,
        botId: nullableUuid,
        environmentId: nullableUuid,
        issueId: nullableUuid,
        status: { type: 'string' },
        title: nullableString,
        ownedByOwner: { type: 'boolean' },
        updatedAt: isoDateTime,
      },
    },
    CreateThreadRequest: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 10000 },
        requestId: uuid,
        environmentId: uuid,
        botId: uuid,
        repositoryKeys: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: { type: 'string' } },
        repositoryKey: { type: 'string' },
        needsSpec: { type: 'boolean' },
        model: { type: 'object', additionalProperties: true },
        machine: { type: 'object', additionalProperties: true },
      },
    },
    CreateThreadResponse: {
      type: 'object',
      required: ['threadId', 'eventId', 'duplicate', 'botId', 'workspaceId', 'requestId', 'status'],
      properties: {
        threadId: uuid, eventId: uuid, duplicate: { type: 'boolean' }, botId: uuid, workspaceId: uuid, requestId: uuid,
        status: { const: 'accepted' }, environmentId: nullableUuid,
        model: { type: ['object', 'null'], additionalProperties: true },
        machine: { type: ['object', 'null'], additionalProperties: true },
      },
    },
    ThreadMessagesResponse: {
      type: 'object',
      required: ['rootRunId', 'latestRunId', 'attempts'],
      properties: {
        threadId: uuid, rootRunId: uuid, latestRunId: uuid,
        attempts: {
          type: 'array',
          items: {
            type: 'object',
            required: ['runId', 'attempt', 'status', 'summary', 'agentText', 'messages'],
            properties: {
              runId: uuid, attempt: { type: 'integer', minimum: 1 }, status: { type: 'string' }, summary: nullableString, agentText: { type: 'string' },
              messages: { type: 'array', items: { type: 'object', required: ['text', 'createdAt'], properties: { text: { type: 'string' }, createdAt: isoDateTime } } },
            },
          },
        },
      },
    },
    SendToThreadRequest: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 10000 },
        key: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$', description: 'Idempotency key (or pass Idempotency-Key header).' },
        delivery: { type: 'string', enum: ['queue', 'steer'] },
      },
    },
    SendToThreadResponse: {
      type: 'object',
      required: ['runId', 'continued'],
      properties: { threadId: uuid, runId: uuid, continued: { type: 'boolean' } },
    },
    StopThreadResponse: {
      type: 'object',
      required: ['threadId', 'stopped', 'alreadyIdle', 'stoppedRunIds', 'stoppedTurnId'],
      properties: {
        threadId: uuid,
        stopped: { type: 'boolean' },
        alreadyIdle: { type: 'boolean' },
        stoppedRunIds: { type: 'array', items: uuid },
        stoppedTurnId: nullableUuid,
      },
    },
  }
}

function botSchemas(): OpenApiObject {
  return {
    InteropBot: {
      type: 'object',
      required: ['id', 'name', 'publicRole', 'ownedByOwner'],
      properties: { id: uuid, name: { type: 'string' }, publicRole: { type: 'string' }, ownedByOwner: { type: 'boolean' } },
    },
    BotChatResponse: {
      type: 'object',
      required: ['botId', 'name', 'messages'],
      properties: {
        botId: uuid,
        name: { type: 'string' },
        messages: {
          type: 'array',
          items: {
            type: 'object',
            required: ['role', 'text', 'createdAt'],
            properties: { role: { type: 'string', enum: ['user', 'assistant'] }, text: { type: 'string' }, createdAt: isoDateTime },
          },
        },
      },
    },
    SendToBotRequest: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 10000 },
        key: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$', description: 'Idempotency key (or pass Idempotency-Key header).' },
      },
    },
    SendToBotResponse: {
      type: 'object',
      required: ['eventId', 'duplicate'],
      properties: { eventId: uuid, duplicate: { type: 'boolean' } },
    },
  }
}

function artifactDriveAndGrantSchemas(): OpenApiObject {
  return {
    InteropArtifact: {
      type: 'object',
      required: ['id', 'kind', 'title', 'runId', 'issueId', 'latestVersion', 'updatedAt'],
      properties: {
        id: uuid,
        kind: { type: 'string' },
        title: { type: 'string' },
        runId: nullableUuid,
        issueId: nullableUuid,
        latestVersion: { type: 'integer', minimum: 1 },
        updatedAt: isoDateTime,
      },
    },
    ArtifactDetailResponse: {
      allOf: [
        { $ref: '#/components/schemas/InteropArtifact' },
        {
          type: 'object',
          required: ['version', 'content', 'truncated'],
          properties: { version: { type: 'integer', minimum: 1 }, content: { type: 'string' }, truncated: { type: 'boolean' } },
        },
      ],
    },
    DriveListingResponse: {
      type: 'object',
      required: ['scope', 'scopeId', 'volume', 'volumes'],
      properties: {
        scope: { type: 'string', enum: ['bot', 'thread', 'environment', 'workspace'] },
        scopeId: uuid,
        volume: { type: ['object', 'null'], additionalProperties: true },
        volumes: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
    },
    DriveFileResponse: {
      type: 'object',
      required: ['scope', 'scopeId', 'volumeId', 'path', 'sha256', 'sizeBytes', 'headDigest', 'encoding', 'content'],
      properties: {
        scope: { type: 'string', enum: ['bot', 'thread', 'environment', 'workspace'] },
        scopeId: uuid,
        volumeId: { type: 'string' },
        path: { type: 'string' },
        sha256: { type: 'string' },
        sizeBytes: { type: 'integer', minimum: 0 },
        headDigest: { type: 'string' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        content: { type: 'string' },
      },
    },
    DriveWriteRequest: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'expectedDigest', 'mutationId'],
      properties: {
        scope: { type: 'string', enum: ['bot', 'thread', 'environment', 'workspace'] },
        scopeId: { type: 'string', maxLength: 64 },
        volumeId: { type: 'string' },
        path: { type: 'string', minLength: 1, maxLength: 1024 },
        content: { type: 'string', description: 'Omit to delete the path.' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        expectedDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        mutationId: { type: 'string', pattern: '^[A-Za-z0-9._:-]{8,128}$' },
      },
    },
    DriveWriteResponse: {
      type: 'object',
      required: ['scope', 'scopeId', 'volumeId', 'headVersionId', 'headDigest', 'replayed'],
      properties: {
        scope: { type: 'string', enum: ['bot', 'thread', 'environment', 'workspace'] },
        scopeId: uuid,
        volumeId: { type: 'string' },
        headVersionId: { type: 'string' },
        headDigest: { type: 'string' },
        replayed: { type: 'boolean' },
      },
    },
    AgentGrant: {
      type: 'object',
      required: ['subjectKind', 'subjectId', 'capabilities', 'expiresAt', 'createdAt'],
      properties: {
        subjectKind: { type: 'string', enum: ['bot', 'run', 'service'] },
        subjectId: uuid,
        capabilities: { type: 'array', items: { type: 'string', enum: ['canDiscover', 'canReadContent', 'canSteer'] } },
        expiresAt: { type: ['string', 'null'], format: 'date-time' },
        createdAt: isoDateTime,
      },
    },
    PutGrantRequest: {
      type: 'object',
      additionalProperties: false,
      required: ['subjectKind', 'subjectId', 'capabilities'],
      properties: {
        subjectKind: { type: 'string', enum: ['bot', 'run', 'service'] },
        subjectId: uuid,
        capabilities: { type: 'array', minItems: 1, items: { type: 'string', enum: ['canDiscover', 'canReadContent', 'canSteer'] } },
        expiresAt: { type: ['string', 'null'], format: 'date-time' },
      },
    },
  }
}

function errorResponse(description: string, schema: string | OpenApiObject): OpenApiObject {
  return {
    description,
    headers: STANDARD_RESPONSE_HEADERS,
    content: { 'application/json': { schema: typeof schema === 'string' ? { $ref: schema } : schema } },
  }
}

export function buildInteropComponents(basePath: string): OpenApiObject {
  return {
    securitySchemes: {
      personalAccessToken: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'mkp_<base64url>',
        description: `Workspace-scoped Personal Access Token (prefix \`mkp_\`). Available scopes: ${API_SCOPES.join(', ')}.`,
      },
      serviceKey: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'mksvc_<base64url>',
        description: 'Workspace service identity credential (prefix `mksvc_` or `mksvc_org_`). Authorized exclusively by explicit resource grants.',
      },
      mcpOAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'OAuth 2.1 access token',
        description: `OAuth 2.1 bearer token discovered via ${basePath}/.well-known/oauth-protected-resource for Streamable HTTP MCP clients.`,
      },
    },
    parameters: {
      MikkaApiVersionHeader: {
        name: HEADER_API_VERSION,
        in: 'header',
        required: false,
        description: `Hosted API protocol version. Send \`${HOSTED_API_VERSION}\`; versions below \`${HOSTED_API_FLOOR}\` or invalid values fail closed with HTTP 426.`,
        schema: { type: 'string', default: String(HOSTED_API_VERSION) },
      },
      RequestIdHeader: {
        name: HEADER_REQUEST_ID,
        in: 'header',
        required: false,
        description: 'Optional client correlation ID echoed on the response `X-Request-Id` header.',
        schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
      },
      IdempotencyKeyHeader: {
        name: HEADER_IDEMPOTENCY_KEY,
        in: 'header',
        required: false,
        description: 'Retry-safe idempotency key for mutating requests. Reuse across retries of the same intent; rotate when changing payload.',
        schema: { type: 'string', pattern: '^[\\x20-\\x7e]{1,255}$' },
      },
    },
    headers: {
      RequestId: { description: 'Sanitized caller correlation ID or server-generated `req_<uuid>`.', schema: { type: 'string' } },
      MikkaApiVersion: { description: 'Current hosted API version.', schema: { type: 'string', example: String(HOSTED_API_VERSION) } },
      MikkaApiFloor: { description: 'Minimum supported hosted API version.', schema: { type: 'string', example: String(HOSTED_API_FLOOR) } },
      IdempotencyKey: { description: 'Echoed request idempotency key when provided.', schema: { type: 'string' } },
    },
    schemas: {
      ...coreSchemas(),
      ...threadSchemas(),
      ...botSchemas(),
      ...artifactDriveAndGrantSchemas(),
    },
    responses: {
      BadRequest: errorResponse('Invalid request payload, headers, or parameters.', {
        oneOf: [{ $ref: '#/components/schemas/MikkaErrorEnvelope' }, { $ref: '#/components/schemas/InteropError' }],
      }),
      InteropBadRequest: errorResponse('Invalid interop request payload or parameters.', '#/components/schemas/InteropError'),
      Unauthorized: errorResponse('Missing, invalid, expired, or revoked bearer credential.', '#/components/schemas/InteropError'),
      Forbidden: errorResponse('Credential lacks the required scope or permission.', '#/components/schemas/InteropError'),
      NotFound: errorResponse('Resource does not exist or is not accessible to this credential.', '#/components/schemas/InteropError'),
      Conflict: errorResponse('Resource conflict or compare-and-swap digest mismatch.', '#/components/schemas/InteropError'),
      RequestPayloadTooLarge: errorResponse('Request body exceeds the allowed byte limit.', '#/components/schemas/MikkaErrorEnvelope'),
      PayloadTooLarge: errorResponse('Drive file exceeds the allowed byte limit.', '#/components/schemas/InteropError'),
      UpgradeRequired: errorResponse('Client API version is invalid or below the server floor.', '#/components/schemas/UpgradeRequiredError'),
    },
  }
}
