import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { enterprisePrincipal, type EnterprisePrincipal } from '../lib/enterprise/principal'
import { isMikkaErrorContract, type MikkaErrorContract } from '../lib/primitives/error-contract'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '../lib/primitives/define-route'
import { tokenWorkspace } from '../lib/tokens/principal'

const ORIGIN = 'https://mikka.test'
const EVIL_ORIGIN = 'https://evil.example'
const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const BOT_1 = '33333333-3333-4333-8333-333333333333'
const ENV_1 = '44444444-4444-4444-8444-444444444444'
const CONN_1 = '55555555-5555-4555-8555-555555555555'
const SKILL_1 = '66666666-6666-4666-8666-666666666666'
const MCP_1 = '77777777-7777-4777-8777-777777777777'
const WS_MCP_1 = '88888888-8888-4888-8888-888888888888'
const SYNTHETIC_SECRET = ['synthetic', 'bearer', 'secret', '9911'].join('-')

type TestUser = {
  id: string
  name: string
  email: string
  image: string | null
  [tokenWorkspace]?: string
  [enterprisePrincipal]?: EnterprisePrincipal
}
type TestSession = {
  user: TestUser
  session: { id: string }
  tokenId?: string
  tokenWorkspaceId?: string
}

let activeSession: TestSession | null = null
let personalSettingsResult: unknown = null
let patchPersonalResult: unknown = null
let resetPersonalResult: unknown = null
let botRow: { id: string; name: string; color: string; shape: string; publicRole: string } | null = null
let botInstructionsResult: unknown = null
let updateBotInstructionsResult: unknown = null
let skillShareCalls: unknown[][] = []
const actionCalls: unknown[][] = []

function makeHumanSession(userId = 'owner-1'): TestSession {
  const user: TestUser = { id: userId, name: 'Owner', email: 'owner@mikka.test', image: null }
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'session', sessionId: 'sess-human-1' } satisfies EnterprisePrincipal,
    configurable: true,
  })
  return { user, session: { id: 'sess-human-1' } }
}

function makePatSession(workspaceId = WS_A, userId = 'owner-1'): TestSession {
  const user: TestUser = { id: userId, name: 'Owner', email: 'owner@mikka.test', image: null }
  Object.defineProperty(user, tokenWorkspace, { value: workspaceId, configurable: true })
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'pat', tokenId: 'pat-1', workspaceId } satisfies EnterprisePrincipal,
    configurable: true,
  })
  return { user, session: { id: 'pat:pat-1' }, tokenId: 'pat-1', tokenWorkspaceId: workspaceId }
}

function makeReq(
  path: string,
  options: {
    method?: string
    body?: unknown
    rawBody?: string
    headers?: Record<string, string>
    origin?: string | null
    cookie?: string | null
  } = {},
): Request {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    ...(options.cookie === null ? {} : { cookie: options.cookie ?? 'better-auth.session_token=synthetic-session' }),
    ...(options.origin === null ? {} : { origin: options.origin ?? ORIGIN }),
    ...(options.body !== undefined || options.rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
    ...options.headers,
  }
  const body = options.rawBody !== undefined
    ? options.rawBody
    : options.body !== undefined
      ? JSON.stringify(options.body)
      : undefined
  return new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) })
}

function assertStripeHeaders(res: Response, expectedRequestId?: string, expectedIdempotencyKey?: string | null) {
  const reqId = res.headers.get(REQUEST_ID_HEADER)
  assert.ok(reqId && reqId.length > 0, 'X-Request-Id header must be present')
  if (expectedRequestId) {
    assert.equal(reqId, expectedRequestId)
  } else {
    assert.match(reqId, /^req_[0-9a-f-]{36}$/i)
  }
  assert.equal(res.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(res.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  if (expectedIdempotencyKey !== undefined) {
    assert.equal(res.headers.get(IDEMPOTENCY_KEY_HEADER), expectedIdempotencyKey)
  }
}

async function assertValidationError(res: Response, expectedParam?: string, forbiddenSecret?: string) {
  assert.equal(res.status, 400)
  assertStripeHeaders(res, undefined, null)
  const text = await res.text()
  if (forbiddenSecret) {
    assert.equal(text.includes(forbiddenSecret), false, 'error response must never leak raw secret')
  }
  const parsed = JSON.parse(text) as { error: MikkaErrorContract }
  assert.equal(isMikkaErrorContract(parsed.error), true)
  assert.equal(parsed.error.code, 'VALIDATION_ERROR')
  assert.equal(parsed.error.category, 'validation')
  assert.equal(parsed.error.httpStatus, 400)
  assert.equal(parsed.error.requestId, res.headers.get(REQUEST_ID_HEADER))
  if (expectedParam) {
    assert.equal(parsed.error.param, expectedParam)
  }
}

async function assertPayloadTooLarge(res: Response) {
  assert.equal(res.status, 413)
  assertStripeHeaders(res)
  const parsed = await res.json() as { error: MikkaErrorContract }
  assert.equal(isMikkaErrorContract(parsed.error), true)
  assert.equal(parsed.error.code, 'MESSAGE_TOO_LONG')
  assert.equal(parsed.error.httpStatus, 413)
  assert.equal(parsed.error.param, 'body')
  assert.equal(parsed.error.requestId, res.headers.get(REQUEST_ID_HEADER))
}

let personalSettingsRoute: typeof import('../app/api/settings/personal/route')
let personalResetRoute: typeof import('../app/api/settings/personal/reset/route')
let botDetailRoute: typeof import('../app/api/bots/[botId]/route')
let botInstructionsRoute: typeof import('../app/api/bots/[botId]/instructions/route')
let subscriptionsRoute: typeof import('../app/api/subscriptions/route')
let skillsRoute: typeof import('../app/api/skills/route')
let skillsSearchRoute: typeof import('../app/api/skills/search/route')
let skillsShareRoute: typeof import('../app/api/skills/share/route')
let mcpRoute: typeof import('../app/api/integrations/mcp/route')
let mcpSearchRoute: typeof import('../app/api/integrations/mcp/search/route')
let mcpEnvironmentsRoute: typeof import('../app/api/integrations/mcp/[id]/environments/route')
let workspaceMcpRoute: typeof import('../app/api/workspaces/[workspaceId]/mcp-servers/route')
let workspaceMcpDetailRoute: typeof import('../app/api/workspaces/[workspaceId]/mcp-servers/[serverId]/route')

before(async () => {
  mock.module('@/lib/fresh-session', {
    namedExports: {
      withFreshSession: (fn: () => unknown) => fn(),
    },
  })
  mock.module('@/lib/request-log', {
    namedExports: {
      withRequestLog: (_route: string, handler: unknown) => handler,
      noteLogUser: () => {},
      noteLogRpcAction: () => {},
      currentRequestId: () => undefined,
    },
  })
  mock.module('@/lib/api-auth', {
    namedExports: {
      auth: { api: { getSession: async () => activeSession } },
      getApiSession: async () => activeSession,
      apiWorkspaceAllowed: (session: TestSession, workspaceId: string) =>
        !session.tokenWorkspaceId || session.tokenWorkspaceId.toLowerCase() === workspaceId.toLowerCase(),
    },
  })
  mock.module('@/lib/workspace-access', {
    namedExports: {
      WorkspaceError: (await import('../lib/workspace-error')).WorkspaceError,
      loadWorkspaceContext: async (requestedId?: string) => ({
        workspace: { id: requestedId ?? WS_A, name: 'Team', kind: 'team' as const },
        choices: [{ id: requestedId ?? WS_A, name: 'Team', kind: 'team' as const }],
        currentUserId: activeSession?.user.id ?? 'owner-1',
        role: 'admin' as const,
        currentUser: { name: 'Owner', email: 'owner@mikka.test', image: null },
      }),
    },
  })
  mock.module('@/app/actions/settings', {
    namedExports: {
      getSettings: async (workspaceId?: string) => {
        actionCalls.push(['getSettings', workspaceId])
        return personalSettingsResult
      },
      patchPersonalSettings: async (raw: unknown, workspaceId?: string) => {
        actionCalls.push(['patchPersonalSettings', raw, workspaceId])
        return patchPersonalResult
      },
      resetPersonalSettings: async (raw: unknown, workspaceId?: string) => {
        actionCalls.push(['resetPersonalSettings', raw, workspaceId])
        return resetPersonalResult
      },
    },
  })
  mock.module('@/app/actions/instructions', {
    namedExports: {
      getBotInstructions: async (botId: string, workspaceId?: string) => {
        actionCalls.push(['getBotInstructions', botId, workspaceId])
        return botInstructionsResult
      },
      updateBotInstructions: async (input: unknown) => {
        actionCalls.push(['updateBotInstructions', input])
        return updateBotInstructionsResult
      },
    },
  })
  mock.module('@/lib/db', {
    namedExports: {
      pool: { query: async () => ({ rows: [], rowCount: 0 }) },
      db: {
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => (botRow ? [botRow] : []),
            }),
          }),
        }),
      },
      withDatabaseTransaction: async (_tx: unknown, fn: () => Promise<unknown>) => fn(),
    },
  })
  mock.module('@/lib/task-workspace', {
    namedExports: {
      withTaskWorkspace: async (_userId: string, _workspaceId: string, fn: () => Promise<unknown>) => fn(),
    },
  })
  mock.module('@/lib/bot-update', {
    namedExports: {
      updateOwnedBot: async (owner: unknown, input: unknown) => {
        actionCalls.push(['updateOwnedBot', owner, input])
        return botRow
      },
    },
  })
  mock.module('@/lib/bot-settings-store', {
    namedExports: {
      setBotModelEffort: async (owner: unknown, botId: string, effort: unknown) => {
        actionCalls.push(['setBotModelEffort', owner, botId, effort])
      },
      readOwnedBotSettings: async () => ({
        alias: 'ops',
        environmentId: ENV_1,
        defaultAgent: 'codex',
        defaultProfileId: null,
        effort: 'max',
      }),
    },
  })
  mock.module('@/lib/bot-access', {
    namedExports: {
      setBotVisibility: async (actor: unknown, botId: string, visibility: unknown) => {
        actionCalls.push(['setBotVisibility', actor, botId, visibility])
      },
      setBotSubscribers: async (actor: unknown, botId: string, subscribers: unknown) => {
        actionCalls.push(['setBotSubscribers', actor, botId, subscribers])
      },
      botAccess: async () => ({ visibility: 'shared', subscribers: [] }),
    },
  })
  mock.module('@/lib/subscription-http-runtime', {
    namedExports: {
      subscriptionHTTPDependencies: {
        session: async () => null,
        workspace: async (userId: string, workspaceId: string) => {
          actionCalls.push(['subscriptionWorkspace', userId, workspaceId])
        },
        service: () => ({
          capabilities: { oauth: { codex: true, claude: true } },
          repository: {
            pool: { query: async () => ({ rows: [], rowCount: 0 }) },
            connection: async (userId: string, connectionId: string) => {
              actionCalls.push(['subscriptionConnection', userId, connectionId])
              return { id: connectionId, workspaceId: WS_A, provider: 'codex', state: 'connected', epoch: '1', paused: false }
            },
            scope: (row: unknown) => row,
            setPaused: async (userId: string, connectionId: string, paused: boolean) => {
              actionCalls.push(['subscriptionSetPaused', userId, connectionId, paused])
            },
            connectionBots: async () => [],
          },
          worker: () => ({ call: async () => ({}) }),
        }),
        log: () => {},
      },
    },
  })
  mock.module('@/lib/live/lists', {
    namedExports: {
      ownerSettingsChanged: async () => {},
      botListChanged: async () => {},
      botGroupsChanged: async () => {},
    },
  })
  mock.module('@/lib/subscription-acquire-expiry', {
    namedExports: {
      expireSubscriptionAcquisitions: async () => ({ expired: 0 }),
    },
  })
  mock.module('@/lib/personal-policy', {
    namedExports: {
      stopRunsUsingSubscriptions: async () => {},
    },
  })
  mock.module('@/lib/plugins/runtime', {
    namedExports: {
      personalPlugins: {
        listSkills: async (userId: string) => {
          actionCalls.push(['listSkills', userId])
          return [{
            id: SKILL_1, name: 'Release', source: 'local/manual', slug: 'release',
            sourceKind: 'self-improvement', enabled: true, createdAt: '2026-12-25T00:00:00.000Z',
          }]
        },
        getSkill: async (userId: string, id: string) => {
          actionCalls.push(['getSkill', userId, id])
          return { id, name: 'Release', source: 'local/manual', slug: 'release', sourceKind: 'self-improvement', enabled: true, createdAt: '2026-12-25T00:00:00.000Z' }
        },
        installSkill: async (userId: string, input: Record<string, unknown>) => {
          actionCalls.push(['installSkill', userId, input])
          return { id: SKILL_1, ...input, enabled: true, createdAt: '2026-12-25T00:00:00.000Z' }
        },
        updateSkill: async (userId: string, id: string, enabled: boolean) => {
          actionCalls.push(['updateSkill', userId, id, enabled])
          return { id, name: 'Release', source: 'local/manual', slug: 'release', sourceKind: 'self-improvement', enabled, createdAt: '2026-12-25T00:00:00.000Z' }
        },
        editSkill: async (userId: string, id: string, input: unknown) => {
          actionCalls.push(['editSkill', userId, id, input])
          return { id, name: 'Edited', source: 'local/manual', slug: 'release', sourceKind: 'self-improvement', enabled: true, createdAt: '2026-12-25T00:00:00.000Z' }
        },
        deleteSkill: async (userId: string, id: string) => {
          actionCalls.push(['deleteSkill', userId, id])
        },
        listMcp: async (userId: string) => {
          actionCalls.push(['listMcp', userId])
          return [{
            id: MCP_1, name: 'Docs', url: 'https://mcp.example.test', transport: 'http',
            enabled: true, revision: 1, authKind: 'none', createdAt: '2026-12-25T00:00:00.000Z',
          }]
        },
        createMcp: async (userId: string, input: { name: string; url?: string; transport?: string; enabled?: boolean }) => {
          actionCalls.push(['createMcp', userId, input])
          return {
            id: MCP_1, name: input.name, url: input.url ?? null, transport: input.transport ?? 'http',
            enabled: input.enabled ?? true, revision: 1, authKind: 'header', createdAt: '2026-12-25T00:00:00.000Z',
          }
        },
        updateMcp: async (userId: string, input: { id: string; enabled?: boolean }) => {
          actionCalls.push(['updateMcp', userId, input])
          return {
            id: input.id, name: 'Docs', url: 'https://mcp.example.test', transport: 'http',
            enabled: input.enabled ?? true, revision: 2, authKind: 'header', createdAt: '2026-12-25T00:00:00.000Z',
          }
        },
        deleteMcp: async (userId: string, id: string) => {
          actionCalls.push(['deleteMcp', userId, id])
        },
      },
      workspaceMcp: {
        list: async (userId: string, workspaceId: string) => {
          actionCalls.push(['workspaceMcp.list', userId, workspaceId])
          return { workspaceId, workspaceKind: 'team', canShare: false, servers: [], count: 0 }
        },
      },
      mcpConnections: {
        search: async (userId: string, input: unknown) => {
          actionCalls.push(['mcpConnections.search', userId, input])
          return {
            servers: [{
              id: MCP_1, name: 'Docs', url: 'https://mcp.example.test', transport: 'http',
              enabled: true, revision: 1, authKind: 'none', createdAt: '2026-12-25T00:00:00.000Z',
              environmentIds: [ENV_1],
            }],
            count: 1,
          }
        },
        setEnvironments: async (userId: string, serverId: string, input: { workspaceId: string; environmentIds: string[] }) => {
          actionCalls.push(['mcpConnections.setEnvironments', userId, serverId, input])
          return { id: serverId, environmentIds: input.environmentIds }
        },
      },
      workspaceMcpServers: {
        list: async (userId: string, workspaceId: string) => {
          actionCalls.push(['workspaceMcpServers.list', userId, workspaceId])
          return {
            workspaceId,
            workspaceKind: 'team',
            canAdd: true,
            servers: [{
              id: WS_MCP_1, workspaceId, serverKey: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.test/sse',
              transport: 'sse', environmentId: null, connectionMode: 'shared', authKind: 'oauth',
              enabled: true, revision: 1, connected: true, toolCount: 4,
            }],
            count: 1,
          }
        },
        create: async (userId: string, workspaceId: string, input: { name: string; url: string; transport: 'http' | 'sse'; enabled: boolean }) => {
          actionCalls.push(['workspaceMcpServers.create', userId, workspaceId, input])
          return {
            id: WS_MCP_1, workspaceId, serverKey: 'sentry', name: input.name, url: input.url,
            transport: input.transport, environmentId: null, connectionMode: 'shared', authKind: 'header',
            enabled: input.enabled, revision: 1, connected: true, toolCount: 0,
          }
        },
        detail: async (userId: string, workspaceId: string, serverId: string) => {
          actionCalls.push(['workspaceMcpServers.detail', userId, workspaceId, serverId])
          return {
            id: serverId, workspaceId, serverKey: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.test/sse',
            transport: 'sse', environmentId: null, connectionMode: 'shared', authKind: 'oauth',
            enabled: true, revision: 1, connected: true, toolCount: 4,
          }
        },
        update: async (userId: string, workspaceId: string, serverId: string, input: { enabled?: boolean; expectedRevision?: number }) => {
          actionCalls.push(['workspaceMcpServers.update', userId, workspaceId, serverId, input])
          return {
            id: serverId, workspaceId, serverKey: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.test/sse',
            transport: 'sse', environmentId: null, connectionMode: 'shared', authKind: 'oauth',
            enabled: input.enabled ?? true, revision: (input.expectedRevision ?? 1) + 1, connected: true, toolCount: 4,
          }
        },
        remove: async (userId: string, workspaceId: string, serverId: string) => {
          actionCalls.push(['workspaceMcpServers.remove', userId, workspaceId, serverId])
          return { deleted: true }
        },
      },
    },
  })
  mock.module('@/lib/plugins/skill-source', {
    namedExports: {
      fetchSkillSource: async (input: { source: string; slug: string }) => ({
        name: input.slug, source: input.source, slug: input.slug, sourceKind: 'skills.sh',
        sourceRevision: 'rev-1', sourcePath: 'SKILL.md', body: '# Skill', sha256: 'a'.repeat(64),
      }),
    },
  })
  mock.module('@/lib/plugins/workspace-skill', {
    namedExports: {
      shareSkillSchema: (await import('../lib/plugins/workspace-skill')).shareSkillSchema,
      WorkspaceSkillStore: class {
        async share(userId: string, input: unknown) {
          skillShareCalls.push([userId, input])
          return { ok: true, shared: true }
        }
      },
    },
  })
  mock.module('@vercel/oidc', {
    namedExports: { getVercelOidcToken: async () => 'synthetic-vercel-oidc' },
  })

  personalSettingsRoute = await import('../app/api/settings/personal/route')
  personalResetRoute = await import('../app/api/settings/personal/reset/route')
  botDetailRoute = await import('../app/api/bots/[botId]/route')
  botInstructionsRoute = await import('../app/api/bots/[botId]/instructions/route')
  subscriptionsRoute = await import('../app/api/subscriptions/route')
  skillsRoute = await import('../app/api/skills/route')
  skillsSearchRoute = await import('../app/api/skills/search/route')
  skillsShareRoute = await import('../app/api/skills/share/route')
  mcpRoute = await import('../app/api/integrations/mcp/route')
  mcpSearchRoute = await import('../app/api/integrations/mcp/search/route')
  mcpEnvironmentsRoute = await import('../app/api/integrations/mcp/[id]/environments/route')
  workspaceMcpRoute = await import('../app/api/workspaces/[workspaceId]/mcp-servers/route')
  workspaceMcpDetailRoute = await import('../app/api/workspaces/[workspaceId]/mcp-servers/[serverId]/route')
})

beforeEach(() => {
  activeSession = makeHumanSession()
  actionCalls.length = 0
  skillShareCalls = []
  personalSettingsResult = {
    workspaceId: WS_A,
    values: { diffView: { value: 'split', source: 'personal' } },
  }
  patchPersonalResult = personalSettingsResult
  resetPersonalResult = {
    workspaceId: WS_A,
    values: { diffView: { value: 'unified', source: 'default' } },
  }
  botRow = { id: BOT_1, name: 'Ops Bot', color: 'encre', shape: 'cercle', publicRole: 'Ops coordinator' }
  botInstructionsResult = {
    botId: BOT_1, workspaceId: WS_A, name: 'Ops Bot', instructions: 'Be concise.',
    charCount: 11, maxChars: 2000, archived: false, canEdit: true, source: 'bot',
  }
  updateBotInstructionsResult = {
    botId: BOT_1, workspaceId: WS_A, name: 'Ops Bot', instructions: 'Updated rule.',
    charCount: 13, maxChars: 2000, archived: false, canEdit: true, source: 'bot',
  }
})

test('personal settings GET/PATCH and reset POST enforce Stripe validation, X-Request-Id, Idempotency-Key, auth/PAT boundaries, and preserve caller payloads', async () => {
  // Unauthenticated fail-closed
  activeSession = null
  const unauthGet = await personalSettingsRoute.GET(makeReq(`/api/settings/personal?workspaceId=${WS_A}`))
  assert.equal(unauthGet.status, 401)
  assertStripeHeaders(unauthGet)
  assert.deepEqual(await unauthGet.json(), { error: 'authRequired' })

  const unauthPatch = await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: { diffView: 'split' } },
  }))
  assert.equal(unauthPatch.status, 401)
  assertStripeHeaders(unauthPatch)

  const unauthReset = await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST', body: { group: 'appearance' },
  }))
  assert.equal(unauthReset.status, 401)
  assertStripeHeaders(unauthReset)

  // Cross-origin CSRF rejected before actions
  activeSession = makeHumanSession()
  const csrfPatch = await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', origin: EVIL_ORIGIN, body: { values: { diffView: 'split' } },
  }))
  assert.equal(csrfPatch.status, 403)
  assertStripeHeaders(csrfPatch)

  const csrfReset = await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST', origin: EVIL_ORIGIN, body: { group: 'appearance' },
  }))
  assert.equal(csrfReset.status, 403)
  assertStripeHeaders(csrfReset)
  assert.equal(actionCalls.length, 0)

  // PAT cross-workspace fenced fail-closed
  activeSession = makePatSession(WS_A)
  const patCrossGet = await personalSettingsRoute.GET(makeReq(`/api/settings/personal?workspaceId=${WS_B}`))
  assert.equal(patCrossGet.status, 403)
  assertStripeHeaders(patCrossGet)
  assert.deepEqual(await patCrossGet.json(), { error: 'workspaceAccessDenied' })

  const patCrossReset = await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_B}`, {
    method: 'POST', body: { group: 'appearance' },
  }))
  assert.equal(patCrossReset.status, 403)
  assertStripeHeaders(patCrossReset)
  assert.equal(actionCalls.length, 0)

  // Malformed & duplicate query workspaceId -> 400 VALIDATION_ERROR
  activeSession = makeHumanSession()
  await assertValidationError(await personalSettingsRoute.GET(makeReq('/api/settings/personal?workspaceId=bad')), 'workspaceId')
  await assertValidationError(await personalSettingsRoute.GET(makeReq(`/api/settings/personal?workspaceId=${WS_A}&workspaceId=${WS_B}`)), 'workspaceId')
  await assertValidationError(await personalResetRoute.POST(makeReq('/api/settings/personal/reset?workspaceId=bad', {
    method: 'POST', body: { group: 'appearance' },
  })), 'workspaceId')

  // Body schema & Idempotency-Key & maxBodyBytes rejection
  await assertValidationError(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', rawBody: '{broken',
  })), 'body')
  await assertValidationError(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: { diffView: 'split' }, userId: 'peer' },
  })), 'body')
  await assertValidationError(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: {} },
  })), 'values')
  await assertValidationError(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: { subagentMaxConcurrent: 9 } },
  })), 'values.subagentMaxConcurrent')
  await assertValidationError(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', headers: { [IDEMPOTENCY_KEY_HEADER]: '   ' }, body: { values: { diffView: 'split' } },
  })), IDEMPOTENCY_KEY_HEADER)
  await assertPayloadTooLarge(await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: { threadTitleInstructions: 'x'.repeat(270_000) } },
  })))

  // Reset rejects unknown or workspace-only group
  await assertValidationError(await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST', body: { group: 'identity' },
  })), 'group')
  await assertValidationError(await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST', body: { group: 'appearance', extra: true },
  })), 'body')
  assert.equal(actionCalls.length, 0)

  // Valid GET, PATCH, POST reset propagate X-Request-Id, echo Idempotency-Key, and preserve response shapes
  const getOk = await personalSettingsRoute.GET(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    headers: { [REQUEST_ID_HEADER]: 'req_client-settings-1' },
  }))
  assert.equal(getOk.status, 200)
  assertStripeHeaders(getOk, 'req_client-settings-1')
  assert.deepEqual(await getOk.json(), personalSettingsResult)

  const patchOk = await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH',
    headers: { [REQUEST_ID_HEADER]: 'req_client-patch-1', [IDEMPOTENCY_KEY_HEADER]: 'idem-pref-1' },
    body: { values: { diffView: 'split' } },
  }))
  assert.equal(patchOk.status, 200)
  assertStripeHeaders(patchOk, 'req_client-patch-1', 'idem-pref-1')
  assert.deepEqual(await patchOk.json(), patchPersonalResult)

  // Naturally idempotent same-payload retry returns identical 200 result and echoes Idempotency-Key
  const patchRetry = await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-pref-1' },
    body: { values: { diffView: 'split' } },
  }))
  assert.equal(patchRetry.status, 200)
  assertStripeHeaders(patchRetry, undefined, 'idem-pref-1')
  assert.deepEqual(await patchRetry.json(), patchPersonalResult)

  // Preserves 409 keyboardShortcutConflict payload
  patchPersonalResult = { error: 'keyboardShortcutConflict', conflicts: [{ actions: ['search.open'], bindings: ['Mod+KeyK'], platforms: ['other'] }] }
  const conflictRes = await personalSettingsRoute.PATCH(makeReq(`/api/settings/personal?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { values: { 'keyboardShortcuts.search.open': 'Mod+K' } },
  }))
  assert.equal(conflictRes.status, 409)
  assertStripeHeaders(conflictRes)
  assert.deepEqual(await conflictRes.json(), patchPersonalResult)

  const resetOk = await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-reset-1' },
    body: { group: 'appearance' },
  }))
  assert.equal(resetOk.status, 200)
  assertStripeHeaders(resetOk, undefined, 'idem-reset-1')
  assert.deepEqual(await resetOk.json(), resetPersonalResult)

  const resetRetry = await personalResetRoute.POST(makeReq(`/api/settings/personal/reset?workspaceId=${WS_A}`, {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-reset-1' },
    body: { group: 'appearance' },
  }))
  assert.equal(resetRetry.status, 200)
  assertStripeHeaders(resetRetry, undefined, 'idem-reset-1')
  assert.deepEqual(await resetRetry.json(), resetPersonalResult)
})

test('bot detail and instructions routes enforce strict Zod validation, PAT fencing, anti-enumeration, and backward-compatible payloads', async () => {
  const botParams = { params: Promise.resolve({ botId: BOT_1 }) }

  // Unauthenticated -> 401
  activeSession = null
  assert.equal((await botDetailRoute.GET(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`), botParams)).status, 401)
  assert.equal((await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: { name: 'New' } }), botParams)).status, 401)
  assert.equal((await botInstructionsRoute.GET(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`), botParams)).status, 401)
  assert.equal((await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, { method: 'PATCH', body: { instructions: 'hi' } }), botParams)).status, 401)

  // PAT cross-workspace: anti-enumeration 404 on bot detail, 403 on bot instructions (query and body-only)
  activeSession = makePatSession(WS_A)
  const patBotCross = await botDetailRoute.GET(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_B}`), botParams)
  assert.equal(patBotCross.status, 404)
  assertStripeHeaders(patBotCross)
  assert.deepEqual(await patBotCross.json(), { error: 'botNotFound' })

  const patInstrQueryCross = await botInstructionsRoute.GET(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_B}`), botParams)
  assert.equal(patInstrQueryCross.status, 403)
  assertStripeHeaders(patInstrQueryCross)

  const patInstrBodyCross = await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions`, {
    method: 'PATCH', body: { instructions: 'Updated', workspaceId: WS_B },
  }), botParams)
  assert.equal(patInstrBodyCross.status, 403)
  assertStripeHeaders(patInstrBodyCross)
  assert.equal(actionCalls.length, 0)

  // Validation failures on bot detail and instructions
  activeSession = makeHumanSession()
  await assertValidationError(await botDetailRoute.GET(makeReq(`/api/bots/${BOT_1}?workspaceId=bad`), botParams), 'workspaceId')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: {} }), botParams), 'body')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: { name: 'Ops', ownerId: 'attacker' } }), botParams), 'body')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: { effort: 'turbo' } }), botParams), 'effort')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: { environmentId: 'not-a-uuid' } }), botParams), 'environmentId')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, { method: 'PATCH', body: { alias: 'INVALID ALIAS!' } }), botParams), 'alias')
  await assertValidationError(await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, {
    method: 'PATCH', headers: { [IDEMPOTENCY_KEY_HEADER]: 'bad\x7fkey' }, body: { name: 'Ops' },
  }), botParams), IDEMPOTENCY_KEY_HEADER)

  await assertValidationError(await botInstructionsRoute.GET(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=bad`), botParams), 'workspaceId')
  await assertValidationError(await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { instructions: 'a'.repeat(2001) },
  }), botParams), 'instructions')
  await assertValidationError(await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { instructions: 'ok', workspaceId: WS_B },
  }), botParams), 'workspaceId')
  await assertValidationError(await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, {
    method: 'PATCH', body: { instructions: 'ok', ownerId: 'attacker' },
  }), botParams), 'body')
  await assertValidationError(await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, {
    method: 'PATCH', headers: { [IDEMPOTENCY_KEY_HEADER]: '' }, body: { instructions: 'ok' },
  }), botParams), IDEMPOTENCY_KEY_HEADER)
  assert.equal(actionCalls.length, 0)

  // Valid GET/PATCH on bot detail & instructions (+ naturally idempotent same-payload retry)
  const botGetOk = await botDetailRoute.GET(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`), botParams)
  assert.equal(botGetOk.status, 200)
  assertStripeHeaders(botGetOk)
  const expectedBotDetail = {
    id: BOT_1, name: 'Ops Bot', color: 'encre', shape: 'cercle', publicRole: 'Ops coordinator',
    alias: 'ops', environmentId: ENV_1, defaultAgent: 'codex', defaultProfileId: null,
    effort: 'max', visibility: 'shared', subscribers: [],
  }
  assert.deepEqual(await botGetOk.json(), expectedBotDetail)

  for (let attempt = 0; attempt < 2; attempt++) {
    const botPatchOk = await botDetailRoute.PATCH(makeReq(`/api/bots/${BOT_1}?workspaceId=${WS_A}`, {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-bot-1' },
      body: { name: 'Ops Bot', defaultAgent: 'codex', effort: 'max', visibility: 'shared' },
    }), botParams)
    assert.equal(botPatchOk.status, 200)
    assertStripeHeaders(botPatchOk, undefined, 'idem-bot-1')
    assert.deepEqual(await botPatchOk.json(), expectedBotDetail)

    const instrPatchOk = await botInstructionsRoute.PATCH(makeReq(`/api/bots/${BOT_1}/instructions?workspaceId=${WS_A}`, {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-instr-1' },
      body: { instructions: '  Updated rule.  ', workspaceId: WS_A },
    }), botParams)
    assert.equal(instrPatchOk.status, 200)
    assertStripeHeaders(instrPatchOk, undefined, 'idem-instr-1')
    assert.deepEqual(await instrPatchOk.json(), updateBotInstructionsResult)
  }
})

test('subscriptions GET/POST enforce auth, origin, PAT fencing, strict Zod validation, zero secret echo, and honest non-echo idempotency', async () => {
  // Unauthenticated & CSRF keep Referrer-Policy: no-referrer and Stripe headers
  activeSession = null
  const unauthGet = await subscriptionsRoute.GET(makeReq(`/api/subscriptions?workspace=${WS_A}`))
  assert.equal(unauthGet.status, 401)
  assertStripeHeaders(unauthGet)
  assert.equal(unauthGet.headers.get('referrer-policy'), 'no-referrer')
  assert.deepEqual(await unauthGet.json(), { error: 'auth_required' })

  activeSession = makeHumanSession()
  const csrfPost = await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', origin: EVIL_ORIGIN, body: { action: 'pause', connectionId: CONN_1, paused: true },
  }))
  assert.equal(csrfPost.status, 403)
  assertStripeHeaders(csrfPost)
  assert.equal(csrfPost.headers.get('referrer-policy'), 'no-referrer')
  assert.deepEqual(await csrfPost.json(), { error: 'request_refused' })

  // GET missing/invalid/duplicate ?workspace= -> 400 VALIDATION_ERROR with no-referrer
  const missingWs = await subscriptionsRoute.GET(makeReq('/api/subscriptions'))
  assert.equal(missingWs.headers.get('referrer-policy'), 'no-referrer')
  await assertValidationError(missingWs, 'workspace')
  await assertValidationError(await subscriptionsRoute.GET(makeReq('/api/subscriptions?workspace=not-a-uuid')), 'workspace')
  await assertValidationError(await subscriptionsRoute.GET(makeReq(`/api/subscriptions?workspace=${WS_A}&workspace=${WS_B}`)), 'workspace')

  // PAT cross-workspace refused fail-closed on GET and POST connect
  activeSession = makePatSession(WS_A)
  const patGetCross = await subscriptionsRoute.GET(makeReq(`/api/subscriptions?workspace=${WS_B}`))
  assert.equal(patGetCross.status, 403)
  assertStripeHeaders(patGetCross)
  assert.deepEqual(await patGetCross.json(), { error: 'workspaceAccessDenied' })

  const patPostCross = await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'connect', workspaceId: WS_B, provider: 'codex' },
  }))
  assert.equal(patPostCross.status, 403)
  assertStripeHeaders(patPostCross)
  assert.deepEqual(await patPostCross.json(), { error: 'workspaceAccessDenied' })
  assert.equal(actionCalls.length, 0)

  // POST validation failures (unknown action, extra key, secret-bearing invalid callback, oversized)
  activeSession = makeHumanSession()
  await assertValidationError(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'unknown', connectionId: CONN_1 },
  })), 'action')
  await assertValidationError(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'pause', connectionId: CONN_1, paused: true, extra: 1 },
  })), 'body')
  await assertValidationError(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'callback', connectionId: CONN_1, state: 'too-short', callbackUrl: `http://localhost:54545/callback?code=${SYNTHETIC_SECRET}` },
  })), 'state', SYNTHETIC_SECRET)
  await assertValidationError(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'pause', connectionId: CONN_1, paused: 'yes' },
  })), 'paused')
  await assertValidationError(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'reconnect', connectionId: CONN_1, revision: 2, redirect: 'https://evil.test/' },
  })), 'redirect', 'https://evil.test/')
  await assertPayloadTooLarge(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', body: { action: 'callback', connectionId: CONN_1, state: 'a'.repeat(43), callbackUrl: 'x'.repeat(13_000) },
  })))
  const pauseBody = JSON.stringify({ action: 'pause', connectionId: CONN_1, paused: true }).padEnd(12_000)
  await assertPayloadTooLarge(await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST', rawBody: pauseBody + ' ',
  })))
  assert.equal(actionCalls.length, 0)

  // Valid GET and POST pause preserve exact response shapes; POST accepts incoming Idempotency-Key without falsely echoing replay guarantee
  const listOk = await subscriptionsRoute.GET(makeReq(`/api/subscriptions?workspace=${WS_A}`))
  assert.equal(listOk.status, 200)
  assertStripeHeaders(listOk)
  assert.deepEqual(await listOk.json(), {
    enabled: true,
    providers: [{ provider: 'codex', available: true }, { provider: 'claude', available: true }],
    connections: [],
  })

  const pauseOk = await subscriptionsRoute.POST(makeReq('/api/subscriptions', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-sub-pause-1' },
    rawBody: pauseBody,
  }))
  assert.equal(pauseOk.status, 200)
  assertStripeHeaders(pauseOk, undefined, null)
  assert.deepEqual(await pauseOk.json(), { id: CONN_1, paused: true })
})

test('skills CRUD, search, and share enforce Stripe validation, 16KB body cap, PAT fencing, and honest idempotency semantics', async () => {
  // Unauthenticated
  activeSession = null
  assert.equal((await skillsRoute.GET(makeReq('/api/skills'))).status, 401)
  const searchUnauth = await skillsSearchRoute.GET(makeReq('/api/skills/search?q=react'))
  assert.equal(searchUnauth.status, 401)
  assertStripeHeaders(searchUnauth)
  assert.deepEqual(await searchUnauth.json(), { error: 'unauthorized' })

  // Query & body validation
  activeSession = makeHumanSession()
  await assertValidationError(await skillsRoute.GET(makeReq('/api/skills?id=bad')), 'id')
  await assertValidationError(await skillsRoute.GET(makeReq(`/api/skills?id=${SKILL_1}&id=${SKILL_1}`)), 'id')
  await assertValidationError(await skillsSearchRoute.GET(makeReq('/api/skills/search?q=a')), 'q')
  await assertValidationError(await skillsSearchRoute.GET(makeReq('/api/skills/search?q=one&q=two')), 'q')
  await assertValidationError(await skillsSearchRoute.GET(makeReq('/api/skills/search?page=0&page=1')), 'page')
  await assertValidationError(await skillsRoute.POST(makeReq('/api/skills', {
    method: 'POST', body: { name: 'Bad', slug: 'bad slug!', instructions: 'run' },
  })), 'slug')
  await assertValidationError(await skillsRoute.PATCH(makeReq('/api/skills', {
    method: 'PATCH', body: { id: SKILL_1 },
  })), 'body')
  await assertValidationError(await skillsRoute.PATCH(makeReq('/api/skills', {
    method: 'PATCH', headers: { [IDEMPOTENCY_KEY_HEADER]: 'bad-\u00e9' }, body: { id: SKILL_1, enabled: false },
  })), IDEMPOTENCY_KEY_HEADER)
  await assertValidationError(await skillsRoute.DELETE(makeReq('/api/skills', {
    method: 'DELETE', body: { id: 'not-uuid' },
  })), 'id')
  await assertPayloadTooLarge(await skillsRoute.POST(makeReq('/api/skills', {
    method: 'POST', body: { source: 'x'.repeat(17_000), slug: 'x' },
  })))

  // Share PAT fencing
  activeSession = makePatSession(WS_A)
  const shareCross = await skillsShareRoute.POST(makeReq('/api/skills/share', {
    method: 'POST', body: { workspaceId: WS_B, skillId: SKILL_1, shared: true },
  }))
  assert.equal(shareCross.status, 403)
  assertStripeHeaders(shareCross)
  assert.equal(skillShareCalls.length, 0)

  // Valid CRUD + share: POST/DELETE accept incoming Idempotency-Key without falsely echoing it; PATCH/share echo + pass same-payload retry cleanly
  activeSession = makeHumanSession()
  const listRes = await skillsRoute.GET(makeReq('/api/skills'))
  assert.equal(listRes.status, 200)
  assertStripeHeaders(listRes)
  assert.equal(((await listRes.json()) as { scope: string; count: number }).scope, 'personal')

  const createRes = await skillsRoute.POST(makeReq('/api/skills', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-skill-create-1' },
    body: { name: 'Release', slug: 'release', instructions: 'Check CI first.' },
  }))
  assert.equal(createRes.status, 201)
  assertStripeHeaders(createRes, undefined, null)
  assert.equal(((await createRes.json()) as { skill: { slug: string } }).skill.slug, 'release')

  for (let attempt = 0; attempt < 2; attempt++) {
    const patchRes = await skillsRoute.PATCH(makeReq('/api/skills', {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-skill-patch-1' },
      body: { id: SKILL_1, enabled: false },
    }))
    assert.equal(patchRes.status, 200)
    assertStripeHeaders(patchRes, undefined, 'idem-skill-patch-1')
    assert.equal(((await patchRes.json()) as { skill: { enabled: boolean } }).skill.enabled, false)

    const shareOk = await skillsShareRoute.POST(makeReq('/api/skills/share', {
      method: 'POST',
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-skill-share-1' },
      body: { workspaceId: WS_A, skillId: SKILL_1, shared: true },
    }))
    assert.equal(shareOk.status, 200)
    assertStripeHeaders(shareOk, undefined, 'idem-skill-share-1')
    assert.deepEqual(await shareOk.json(), { ok: true, shared: true })
  }
  assert.equal(skillShareCalls.length, 2)

  const deleteRes = await skillsRoute.DELETE(makeReq('/api/skills', {
    method: 'DELETE',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-skill-del-1' },
    body: { id: SKILL_1 },
  }))
  assert.equal(deleteRes.status, 200)
  assertStripeHeaders(deleteRes, undefined, null)
  assert.deepEqual(await deleteRes.json(), { deleted: true })
})

test('personal and workspace MCP routes enforce human-only/PAT boundaries, zero secret leakage, honest idempotency, and flat workspace PATCH contract', async () => {
  const envParams = { params: Promise.resolve({ id: MCP_1 }) }
  const wsParams = { params: Promise.resolve({ workspaceId: WS_A }) }
  const wsServerParams = { params: Promise.resolve({ workspaceId: WS_A, serverId: WS_MCP_1 }) }

  // PAT cross-workspace refused on personal MCP GET & search
  activeSession = makePatSession(WS_A)
  const patMcpCross = await mcpRoute.GET(makeReq(`/api/integrations/mcp?workspaceId=${WS_B}`))
  assert.equal(patMcpCross.status, 403)
  assertStripeHeaders(patMcpCross)

  const patSearchCross = await mcpSearchRoute.GET(makeReq(`/api/integrations/mcp/search?workspaceId=${WS_B}`))
  assert.equal(patSearchCross.status, 403)
  assertStripeHeaders(patSearchCross)

  // Human-session-only routes reject PAT bearers (even with cookie!) fail-closed with 403 patNotAllowed
  const patHeaders = { authorization: `Bearer mkp_${'a'.repeat(43)}` }
  const patEnv = await mcpEnvironmentsRoute.PATCH(makeReq(`/api/integrations/mcp/${MCP_1}/environments`, {
    method: 'PATCH', headers: patHeaders, body: { workspaceId: WS_A, environmentIds: [ENV_1] },
  }), envParams)
  assert.equal(patEnv.status, 403)
  assertStripeHeaders(patEnv)
  assert.deepEqual(await patEnv.json(), { error: 'patNotAllowed' })

  const patWsList = await workspaceMcpRoute.GET(makeReq(`/api/workspaces/${WS_A}/mcp-servers`, { headers: patHeaders }), wsParams)
  assert.equal(patWsList.status, 403)
  assertStripeHeaders(patWsList)

  const patWsPatch = await workspaceMcpDetailRoute.PATCH(makeReq(`/api/workspaces/${WS_A}/mcp-servers/${WS_MCP_1}`, {
    method: 'PATCH', headers: patHeaders, body: { enabled: false },
  }), wsServerParams)
  assert.equal(patWsPatch.status, 403)
  assertStripeHeaders(patWsPatch)
  assert.equal(actionCalls.length, 0)

  // Validation & zero secret leakage on personal + workspace MCP
  activeSession = makeHumanSession()
  await assertValidationError(await mcpRoute.GET(makeReq('/api/integrations/mcp?workspaceId=bad')), 'workspaceId')
  await assertValidationError(await mcpRoute.GET(makeReq(`/api/integrations/mcp?workspaceId=${WS_A}&workspaceId=${WS_B}`)), 'workspaceId')
  await assertValidationError(await mcpRoute.POST(makeReq('/api/integrations/mcp', {
    method: 'POST',
    body: { name: 'Bad', url: 'https://mcp.acme.dev', auth: { name: 'Authorization', value: SYNTHETIC_SECRET }, userId: 'peer' },
  })), 'body', SYNTHETIC_SECRET)
  await assertValidationError(await mcpRoute.PATCH(makeReq('/api/integrations/mcp', {
    method: 'PATCH',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'x'.repeat(256) },
    body: { id: MCP_1, enabled: false },
  })), IDEMPOTENCY_KEY_HEADER)
  await assertValidationError(await mcpSearchRoute.GET(makeReq('/api/integrations/mcp/search?workspaceId=bad')), 'workspaceId')
  await assertValidationError(await mcpSearchRoute.GET(makeReq('/api/integrations/mcp/search?q=a&q=b')), 'q')
  await assertValidationError(await mcpEnvironmentsRoute.PATCH(makeReq('/api/integrations/mcp/not-uuid/environments', {
    method: 'PATCH', body: { workspaceId: WS_A, environmentIds: [ENV_1] },
  }), { params: Promise.resolve({ id: 'not-uuid' }) }), 'id')
  await assertValidationError(await mcpEnvironmentsRoute.PATCH(makeReq(`/api/integrations/mcp/${MCP_1}/environments`, {
    method: 'PATCH', body: { workspaceId: WS_A, environmentIds: [ENV_1, ENV_1] },
  }), envParams), 'body')
  await assertValidationError(await mcpEnvironmentsRoute.PATCH(makeReq(`/api/integrations/mcp/${MCP_1}/environments`, {
    method: 'PATCH', headers: { [IDEMPOTENCY_KEY_HEADER]: 'bad\x7fkey' }, body: { workspaceId: WS_A, environmentIds: [ENV_1] },
  }), envParams), IDEMPOTENCY_KEY_HEADER)

  await assertValidationError(await workspaceMcpRoute.GET(makeReq('/api/workspaces/not-uuid/mcp-servers'), {
    params: Promise.resolve({ workspaceId: 'not-uuid' }),
  }), 'workspaceId')
  await assertValidationError(await workspaceMcpRoute.POST(makeReq(`/api/workspaces/${WS_A}/mcp-servers`, {
    method: 'POST',
    body: { name: 'Bad', url: 'https://mcp.sentry.io/sse?token=bad', auth: { name: 'Authorization', value: SYNTHETIC_SECRET } },
  }), wsParams), 'url', SYNTHETIC_SECRET)
  await assertValidationError(await workspaceMcpDetailRoute.PATCH(makeReq(`/api/workspaces/${WS_A}/mcp-servers/not-uuid`, {
    method: 'PATCH', body: { enabled: false },
  }), { params: Promise.resolve({ workspaceId: WS_A, serverId: 'not-uuid' }) }), 'serverId')
  await assertValidationError(await workspaceMcpDetailRoute.PATCH(makeReq(`/api/workspaces/${WS_A}/mcp-servers/${WS_MCP_1}`, {
    method: 'PATCH', body: { expectedRevision: 1 },
  }), wsServerParams), 'body')
  await assertValidationError(await workspaceMcpDetailRoute.DELETE(makeReq(`/api/workspaces/${WS_A}/mcp-servers/not-uuid`, {
    method: 'DELETE',
  }), { params: Promise.resolve({ workspaceId: WS_A, serverId: 'not-uuid' }) }), 'serverId')
  await assertPayloadTooLarge(await workspaceMcpRoute.POST(makeReq(`/api/workspaces/${WS_A}/mcp-servers`, {
    method: 'POST', body: { name: 'x'.repeat(17_000), url: 'https://mcp.sentry.io/sse' },
  }), wsParams))
  assert.equal(actionCalls.length, 0)

  // Non-idempotent personal MCP POST accepts incoming Idempotency-Key without falsely echoing replay guarantee
  const mcpCreate = await mcpRoute.POST(makeReq('/api/integrations/mcp', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-mcp-create-1' },
    body: { name: 'Docs', url: 'https://mcp.acme.dev', transport: 'http', enabled: true, auth: { name: 'Authorization', value: SYNTHETIC_SECRET } },
  }))
  assert.equal(mcpCreate.status, 201)
  assertStripeHeaders(mcpCreate, undefined, null)
  const mcpCreateText = await mcpCreate.text()
  assert.equal(mcpCreateText.includes(SYNTHETIC_SECRET), false)
  assert.equal((JSON.parse(mcpCreateText) as { server: { id: string } }).server.id, MCP_1)

  const mcpSearchUnscoped = await mcpSearchRoute.GET(makeReq('/api/integrations/mcp/search'))
  assert.equal(mcpSearchUnscoped.status, 200)
  assertStripeHeaders(mcpSearchUnscoped)
  assert.equal(((await mcpSearchUnscoped.json()) as { count: number }).count, 1)

  // Naturally idempotent MCP environments PATCH echoes Idempotency-Key and passes same-payload retry cleanly
  for (let attempt = 0; attempt < 2; attempt++) {
    const mcpEnvOk = await mcpEnvironmentsRoute.PATCH(makeReq(`/api/integrations/mcp/${MCP_1}/environments`, {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-mcp-env-1' },
      body: { workspaceId: WS_A, environmentIds: [ENV_1] },
    }), envParams)
    assert.equal(mcpEnvOk.status, 200)
    assertStripeHeaders(mcpEnvOk, undefined, 'idem-mcp-env-1')
    assert.deepEqual(await mcpEnvOk.json(), { id: MCP_1, environmentIds: [ENV_1] })
  }

  const wsListOk = await workspaceMcpRoute.GET(makeReq(`/api/workspaces/${WS_A}/mcp-servers`), wsParams)
  assert.equal(wsListOk.status, 200)
  assertStripeHeaders(wsListOk)
  assert.equal(((await wsListOk.json()) as { workspaceId: string; count: number }).count, 1)

  // Non-idempotent workspace MCP POST accepts incoming Idempotency-Key without falsely echoing it
  const wsCreateOk = await workspaceMcpRoute.POST(makeReq(`/api/workspaces/${WS_A}/mcp-servers`, {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-wsmcp-create-1' },
    body: { name: 'Sentry', url: 'https://mcp.sentry.io/sse', transport: 'sse', enabled: true, auth: { name: 'Authorization', value: SYNTHETIC_SECRET } },
  }), wsParams)
  assert.equal(wsCreateOk.status, 201)
  assertStripeHeaders(wsCreateOk, undefined, null)
  const wsCreateText = await wsCreateOk.text()
  assert.equal(wsCreateText.includes(SYNTHETIC_SECRET), false)
  assert.equal((JSON.parse(wsCreateText) as { server: { id: string } }).server.id, WS_MCP_1)

  // Flat workspace MCP PATCH response (revision-gated: accepts incoming Idempotency-Key without falsely echoing it)
  const wsPatchOk = await workspaceMcpDetailRoute.PATCH(makeReq(`/api/workspaces/${WS_A}/mcp-servers/${WS_MCP_1}`, {
    method: 'PATCH',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-wsmcp-patch-1' },
    body: { enabled: false, expectedRevision: 1 },
  }), wsServerParams)
  assert.equal(wsPatchOk.status, 200)
  assertStripeHeaders(wsPatchOk, undefined, null)
  const wsPatchJson = await wsPatchOk.json() as Record<string, unknown>
  assert.equal('server' in wsPatchJson, false, 'workspace MCP PATCH must return flat WorkspaceMcpServer object')
  assert.equal(wsPatchJson.id, WS_MCP_1)
  assert.equal(wsPatchJson.enabled, false)
  assert.equal(wsPatchJson.revision, 2)

  // Non-idempotent DELETE accepts incoming Idempotency-Key without falsely echoing it
  const wsDeleteOk = await workspaceMcpDetailRoute.DELETE(makeReq(`/api/workspaces/${WS_A}/mcp-servers/${WS_MCP_1}`, {
    method: 'DELETE',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-wsmcp-del-1' },
  }), wsServerParams)
  assert.equal(wsDeleteOk.status, 200)
  assertStripeHeaders(wsDeleteOk, undefined, null)
  assert.deepEqual(await wsDeleteOk.json(), { deleted: true })

  // Naturally idempotent personal MCP PATCH echoes Idempotency-Key, sanitizes unsafe X-Request-Id, and passes same-payload retry
  for (let attempt = 0; attempt < 2; attempt++) {
    const mcpPatchOk = await mcpRoute.PATCH(makeReq('/api/integrations/mcp', {
      method: 'PATCH',
      headers: { [REQUEST_ID_HEADER]: 'bad id with spaces!', [IDEMPOTENCY_KEY_HEADER]: 'idem-mcp-patch-1' },
      body: { id: MCP_1, enabled: false },
    }))
    assert.equal(mcpPatchOk.status, 200)
    assertStripeHeaders(mcpPatchOk, undefined, 'idem-mcp-patch-1')
    assert.equal(((await mcpPatchOk.json()) as { server: { enabled: boolean } }).server.enabled, false)
  }

  // Non-idempotent personal MCP DELETE accepts incoming Idempotency-Key without falsely echoing it
  const mcpDeleteOk = await mcpRoute.DELETE(makeReq('/api/integrations/mcp', {
    method: 'DELETE',
    headers: { [IDEMPOTENCY_KEY_HEADER]: 'idem-mcp-del-1' },
    body: { id: MCP_1 },
  }))
  assert.equal(mcpDeleteOk.status, 200)
  assertStripeHeaders(mcpDeleteOk, undefined, null)
  assert.deepEqual(await mcpDeleteOk.json(), { deleted: true })

  const wsDetailOk = await workspaceMcpDetailRoute.GET(
    makeReq(`/api/workspaces/${WS_A}/mcp-servers/${WS_MCP_1}`),
    wsServerParams,
  )
  assert.equal(wsDetailOk.status, 200)
  assertStripeHeaders(wsDetailOk)
  const wsDetailJson = await wsDetailOk.json() as Record<string, unknown>
  assert.equal('server' in wsDetailJson, false)
  assert.equal(wsDetailJson.id, WS_MCP_1)
})
