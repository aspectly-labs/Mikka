import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import {
  CHAT_FILE_CHUNK_BYTES,
  CHAT_FILE_MAX_BYTES,
  type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import { LOOPBACK_IPV4 } from '@mikka/protocol/host-constants'
import {
  OPEN_ARTIFACT_BRIDGE_SIGNATURE_HEADER,
  OPEN_ARTIFACT_BRIDGE_TIMESTAMP_HEADER,
} from '@mikka/protocol/open-artifact'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { ActionFailureError } from '@/lib/action-error'
import {
  signOpenArtifactBridgePayload,
  verifyOpenArtifactBridgeHttpRequest,
} from '@/lib/artifacts/open-artifact-bridge'
import {
  isOpenArtifactTypeEnabled,
  openArtifactEmbedUrl,
  readOpenArtifactConfig,
  readPublicOpenArtifactConfig,
} from '@/lib/artifacts/open-artifact-config'
import { ChatFileError } from '@/lib/chat-attachments/extract'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { isMikkaErrorContract } from '@/lib/primitives/error-contract'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'
import { WorkspaceStorageError } from '@/lib/workspace-storage/error'

const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const ARTIFACT_ID = '33333333-3333-4333-8333-333333333333'
const FILE_ID = '44444444-4444-4444-8444-444444444444'
const BOT_ID = '55555555-5555-4555-8555-555555555555'
const OWNER_ID = 'user-stripe-owner'
const BRIDGE_SECRET = 'stripe-test-open-artifact-secret-0123456789'
const HOST_ORIGIN = 'https://artifacts.mikka.example'

const originalBridgeSecret = process.env.OPEN_ARTIFACT_BRIDGE_SECRET
const originalHostOrigin = process.env.OPEN_ARTIFACT_HOST_ORIGIN

type MockFileRow = {
  id: string
  name: string
  mediaType: string
  size: number
  userId: string
  botId: string | null
  conversationId: string | null
  runId: string | null
  state: 'uploading' | 'ready'
  sha256: string | null
  storageKey: string | null
  uploadKey: string | null
  inlineData: Buffer | null
  textContent: string | null
  usedAt: Date | null
  uploadExpiresAt: Date | null
  removedAt: Date | null
}

const VALID_IMAGE = {
  src: 'https://upload.wikimedia.org/wikipedia/commons/fixture.jpg',
  width: 500,
  height: 300,
  title: 'Fixture',
  source: 'https://commons.wikimedia.org/wiki/File:Fixture.jpg',
  author: 'Fixture Author',
  license: 'CC0',
}

const state = {
  user: null as Record<PropertyKey, unknown> | null,
  tokenWorkspaceId: undefined as string | undefined,
  writeAllowed: true,
  workspaceContextId: WS_A,
  workspaceContextThrows: null as Error | null,
  outsideToken: false,

  saveOutcome: null as unknown,
  saveThrows: null as Error | null,
  saveCalls: [] as Array<{ editor: unknown; artifactId: string; input: unknown }>,

  overridePublicConfig: undefined as unknown,
  publicConfigThrows: null as Error | null,

  wakeOutcome: null as unknown,
  wakeThrows: null as Error | null,
  wakeCalls: [] as unknown[],

  fileScopeWorkspace: WS_A,
  beginOutcome: null as unknown,
  beginThrows: null as Error | null,
  beginCalls: [] as Array<{ userId: string; scope: ChatFileScope; input: unknown; direct: boolean }>,
  completeOutcome: null as unknown,
  completeThrows: null as Error | null,
  completeCalls: [] as Array<{ userId: string; id: string; bytes?: Uint8Array; tokenWorkspaceId?: string }>,
  partOutcome: null as unknown,
  partThrows: null as Error | null,
  partCalls: [] as Array<{ userId: string; id: string; part: number; bytes: Uint8Array; tokenWorkspaceId?: string }>,

  readFile: null as MockFileRow | null,
  readFileThrows: null as Error | null,
  downloadUrl: null as string | null,
  downloadBody: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) as Uint8Array | ReadableStream<Uint8Array>,
  downloadBodyThrows: null as Error | null,
  removeThrows: null as Error | null,
  removeCalls: [] as Array<{ userId: string; id: string; tokenWorkspaceId?: string }>,

  transcribeText: 'Ship the Stripe contract',
  transcribeThrows: null as Error | null,
  transcribeCalls: [] as Array<{ userId: string; workspaceId: string; bytes: Uint8Array }>,

  cachedImage: VALID_IMAGE as unknown,
  imageThrows: null as Error | null,
  imageCalls: [] as Array<{ query: string; signal?: AbortSignal }>,
}

function buildSession() {
  if (!state.user) return null
  return {
    user: state.user,
    session: { id: 'sess-stripe-1' },
    ...(state.tokenWorkspaceId ? { tokenWorkspaceId: state.tokenWorkspaceId } : {}),
  }
}

mock.module('@/lib/api-auth', {
  namedExports: {
    getApiSession: async () => buildSession(),
    auth: { api: { getSession: async () => buildSession() } },
    apiWorkspaceAllowed: (session: { tokenWorkspaceId?: string } | null, workspaceId: string) =>
      !session?.tokenWorkspaceId || session.tokenWorkspaceId.toLowerCase() === workspaceId.toLowerCase(),
  },
})

mock.module('@/lib/mobile-api', {
  namedExports: {
    mobileUser: async () => state.user,
    writeAllowed: () => state.writeAllowed,
  },
})

mock.module('@/lib/tokens/scope', {
  namedExports: {
    artifactOutsideToken: async () => state.outsideToken,
  },
})

mock.module('@/lib/workspace-access', {
  namedExports: {
    WorkspaceError,
    loadWorkspaceContext: async () => {
      if (state.workspaceContextThrows) throw state.workspaceContextThrows
      return {
        workspace: { id: state.workspaceContextId, name: 'Workspace A', kind: 'team' as const },
        choices: [{ id: state.workspaceContextId, name: 'Workspace A', kind: 'team' as const }],
        currentUserId: OWNER_ID,
        role: 'admin' as const,
        currentUser: { name: 'Alex', email: 'alex@example.test', image: null },
      }
    },
  },
})

mock.module('@/lib/artifacts/store', {
  namedExports: {
    saveArtifactVersion: async (editor: unknown, artifactId: string, input: unknown) => {
      state.saveCalls.push({ editor, artifactId, input })
      if (state.saveThrows) throw state.saveThrows
      return state.saveOutcome
    },
  },
})

mock.module('@/lib/artifacts/open-artifact-config', {
  namedExports: {
    readOpenArtifactConfig,
    isOpenArtifactTypeEnabled,
    openArtifactEmbedUrl,
    readPublicOpenArtifactConfig: () => {
      if (state.publicConfigThrows) throw state.publicConfigThrows
      if (state.overridePublicConfig !== undefined) return state.overridePublicConfig
      return readPublicOpenArtifactConfig()
    },
  },
})

mock.module('@/lib/artifacts/open-artifact-bridge', {
  namedExports: {
    verifyOpenArtifactBridgeHttpRequest,
    deliverOpenArtifactWake: async (payload: unknown) => {
      state.wakeCalls.push(payload)
      if (state.wakeThrows) throw state.wakeThrows
      return state.wakeOutcome
    },
  },
})

mock.module('@/lib/chat-attachments/store', {
  namedExports: {
    authorizeFileScope: async () => state.fileScopeWorkspace,
    uploadChatFilePart: async (
      userId: string,
      id: string,
      part: number,
      bytes: Uint8Array,
      tokenWorkspaceId?: string,
    ) => {
      state.partCalls.push({ userId, id, part, bytes, tokenWorkspaceId })
      if (state.partThrows) throw state.partThrows
      return state.partOutcome
    },
    fileScope: (file: Pick<MockFileRow, 'botId' | 'conversationId' | 'runId'>): ChatFileScope =>
      file.botId
        ? { kind: 'bot', id: file.botId }
        : file.conversationId
          ? { kind: 'group', id: file.conversationId }
          : { kind: 'thread', id: file.runId! },
    chatFileExpired: (file: Pick<MockFileRow, 'state' | 'storageKey' | 'inlineData'>) =>
      file.state === 'ready' && file.storageKey === null && file.inlineData === null,
    readChatFile: async () => {
      if (state.readFileThrows) throw state.readFileThrows
      if (!state.readFile) throw new ChatFileError('notFound')
      return state.readFile
    },
    chatFileBrowserDownloadUrl: async () => state.downloadUrl,
    chatFileDownloadBody: async () => {
      if (state.downloadBodyThrows) throw state.downloadBodyThrows
      return state.downloadBody
    },
    removeChatFile: async (userId: string, id: string, tokenWorkspaceId?: string) => {
      state.removeCalls.push({ userId, id, tokenWorkspaceId })
      if (state.removeThrows) throw state.removeThrows
    },
  },
})

mock.module('@/lib/chat-attachments/upload', {
  namedExports: {
    beginChatFile: async (
      userId: string,
      scope: ChatFileScope,
      input: unknown,
      direct: boolean,
    ) => {
      state.beginCalls.push({ userId, scope, input, direct })
      if (state.beginThrows) throw state.beginThrows
      return state.beginOutcome
    },
    completeChatFile: async (
      userId: string,
      id: string,
      bytes?: Uint8Array,
      tokenWorkspaceId?: string,
    ) => {
      state.completeCalls.push({ userId, id, bytes, tokenWorkspaceId })
      if (state.completeThrows) throw state.completeThrows
      return state.completeOutcome
    },
  },
})

mock.module('@/lib/chat-attachments/transcribe', {
  namedExports: {
    transcribeChatAudio: async (userId: string, workspaceId: string, bytes: Uint8Array) => {
      state.transcribeCalls.push({ userId, workspaceId, bytes })
      if (state.transcribeThrows) throw state.transcribeThrows
      return state.transcribeText
    },
  },
})

mock.module('@/lib/agent-images-server', {
  namedExports: {
    findCachedAgentImage: async (query: string, signal?: AbortSignal) => {
      state.imageCalls.push({ query, signal })
      if (state.imageThrows) throw state.imageThrows
      return state.cachedImage
    },
  },
})

let versionsPOST: typeof import('../app/api/artifacts/[artifactId]/versions/route')['POST']
let openArtifactConfigGET: typeof import('../app/api/artifacts/open-artifact/config/route')['GET']
let openArtifactWakePOST: typeof import('../app/api/artifacts/open-artifact/wake/route')['POST']
let attachmentsPOST: typeof import('../app/api/chat/attachments/route')['POST']
let attachmentByIdGET: typeof import('../app/api/chat/attachments/[id]/route')['GET']
let attachmentByIdDELETE: typeof import('../app/api/chat/attachments/[id]/route')['DELETE']
let dictationPOST: typeof import('../app/api/chat/dictation/route')['POST']
let agentImagesGET: typeof import('../app/api/agent/images/route')['GET']

before(async () => {
  ;({ POST: versionsPOST } = await import('../app/api/artifacts/[artifactId]/versions/route'))
  ;({ GET: openArtifactConfigGET } = await import('../app/api/artifacts/open-artifact/config/route'))
  ;({ POST: openArtifactWakePOST } = await import('../app/api/artifacts/open-artifact/wake/route'))
  ;({ POST: attachmentsPOST } = await import('../app/api/chat/attachments/route'))
  ;({ GET: attachmentByIdGET, DELETE: attachmentByIdDELETE } = await import(
    '../app/api/chat/attachments/[id]/route'
  ))
  ;({ POST: dictationPOST } = await import('../app/api/chat/dictation/route'))
  ;({ GET: agentImagesGET } = await import('../app/api/agent/images/route'))
})

after(() => {
  if (originalBridgeSecret === undefined) delete process.env.OPEN_ARTIFACT_BRIDGE_SECRET
  else process.env.OPEN_ARTIFACT_BRIDGE_SECRET = originalBridgeSecret
  if (originalHostOrigin === undefined) delete process.env.OPEN_ARTIFACT_HOST_ORIGIN
  else process.env.OPEN_ARTIFACT_HOST_ORIGIN = originalHostOrigin
})

function setUser(patWorkspaceId?: string) {
  state.tokenWorkspaceId = patWorkspaceId
  state.user = {
    id: OWNER_ID,
    name: 'Alex',
    email: 'alex@example.test',
    image: null,
    ...(patWorkspaceId ? { [tokenWorkspace]: patWorkspaceId } : {}),
    [enterprisePrincipal]: patWorkspaceId
      ? { kind: 'pat' as const, tokenId: 'tok-1', workspaceId: patWorkspaceId }
      : { kind: 'session' as const, sessionId: 'sess-stripe-1' },
  }
}

function assertStripeHeaders(response: Response, expectedRequestId?: string) {
  const reqId = response.headers.get(REQUEST_ID_HEADER)
  assert.ok(reqId && reqId.length > 0, 'X-Request-Id must be set')
  if (expectedRequestId) assert.equal(reqId, expectedRequestId)
  assert.equal(response.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(response.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
}

function signedWakeRequest(
  url: string,
  bodyObj: unknown,
  extraHeaders: Record<string, string> = {},
  overrideSig?: string,
) {
  const rawBody = JSON.stringify(bodyObj)
  const { timestamp, signature } = signOpenArtifactBridgePayload(rawBody, BRIDGE_SECRET)
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [OPEN_ARTIFACT_BRIDGE_TIMESTAMP_HEADER]: timestamp,
      [OPEN_ARTIFACT_BRIDGE_SIGNATURE_HEADER]: overrideSig ?? signature,
      ...extraHeaders,
    },
    body: rawBody,
  })
}

beforeEach(() => {
  process.env.OPEN_ARTIFACT_BRIDGE_SECRET = BRIDGE_SECRET
  process.env.OPEN_ARTIFACT_HOST_ORIGIN = HOST_ORIGIN
  setUser()
  state.writeAllowed = true
  state.workspaceContextId = WS_A
  state.workspaceContextThrows = null
  state.outsideToken = false

  state.saveOutcome = {
    artifactId: ARTIFACT_ID,
    version: 2,
    title: 'Updated Spec',
    kind: 'markdown',
    authorName: 'Alex',
    authorHarness: null,
    createdAt: '2026-12-25T12:00:00.000Z',
  }
  state.saveThrows = null
  state.saveCalls = []

  state.overridePublicConfig = undefined
  state.publicConfigThrows = null

  state.wakeOutcome = {
    ok: true,
    delivered: true,
    classification: 'fenced_notice',
    artifactId: ARTIFACT_ID,
    eventId: 'evt-1',
  }
  state.wakeThrows = null
  state.wakeCalls = []

  state.fileScopeWorkspace = WS_A
  state.beginOutcome = { id: FILE_ID, chunkSize: CHAT_FILE_CHUNK_BYTES }
  state.beginThrows = null
  state.beginCalls = []
  state.completeOutcome = { id: FILE_ID, name: 'spec.png', mediaType: 'image/png', size: 4 }
  state.completeThrows = null
  state.completeCalls = []
  state.partOutcome = { received: 4 }
  state.partThrows = null
  state.partCalls = []

  state.readFile = {
    id: FILE_ID,
    name: 'diagram.png',
    mediaType: 'image/png',
    size: 4,
    userId: OWNER_ID,
    botId: BOT_ID,
    conversationId: null,
    runId: null,
    state: 'ready',
    sha256: 'a'.repeat(64),
    storageKey: null,
    uploadKey: null,
    inlineData: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    textContent: null,
    usedAt: null,
    uploadExpiresAt: null,
    removedAt: null,
  }
  state.readFileThrows = null
  state.downloadUrl = null
  state.downloadBody = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  state.downloadBodyThrows = null
  state.removeThrows = null
  state.removeCalls = []

  state.transcribeText = 'Ship the Stripe contract'
  state.transcribeThrows = null
  state.transcribeCalls = []

  state.cachedImage = VALID_IMAGE
  state.imageThrows = null
  state.imageCalls = []
})

// ---------------------------------------------------------------------------
// 1. POST /api/artifacts/[artifactId]/versions
// ---------------------------------------------------------------------------

test('artifacts/[artifactId]/versions enforces Stripe headers, honest non-idempotency, PAT fencing, validation, conflict shape, and safe 500s', async () => {
  const send = (
    artifactId: string,
    body: BodyInit | null,
    headers: Record<string, string> = {},
    query = '',
  ) =>
    versionsPOST(
      new Request(`https://mikka.test/api/artifacts/${artifactId}/versions${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      }),
      { params: Promise.resolve({ artifactId }) },
    )

  // Valid save with custom X-Request-Id; non-idempotent POST must NOT falsely echo Idempotency-Key
  const ok = await send(
    ARTIFACT_ID,
    JSON.stringify({ title: 'Updated Spec', content: '# Hello', expectedVersion: 1 }),
    { [REQUEST_ID_HEADER]: 'req_art_001', [IDEMPOTENCY_KEY_HEADER]: 'idem-art-1' },
  )
  assert.equal(ok.status, 201)
  assertStripeHeaders(ok, 'req_art_001')
  assert.equal(ok.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await ok.json(), state.saveOutcome)

  // Unexpected query param rejected 400
  const badQuery = await send(ARTIFACT_ID, JSON.stringify({ content: '# Hi' }), {}, '?force=1')
  assert.equal(badQuery.status, 400)
  const badQueryBody = await badQuery.json()
  assert.equal(isMikkaErrorContract(badQueryBody.error), true)
  assert.equal(badQueryBody.error.param, 'force')

  // PAT workspace fencing blocks cross-workspace header and mismatched loaded workspace
  setUser(WS_A)
  const patHeaderMismatch = await send(ARTIFACT_ID, JSON.stringify({ content: '# Hi' }), {
    'x-mikka-workspace-id': WS_B,
  })
  assert.equal(patHeaderMismatch.status, 403)
  state.workspaceContextId = WS_B
  const patLoadedMismatch = await send(ARTIFACT_ID, JSON.stringify({ content: '# Hi' }))
  assert.equal(patLoadedMismatch.status, 403)
  state.workspaceContextId = WS_A
  setUser()

  // Invalid UUID -> 404 canonical contract; non-JSON -> 415; oversized -> 413 MESSAGE_TOO_LONG
  const badUuid = await send('not-a-uuid', JSON.stringify({ content: '# Hi' }))
  assert.equal(badUuid.status, 404)
  assert.equal((await badUuid.json()).error.code, 'RESOURCE_NOT_FOUND')

  const badCt = await send(ARTIFACT_ID, JSON.stringify({ content: '# Hi' }), {
    'content-type': 'text/plain',
  })
  assert.equal(badCt.status, 415)

  const huge = await send(ARTIFACT_ID, JSON.stringify({ content: 'x'.repeat(1_200_000) }))
  assert.equal(huge.status, 413)
  const hugeBody = await huge.json()
  assert.equal(isMikkaErrorContract(hugeBody.error), true)
  assert.equal(hugeBody.error.code, 'MESSAGE_TOO_LONG')

  // Version conflict preserves exact backward-compatible 409 shape
  state.saveOutcome = { error: 'version_conflict', message: 'Conflict', currentVersion: 5 }
  const conflict = await send(ARTIFACT_ID, JSON.stringify({ content: '# Stale', expectedVersion: 4 }))
  assert.equal(conflict.status, 409)
  assertStripeHeaders(conflict)
  assert.deepEqual(await conflict.json(), {
    error: 'artifactVersionConflict',
    code: 'version_conflict',
    currentVersion: 5,
    params: { currentVersion: 5 },
  })

  // ActionFailureError maps cleanly
  state.saveThrows = new ActionFailureError('workspaceAccessDenied')
  const denied = await send(ARTIFACT_ID, JSON.stringify({ content: '# Denied' }))
  assert.equal(denied.status, 403)

  // Transient DB failure in loadWorkspaceContext returns safe 500 + nosniff without leaking details
  state.saveThrows = null
  state.workspaceContextThrows = new Error('transient neon error /var/db/secret_conn')
  const wsBoom = await send(ARTIFACT_ID, JSON.stringify({ content: '# Transient' }), {
    [REQUEST_ID_HEADER]: 'req_art_ws_500',
  })
  assert.equal(wsBoom.status, 500)
  assertStripeHeaders(wsBoom, 'req_art_ws_500')
  assert.equal(wsBoom.headers.get('x-content-type-options'), 'nosniff')
  const wsBoomText = await wsBoom.text()
  assert.doesNotMatch(wsBoomText, /\/var\/db\/secret_conn|transient neon/)
  assert.equal(JSON.parse(wsBoomText).error.code, 'INTERNAL_ERROR')
  state.workspaceContextThrows = null

  // Unexpected internal error in saveArtifactVersion never leaks secrets/paths/stack
  state.saveThrows = new Error('PG failure at /srv/private/db.ts secret=sk_live_12345')
  const boom = await send(ARTIFACT_ID, JSON.stringify({ content: '# Boom' }), {
    [REQUEST_ID_HEADER]: 'req_art_500',
  })
  assert.equal(boom.status, 500)
  assertStripeHeaders(boom, 'req_art_500')
  assert.equal(boom.headers.get('x-content-type-options'), 'nosniff')
  const boomText = await boom.text()
  assert.doesNotMatch(boomText, /\/srv\/private|sk_live_12345|PG failure/)
  const boomBody = JSON.parse(boomText)
  assert.equal(isMikkaErrorContract(boomBody.error), true)
  assert.equal(boomBody.error.code, 'INTERNAL_ERROR')
  assert.equal(boomBody.error.requestId, 'req_art_500')
})

// ---------------------------------------------------------------------------
// 2. GET /api/artifacts/open-artifact/config
// ---------------------------------------------------------------------------

test('artifacts/open-artifact/config enforces auth, origin, query bounds, secret stripping, and safe failure', async () => {
  const req = (path = '', headers: Record<string, string> = {}) =>
    openArtifactConfigGET(
      new Request(`https://mikka.test/api/artifacts/open-artifact/config${path}`, {
        method: 'GET',
        headers: { origin: 'https://mikka.test', ...headers },
      }),
    )

  // Unauthenticated -> 401
  state.user = null
  const unauth = await req()
  assert.equal(unauth.status, 401)
  assertStripeHeaders(unauth)
  setUser()

  // Cross-origin -> 403
  const cross = await req('', { origin: 'https://evil.example' })
  assert.equal(cross.status, 403)
  assertStripeHeaders(cross)

  // Unexpected query param -> 400 VALIDATION_ERROR
  const extraQuery = await req('?debug=true', { [REQUEST_ID_HEADER]: 'req_cfg_bad' })
  assert.equal(extraQuery.status, 400)
  assertStripeHeaders(extraQuery, 'req_cfg_bad')
  const extraBody = await extraQuery.json()
  assert.equal(isMikkaErrorContract(extraBody.error), true)
  assert.equal(extraBody.error.param, 'debug')

  // Secret stripping defense-in-depth (even if config helper returns extra secret fields)
  state.overridePublicConfig = {
    enabled: true,
    hostOrigin: HOST_ORIGIN,
    enabledTypes: ['docs', 'slides'],
    bridgeSecret: 'MUST_NEVER_LEAK',
    internalPath: '/etc/mikka/secrets',
  }
  const ok = await req('', { [REQUEST_ID_HEADER]: 'req_cfg_ok' })
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'req_cfg_ok')
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  const okData = await ok.json()
  assert.deepEqual(okData, {
    enabled: true,
    hostOrigin: HOST_ORIGIN,
    enabledTypes: ['docs', 'slides'],
  })
  assert.equal('bridgeSecret' in okData, false)
  assert.equal('internalPath' in okData, false)

  // Invalid non-HTTPS non-loopback hostOrigin fails closed to disabled
  state.overridePublicConfig = {
    enabled: true,
    hostOrigin: 'http://evil.example/hijack',
    enabledTypes: ['docs'],
  }
  const failClosed = await req()
  assert.equal(failClosed.status, 200)
  assert.deepEqual(await failClosed.json(), {
    enabled: false,
    hostOrigin: null,
    enabledTypes: [],
  })

  // Unexpected throw returns safe 500 without leaking details
  state.overridePublicConfig = undefined
  state.publicConfigThrows = new Error('env leak /var/secrets/bridge.key')
  const failed = await req()
  assert.equal(failed.status, 500)
  const failedText = await failed.text()
  assert.doesNotMatch(failedText, /bridge\.key|\/var\/secrets/)
  assert.equal(JSON.parse(failedText).error.code, 'INTERNAL_ERROR')
})

// ---------------------------------------------------------------------------
// 3. POST /api/artifacts/open-artifact/wake
// ---------------------------------------------------------------------------

test('artifacts/open-artifact/wake enforces HMAC auth, genuine Idempotency-Key->dedupeKey retry, 409 conflict, strict Zod, and safe errors', async () => {
  const url = 'https://mikka.test/api/artifacts/open-artifact/wake'
  const validPayload = {
    externalId: 'art_slide_1',
    reason: 'comment',
    from: { kind: 'collaborator', subject: 'user-2', name: 'Bob' },
    text: 'Please tighten the summary',
  }

  // Bad signature -> 401 before handler runs
  const badSig = await openArtifactWakePOST(
    signedWakeRequest(url, validPayload, {}, `sha256=${'0'.repeat(64)}`),
  )
  assert.equal(badSig.status, 401)
  assertStripeHeaders(badSig)
  assert.equal(state.wakeCalls.length, 0)

  // Valid signed wake + genuine Idempotency-Key retry forwards identical durable dedupeKey both times
  const ok = await openArtifactWakePOST(
    signedWakeRequest(url, validPayload, {
      [REQUEST_ID_HEADER]: 'req_wake_1',
      [IDEMPOTENCY_KEY_HEADER]: 'wake-idem-key-1',
    }),
  )
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'req_wake_1')
  assert.equal(ok.headers.get(IDEMPOTENCY_KEY_HEADER), 'wake-idem-key-1')
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')

  const retry = await openArtifactWakePOST(
    signedWakeRequest(url, validPayload, {
      [REQUEST_ID_HEADER]: 'req_wake_2',
      [IDEMPOTENCY_KEY_HEADER]: 'wake-idem-key-1',
    }),
  )
  assert.equal(retry.status, 200)
  assertStripeHeaders(retry, 'req_wake_2')
  assert.equal(retry.headers.get(IDEMPOTENCY_KEY_HEADER), 'wake-idem-key-1')
  assert.equal(state.wakeCalls.length, 2)
  assert.equal((state.wakeCalls[0] as { dedupeKey?: string }).dedupeKey, 'wake-idem-key-1')
  assert.equal((state.wakeCalls[1] as { dedupeKey?: string }).dedupeKey, 'wake-idem-key-1')

  // Conflicting Idempotency-Key vs body dedupeKey -> 409 RESOURCE_CONFLICT
  const conflictKey = await openArtifactWakePOST(
    signedWakeRequest(url, { ...validPayload, dedupeKey: 'body-key' }, {
      [IDEMPOTENCY_KEY_HEADER]: 'header-key',
    }),
  )
  assert.equal(conflictKey.status, 409)
  const conflictKeyBody = await conflictKey.json()
  assert.equal(isMikkaErrorContract(conflictKeyBody.error), true)
  assert.equal(conflictKeyBody.error.code, 'RESOURCE_CONFLICT')
  assert.equal(conflictKeyBody.error.param, IDEMPOTENCY_KEY_HEADER)

  // Extra unexpected field on root or nested sender rejected 400
  const extraField = await openArtifactWakePOST(
    signedWakeRequest(url, { ...validPayload, injectedAdmin: true }),
  )
  assert.equal(extraField.status, 400)
  assert.equal((await extraField.json()).error.code, 'VALIDATION_ERROR')

  const extraSenderField = await openArtifactWakePOST(
    signedWakeRequest(url, {
      ...validPayload,
      from: { ...validPayload.from, spoofedOwner: true },
    }),
  )
  assert.equal(extraSenderField.status, 400)

  // Unexpected query param rejected 400
  const extraQuery = await openArtifactWakePOST(signedWakeRequest(`${url}?extra=1`, validPayload))
  assert.equal(extraQuery.status, 400)
  assert.equal((await extraQuery.json()).error.param, 'extra')

  // Wrong content-type rejected 415
  const wrongCt = await openArtifactWakePOST(
    signedWakeRequest(url, validPayload, { 'content-type': 'text/plain' }),
  )
  assert.equal(wrongCt.status, 415)

  // Domain 404/403 from deliverOpenArtifactWake mapped cleanly to MikkaErrorContract
  state.wakeOutcome = { ok: false, status: 404, error: 'artifactNotFound' }
  const missing = await openArtifactWakePOST(signedWakeRequest(url, validPayload))
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).error.code, 'RESOURCE_NOT_FOUND')

  state.wakeOutcome = { ok: false, status: 403, error: 'workspaceAccessDenied' }
  const forbidden = await openArtifactWakePOST(signedWakeRequest(url, validPayload))
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json()).error.code, 'WORKSPACE_ACCESS_DENIED')

  // Overly long Idempotency-Key (> 200 chars) rejected 400
  const longKey = await openArtifactWakePOST(
    signedWakeRequest(url, validPayload, { [IDEMPOTENCY_KEY_HEADER]: 'k'.repeat(201) }),
  )
  assert.equal(longKey.status, 400)
  assert.equal((await longKey.json()).error.param, IDEMPOTENCY_KEY_HEADER)

  // Missing bridge secret fails closed with 503
  delete process.env.OPEN_ARTIFACT_BRIDGE_SECRET
  const unconfigured = await openArtifactWakePOST(signedWakeRequest(url, validPayload))
  assert.equal(unconfigured.status, 503)
  process.env.OPEN_ARTIFACT_BRIDGE_SECRET = BRIDGE_SECRET

  // Unexpected error returns safe 500 with zero leakage
  state.wakeThrows = new Error('DB secret token=mkp_secret_leak')
  const crash = await openArtifactWakePOST(signedWakeRequest(url, validPayload))
  assert.equal(crash.status, 500)
  const crashText = await crash.text()
  assert.doesNotMatch(crashText, /mkp_secret_leak|DB secret/)
  assert.equal(JSON.parse(crashText).error.code, 'INTERNAL_ERROR')
})

// ---------------------------------------------------------------------------
// 4. POST /api/chat/attachments
// ---------------------------------------------------------------------------

test('chat/attachments preserves binary streaming + JSON control flow while enforcing strict bounds, query, MIME, and PAT fencing', async () => {
  const baseUrl = 'https://mikka.test/api/chat/attachments'

  // Unauthenticated -> 401
  state.user = null
  const unauth = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'complete', id: FILE_ID }),
    }),
  )
  assert.equal(unauth.status, 401)
  assertStripeHeaders(unauth)
  setUser()

  // Cross-origin -> 403 preserving string error + additive errorContract
  state.writeAllowed = false
  const cross = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ operation: 'complete', id: FILE_ID }),
    }),
  )
  assert.equal(cross.status, 403)
  const crossBody = await cross.json()
  assert.equal(crossBody.error, 'originNotAllowed')
  assert.equal(isMikkaErrorContract(crossBody.errorContract), true)
  state.writeAllowed = true

  // JSON init with transport=direct + X-Request-Id; non-idempotent POST must NOT falsely echo Idempotency-Key
  const initRes = await attachmentsPOST(
    new Request(`${baseUrl}?transport=direct`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [REQUEST_ID_HEADER]: 'req_att_init',
        [IDEMPOTENCY_KEY_HEADER]: 'idem-att-1',
      },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'diagram.png',
        size: 128,
        mediaType: 'image/png',
      }),
    }),
  )
  assert.equal(initRes.status, 200)
  assertStripeHeaders(initRes, 'req_att_init')
  assert.equal(initRes.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(state.beginCalls.length, 1)
  assert.equal(state.beginCalls[0].direct, true)

  // Desktop protocol forces direct=false even with ?transport=direct; JSON complete passes tokenWorkspaceId
  const desktopInit = await attachmentsPOST(
    new Request(`${baseUrl}?transport=direct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mikka-desktop-protocol': '1' },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'notes.md',
        size: 32,
        mediaType: 'text/markdown',
      }),
    }),
  )
  assert.equal(desktopInit.status, 200)
  assert.equal(state.beginCalls[1].direct, false)

  const completeJson = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'complete', id: FILE_ID }),
    }),
  )
  assert.equal(completeJson.status, 200)
  assert.deepEqual(await completeJson.json(), state.completeOutcome)
  assert.equal(state.completeCalls.length, 1)
  assert.equal(state.completeCalls[0].bytes, undefined)

  // Oversized JSON (> 4096 bytes) rejected 413 without buffering unbounded body
  const hugeJson = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'a'.repeat(5000),
        size: 128,
        mediaType: 'text/plain',
      }),
    }),
  )
  assert.equal(hugeJson.status, 413)
  const hugeJsonBody = await hugeJson.json()
  assert.equal(hugeJsonBody.error, 'tooLarge')
  assert.equal(hugeJsonBody.errorContract.code, 'MESSAGE_TOO_LONG')

  // Unsupported content-type and startsWith spoof rejected 415
  const spoofCt = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream-evil' },
      body: new Uint8Array([1, 2, 3]),
    }),
  )
  assert.equal(spoofCt.status, 415)

  // Binary chunk upload preserves exact Uint8Array bytes
  const chunkBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const partOk = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}&part=0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream; charset=binary' },
      body: chunkBytes,
    }),
  )
  assert.equal(partOk.status, 200)
  assertStripeHeaders(partOk)
  assert.deepEqual(await partOk.json(), { received: 4 })
  assert.equal(state.partCalls.length, 1)
  assert.deepEqual(Array.from(state.partCalls[0].bytes), [0x89, 0x50, 0x4e, 0x47])

  // Single-shot inline binary upload (?id=<uuid> without part) completes with exact bytes
  const singleShot = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunkBytes,
    }),
  )
  assert.equal(singleShot.status, 200)
  assert.equal(state.completeCalls.length, 2)
  assert.deepEqual(Array.from(state.completeCalls[1].bytes ?? []), [0x89, 0x50, 0x4e, 0x47])

  // Empty 0-byte binary upload and malformed content-length rejected 400
  const emptyBin = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}&part=0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array([]),
    }),
  )
  assert.equal(emptyBin.status, 400)

  const badLength = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}&part=0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': 'not-a-number' },
      body: chunkBytes,
    }),
  )
  assert.equal(badLength.status, 400)

  // Empty part= query param (old z.coerce bug) and invalid/out-of-range part rejected 400
  for (const badQuery of [
    `?id=${FILE_ID}&part=`,
    `?id=${FILE_ID}&part=-1`,
    `?id=${FILE_ID}&part=9`,
    `?id=${FILE_ID}&part=999`,
    `?id=${FILE_ID}&part=1000`,
    `?id=${FILE_ID}&part=0&part=1`,
    `?id=${FILE_ID}&extra=1`,
    `?id=not-a-uuid`,
  ]) {
    const res = await attachmentsPOST(
      new Request(`${baseUrl}${badQuery}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: chunkBytes,
      }),
    )
    assert.equal(res.status, 400, `expected 400 for ${badQuery}`)
    const errBody = await res.json()
    assert.equal(errBody.error, 'unreadable')
    assert.equal(isMikkaErrorContract(errBody.errorContract), true)
  }

  // Oversized binary chunk (> 3 MiB) rejected 413 with string 'tooLarge' + errorContract
  const oversizedChunk = await attachmentsPOST(
    new Request(`${baseUrl}?id=${FILE_ID}&part=0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(CHAT_FILE_CHUNK_BYTES + 1),
    }),
  )
  assert.equal(oversizedChunk.status, 413)
  assert.equal((await oversizedChunk.json()).error, 'tooLarge')

  // PAT workspace mismatch on init fails closed with anti-enumeration 404
  setUser(WS_B)
  state.fileScopeWorkspace = WS_A
  const patBlocked = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'secret.pdf',
        size: 64,
        mediaType: 'application/pdf',
      }),
    }),
  )
  assert.equal(patBlocked.status, 404)
  assert.equal((await patBlocked.json()).error, 'notFound')
  setUser()

  // WorkspaceStorageError preserves status (413/429) and detail fields + errorContract
  state.beginThrows = new WorkspaceStorageError('storageFull', {
    usedBytes: CHAT_FILE_MAX_BYTES,
    limitBytes: CHAT_FILE_MAX_BYTES,
  })
  const full = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'big.bin',
        size: 100,
        mediaType: 'application/octet-stream',
      }),
    }),
  )
  assert.equal(full.status, 413)
  const fullBody = await full.json()
  assert.equal(fullBody.error, 'storageFull')
  assert.equal(fullBody.limitBytes, CHAT_FILE_MAX_BYTES)
  assert.equal(isMikkaErrorContract(fullBody.errorContract), true)

  // Unexpected internal error returns 503 unavailable with zero leakage
  state.beginThrows = new Error('R2 secret key=r2_secret_xyz failed')
  const crash = await attachmentsPOST(
    new Request(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'init',
        scope: { kind: 'bot', id: BOT_ID },
        name: 'ok.txt',
        size: 10,
        mediaType: 'text/plain',
      }),
    }),
  )
  assert.equal(crash.status, 503)
  const crashText = await crash.text()
  assert.doesNotMatch(crashText, /r2_secret_xyz/)
  assert.equal(JSON.parse(crashText).error, 'unavailable')
})

// ---------------------------------------------------------------------------
// 5. GET & DELETE /api/chat/attachments/[id]
// ---------------------------------------------------------------------------

test('chat/attachments/[id] preserves binary download & security headers while enforcing query/redirect/PAT/idempotency bounds', async () => {
  const getReq = (id: string, query = '', headers: Record<string, string> = {}) =>
    attachmentByIdGET(
      new Request(`https://mikka.test/api/chat/attachments/${id}${query}`, { method: 'GET', headers }),
      { params: Promise.resolve({ id }) },
    )
  const delReq = (id: string, query = '', headers: Record<string, string> = {}) =>
    attachmentByIdDELETE(
      new Request(`https://mikka.test/api/chat/attachments/${id}${query}`, { method: 'DELETE', headers }),
      { params: Promise.resolve({ id }) },
    )

  // Binary download preserves exact ArrayBuffer, Content-Type, Content-Disposition, CSP, nosniff, and Stripe headers
  const binRes = await getReq(FILE_ID, '', { [REQUEST_ID_HEADER]: 'req_dl_1' })
  assert.equal(binRes.status, 200)
  assertStripeHeaders(binRes, 'req_dl_1')
  assert.equal(binRes.headers.get('content-type'), 'image/png')
  assert.match(binRes.headers.get('content-disposition') ?? '', /^inline;/)
  assert.equal(binRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  assert.equal(binRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(binRes.headers.get('referrer-policy'), 'no-referrer')
  assert.deepEqual(Array.from(new Uint8Array(await binRes.arrayBuffer())), [0x89, 0x50, 0x4e, 0x47])

  // Streaming ReadableStream download + non-inline SVG forces attachment disposition
  state.readFile!.name = 'vector.svg'
  state.readFile!.mediaType = 'image/svg+xml'
  state.downloadBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<svg/>'))
      controller.close()
    },
  })
  const svgRes = await getReq(FILE_ID)
  assert.equal(svgRes.status, 200)
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml')
  assert.match(svgRes.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(await svgRes.text(), '<svg/>')
  state.readFile!.name = 'diagram.png'
  state.readFile!.mediaType = 'image/png'
  state.downloadBody = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

  // Malformed stored mediaType sanitizes safely to application/octet-stream + attachment disposition
  state.readFile!.mediaType = 'text/html\r\nX-Injected: 1'
  const sanitizedRes = await getReq(FILE_ID)
  assert.equal(sanitizedRes.status, 200)
  assert.equal(sanitizedRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(sanitizedRes.headers.get('content-disposition') ?? '', /^attachment;/)
  state.readFile!.mediaType = 'image/png'

  // Safe presigned HTTPS redirect returns 307; loopback HTTP gated on !isProductionEnv(); unsafe URL falls back safely
  state.downloadUrl = 'https://r2.mikka.example/signed/diagram.png?sig=abc'
  const redir = await getReq(FILE_ID, '?download')
  assert.equal(redir.status, 307)
  assert.equal(redir.headers.get('location'), state.downloadUrl)
  assert.equal(redir.headers.get('referrer-policy'), 'no-referrer')
  assertStripeHeaders(redir)

  const prevNodeEnv = process.env.NODE_ENV
  try {
    state.downloadUrl = `http://${LOOPBACK_IPV4}:9000/bucket/diagram.png`
    process.env.NODE_ENV = 'development'
    const devLoopback = await getReq(FILE_ID, '?download')
    assert.equal(devLoopback.status, 307)
    assert.equal(devLoopback.headers.get('location'), state.downloadUrl)

    process.env.NODE_ENV = 'production'
    const prodLoopback = await getReq(FILE_ID, '?download-url')
    assert.equal(prodLoopback.status, 200)
    assert.deepEqual(await prodLoopback.json(), {
      downloadUrl: `https://mikka.test/api/chat/attachments/${FILE_ID}?download`,
    })
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }

  state.downloadUrl = 'javascript:alert(1)'
  const safeUrlJson = await getReq(FILE_ID, '?download-url')
  assert.equal(safeUrlJson.status, 200)
  assert.deepEqual(await safeUrlJson.json(), {
    downloadUrl: `https://mikka.test/api/chat/attachments/${FILE_ID}?download`,
  })
  state.downloadUrl = null

  // Info metadata endpoint + expired 410 handling
  const infoRes = await getReq(FILE_ID, '?info')
  assert.equal(infoRes.status, 200)
  assert.deepEqual(await infoRes.json(), {
    id: FILE_ID,
    name: 'diagram.png',
    mediaType: 'image/png',
    size: 4,
  })

  state.readFile!.inlineData = null
  state.readFile!.storageKey = null
  const expiredInfo = await getReq(FILE_ID, '?info')
  assert.equal(expiredInfo.status, 200)
  assert.equal((await expiredInfo.json()).expired, true)
  const expiredGet = await getReq(FILE_ID)
  assert.equal(expiredGet.status, 410)
  assert.equal((await expiredGet.json()).error, 'expired')
  state.readFile!.inlineData = Buffer.from([0x89, 0x50, 0x4e, 0x47])

  // Strict query validation rejects unknown/duplicate/invalid-value query params
  for (const badQuery of ['?evil=1', '?info&info', '?download=malicious']) {
    const bad = await getReq(FILE_ID, badQuery)
    assert.equal(bad.status, 400, `expected 400 for ${badQuery}`)
    assert.equal((await bad.json()).error.code, 'VALIDATION_ERROR')
  }

  // Invalid UUID and PAT workspace mismatch fail closed with 404 anti-enumeration
  assert.equal((await getReq('not-a-uuid')).status, 404)
  setUser(WS_B)
  const patGet = await getReq(FILE_ID)
  assert.equal(patGet.status, 404)
  assert.equal((await patGet.json()).error, 'notFound')
  setUser()

  // DELETE enforces genuine idempotent retry, strict empty query, PAT scoping, and origin checks
  const delOk = await delReq(FILE_ID, '', {
    [REQUEST_ID_HEADER]: 'req_del_1',
    [IDEMPOTENCY_KEY_HEADER]: 'idem-del-1',
  })
  assert.equal(delOk.status, 200)
  assertStripeHeaders(delOk, 'req_del_1')
  assert.equal(delOk.headers.get(IDEMPOTENCY_KEY_HEADER), 'idem-del-1')
  assert.deepEqual(await delOk.json(), { removed: true })

  const delRetry = await delReq(FILE_ID, '', {
    [REQUEST_ID_HEADER]: 'req_del_2',
    [IDEMPOTENCY_KEY_HEADER]: 'idem-del-1',
  })
  assert.equal(delRetry.status, 200)
  assertStripeHeaders(delRetry, 'req_del_2')
  assert.equal(delRetry.headers.get(IDEMPOTENCY_KEY_HEADER), 'idem-del-1')
  assert.deepEqual(await delRetry.json(), { removed: true })
  assert.equal(state.removeCalls.length, 2)

  const delQuery = await delReq(FILE_ID, '?force=1')
  assert.equal(delQuery.status, 400)
  assert.equal((await delQuery.json()).error.param, 'force')

  state.writeAllowed = false
  const delCross = await delReq(FILE_ID, '', { origin: 'https://evil.example' })
  assert.equal(delCross.status, 403)
  state.writeAllowed = true
})

// ---------------------------------------------------------------------------
// 6. POST /api/chat/dictation
// ---------------------------------------------------------------------------

test('chat/dictation enforces audio MIME allowlist, single-pass 10 MiB tooLarge contract, honest non-idempotency, PAT scoping, and safe upstream failure', async () => {
  const send = (
    body: BodyInit | null,
    contentType = 'audio/webm; codecs=opus',
    extraHeaders: Record<string, string> = {},
    query = '',
  ) =>
    dictationPOST(
      new Request(`https://mikka.test/api/chat/dictation${query}`, {
        method: 'POST',
        headers: { ...(contentType ? { 'content-type': contentType } : {}), ...extraHeaders },
        body,
      }),
    )

  // Valid audio/webm; codecs=opus binary stream preserves exact bytes; non-idempotent POST does NOT echo Idempotency-Key
  const audioBytes = new Uint8Array([1, 2, 3, 4, 5])
  const ok = await send(audioBytes, 'audio/webm; codecs=opus', {
    [REQUEST_ID_HEADER]: 'req_dict_1',
    [IDEMPOTENCY_KEY_HEADER]: 'idem-dict-1',
  })
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'req_dict_1')
  assert.equal(ok.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await ok.json(), { text: 'Ship the Stripe contract' })
  assert.equal(state.transcribeCalls.length, 1)
  assert.deepEqual(Array.from(state.transcribeCalls[0].bytes), [1, 2, 3, 4, 5])

  // Whisper-compatible audio MIME variants (audio/mpga, audio/x-mpeg, audio/x-flac) accepted
  for (const mime of ['audio/mpga', 'audio/x-mpeg', 'audio/x-flac']) {
    const res = await send(audioBytes, mime)
    assert.equal(res.status, 200, `expected 200 for ${mime}`)
  }

  // Cross-origin rejected fail-closed
  state.writeAllowed = false
  assert.equal((await send(audioBytes, 'audio/webm', { origin: 'https://evil.example' })).status, 403)
  state.writeAllowed = true

  // Null / empty body / malformed content-length rejected 400
  assert.equal((await send(null, 'audio/webm')).status, 400)
  assert.equal((await send(new Uint8Array([]), 'audio/webm')).status, 400)
  const badCl = await send(audioBytes, 'audio/webm', { 'content-length': 'abc' })
  assert.equal(badCl.status, 400)
  assert.equal((await badCl.json()).error.param, 'content-length')

  // Disallowed / spoofed audio MIME rejected 400 with MikkaErrorContract
  for (const badMime of ['text/plain', 'audio/svg+xml', 'audio/../../evil', '']) {
    const res = await send(audioBytes, badMime)
    assert.equal(res.status, 400, `expected 400 for content-type "${badMime}"`)
    const err = await res.json()
    assert.equal(isMikkaErrorContract(err.error), true)
    assert.equal(err.error.param, 'content-type')
  }

  // Unexpected query param rejected 400
  const badQuery = await send(audioBytes, 'audio/webm', {}, '?model=whisper')
  assert.equal(badQuery.status, 400)
  assert.equal((await badQuery.json()).error.param, 'model')

  // Fast-fail declared content-length > 10 MiB returns 413 preserving { error: 'tooLarge', errorContract } + nosniff
  const declaredTooLarge = await send(audioBytes, 'audio/webm', {
    'content-length': String(10 * 1024 * 1024 + 1),
    [REQUEST_ID_HEADER]: 'req_dict_cl_413',
  })
  assert.equal(declaredTooLarge.status, 413)
  assertStripeHeaders(declaredTooLarge, 'req_dict_cl_413')
  assert.equal(declaredTooLarge.headers.get('x-content-type-options'), 'nosniff')
  const declaredTooLargeBody = await declaredTooLarge.json()
  assert.equal(declaredTooLargeBody.error, 'tooLarge')
  assert.equal(isMikkaErrorContract(declaredTooLargeBody.errorContract), true)
  assert.equal(declaredTooLargeBody.errorContract.code, 'MESSAGE_TOO_LONG')

  // Streamed oversized audio (> 10 MiB without content-length) returns 413 { error: 'tooLarge' } + nosniff
  const streamedTooLarge = await send(new Uint8Array(10 * 1024 * 1024 + 1), 'audio/webm')
  assert.equal(streamedTooLarge.status, 413)
  assert.equal(streamedTooLarge.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await streamedTooLarge.json()).error, 'tooLarge')

  // Missing audio key preserves backward-compatible 409 { error: 'audioKeyRequired' }
  state.transcribeThrows = new ChatFileError('audioKeyRequired')
  const missingKey = await send(audioBytes, 'audio/webm')
  assert.equal(missingKey.status, 409)
  assertStripeHeaders(missingKey)
  assert.equal(missingKey.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await missingKey.json(), { error: 'audioKeyRequired' })

  // Unexpected upstream crash caught and returned as 503 UPSTREAM_UNAVAILABLE with zero secret leakage
  state.transcribeThrows = new Error('OpenAI sk-proj-secret-999 failed at /app/internal.ts')
  const upstreamCrash = await send(audioBytes, 'audio/webm')
  assert.equal(upstreamCrash.status, 503)
  const crashText = await upstreamCrash.text()
  assert.doesNotMatch(crashText, /sk-proj-secret-999|\/app\/internal/)
  const crashBody = JSON.parse(crashText)
  assert.equal(isMikkaErrorContract(crashBody.error), true)
  assert.equal(crashBody.error.code, 'UPSTREAM_UNAVAILABLE')
  state.transcribeThrows = null

  // Cross-workspace PAT fails closed with 404 + nosniff (both defineRoute onWorkspaceError and handleDictationPost)
  setUser(WS_B)
  const patHeaderBlocked = await send(audioBytes, 'audio/webm', { 'x-mikka-workspace-id': WS_A })
  assert.equal(patHeaderBlocked.status, 404)
  assert.equal(patHeaderBlocked.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await patHeaderBlocked.json()).error, 'notFound')

  const patBlocked = await send(audioBytes, 'audio/webm')
  assert.equal(patBlocked.status, 404)
  assert.equal(patBlocked.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await patBlocked.json()).error, 'notFound')
})

// ---------------------------------------------------------------------------
// 7. GET /api/agent/images
// ---------------------------------------------------------------------------

test('agent/images enforces auth, origin, strict query validation, Wikimedia response sanitization, and safe 502s', async () => {
  const send = (query = '?q=Golden%20Gate', headers: Record<string, string> = {}) =>
    agentImagesGET(new Request(`https://mikka.test/api/agent/images${query}`, { method: 'GET', headers }))

  // Cross-site blocked 403 before auth
  state.user = null
  const cross = await send('?q=Golden%20Gate', { 'sec-fetch-site': 'cross-site' })
  assert.equal(cross.status, 403)
  assertStripeHeaders(cross)

  // Anonymous blocked 401
  const unauth = await send('?q=Golden%20Gate')
  assert.equal(unauth.status, 401)
  assertStripeHeaders(unauth)
  setUser()

  // Strict query validation: missing q, duplicate q, extra query param, URL injection
  for (const [q, expectedParam] of [
    ['', 'q'],
    ['?q=one&q=two', 'q'],
    ['?q=Golden%20Gate&extra=1', 'extra'],
    ['?q=https://internal.local/secret', 'q'],
    ['?q=a', 'q'],
  ] as const) {
    const res = await send(q)
    assert.equal(res.status, 400, `expected 400 for ${q}`)
    const err = await res.json()
    assert.equal(isMikkaErrorContract(err.error), true)
    assert.equal(err.error.code, 'VALIDATION_ERROR')
    assert.equal(err.error.param, expectedParam)
  }
  assert.equal(state.imageCalls.length, 0)

  // Valid query returns sanitized Wikimedia result and Stripe headers
  const ok = await send('?q=%20Golden%20Gate%20', { [REQUEST_ID_HEADER]: 'req_img_1' })
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'req_img_1')
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await ok.json(), { image: VALID_IMAGE })
  assert.equal(state.imageCalls[0].query, 'Golden Gate')

  // Poisoned cached image URL (foreign host or explicit port) fails closed to { image: null }
  for (const badSrc of [
    'http://169.254.169.254/latest/meta-data',
    'https://upload.wikimedia.org:8443/wikipedia/commons/fixture.jpg',
  ]) {
    state.cachedImage = { ...VALID_IMAGE, src: badSrc }
    const poisoned = await send('?q=Golden%20Gate')
    assert.equal(poisoned.status, 200)
    assert.deepEqual(await poisoned.json(), { image: null })
  }

  // Upstream failure returns 502 UPSTREAM_UNAVAILABLE with zero upstream error leakage
  state.imageThrows = new Error('Wikimedia secret proxy http://10.0.0.1:8080 refused')
  const fail = await send('?q=Golden%20Gate', { [REQUEST_ID_HEADER]: 'req_img_502' })
  assert.equal(fail.status, 502)
  assertStripeHeaders(fail, 'req_img_502')
  const failText = await fail.text()
  assert.doesNotMatch(failText, /10\.0\.0\.1|Wikimedia secret/)
  const failBody = JSON.parse(failText)
  assert.equal(isMikkaErrorContract(failBody.error), true)
  assert.equal(failBody.error.code, 'UPSTREAM_UNAVAILABLE')
  assert.equal(failBody.error.requestId, 'req_img_502')
})
