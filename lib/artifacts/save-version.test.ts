import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { before, beforeEach, mock, test } from 'node:test'
import { ActionFailureError } from '@/lib/action-error'
import { ARTIFACT_MAX_BYTES } from '@/lib/artifacts/limits'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222'
const MARKDOWN_ID = '33333333-3333-4333-8333-333333333333'
const HTML_ID = '44444444-4444-4444-8444-444444444444'
const OPEN_ARTIFACT_ID = '55555555-5555-4555-8555-555555555555'
const ACCEPTANCE_ID = '66666666-6666-4666-8666-666666666666'
const OWNER_ID = 'user-owner'
const OTHER_USER_ID = 'user-other'

type StoredArtifact = {
  id: string
  userId: string
  workspaceId: string
  kind: 'markdown' | 'html'
  engine: 'native' | 'open_artifact'
  externalId: string | null
  artifactType: string | null
  title: string
  latestVersion: number
  runId: string | null
  issueId: string | null
  acceptanceTaskId: string | null
  updatedAt: Date
}

type StoredVersion = {
  id: string
  artifactId: string
  version: number
  storageKey: string
  inlineContent: string | null
  sha256: string
  size: number
  authorName: string
  executionIdentity: unknown
  createdAt: Date
}

const state = {
  artifacts: new Map<string, StoredArtifact>(),
  versions: new Map<string, StoredVersion[]>(),
  storageMode: 'inline' as 'inline' | 'r2',
  writable: true,
  activeArtifactId: MARKDOWN_ID,
  r2Writes: [] as Array<{ key: string; body: string; contentType: string; atOrder: number }>,
  dbInserts: [] as Array<{ version: number; atOrder: number }>,
  liveEvents: [] as Array<{ ownerId: string; artifactId: string }>,
  order: 0,
}

function seedFixtures() {
  state.artifacts.clear()
  state.versions.clear()
  state.storageMode = 'inline'
  state.writable = true
  state.activeArtifactId = MARKDOWN_ID
  state.r2Writes = []
  state.dbInserts = []
  state.liveEvents = []
  state.order = 0

  const created = new Date('2026-12-01T10:00:00Z')
  const rows: StoredArtifact[] = [
    {
      id: MARKDOWN_ID, userId: OWNER_ID, workspaceId: WORKSPACE_ID,
      kind: 'markdown', engine: 'native', externalId: null, artifactType: 'markdown',
      title: 'Architecture Notes', latestVersion: 1, runId: null, issueId: null, acceptanceTaskId: null, updatedAt: created,
    },
    {
      id: HTML_ID, userId: OWNER_ID, workspaceId: WORKSPACE_ID,
      kind: 'html', engine: 'native', externalId: null, artifactType: 'html',
      title: 'Interactive Demo', latestVersion: 1, runId: null, issueId: null, acceptanceTaskId: null, updatedAt: created,
    },
    {
      id: OPEN_ARTIFACT_ID, userId: OWNER_ID, workspaceId: WORKSPACE_ID,
      kind: 'markdown', engine: 'open_artifact', externalId: 'oa_123', artifactType: 'docs',
      title: 'Rich Cloud Doc', latestVersion: 1, runId: null, issueId: null, acceptanceTaskId: null, updatedAt: created,
    },
    {
      id: ACCEPTANCE_ID, userId: OWNER_ID, workspaceId: WORKSPACE_ID,
      kind: 'markdown', engine: 'native', externalId: null, artifactType: 'markdown',
      title: 'Acceptance Report', latestVersion: 1, runId: null, issueId: null,
      acceptanceTaskId: '77777777-7777-4777-8777-777777777777', updatedAt: created,
    },
  ]
  for (const row of rows) {
    state.artifacts.set(row.id, row)
    const content = row.kind === 'html' ? '<h1>Demo</h1>' : '# Initial Agent Draft\n\nFirst paragraph.\n'
    state.versions.set(row.id, [{
      id: `v1-${row.id}`,
      artifactId: row.id,
      version: 1,
      storageKey: `${row.userId}/${row.id}/v1-initial.${row.kind === 'html' ? 'html' : 'md'}`,
      inlineContent: content,
      sha256: createHash('sha256').update(content).digest('hex'),
      size: Buffer.byteLength(content),
      authorName: 'Codex',
      executionIdentity: { outputOwner: row.userId },
      createdAt: created,
    }])
  }
}

function makeFakeDb() {
  const tx = {
    execute: async () => {
      if (!state.writable) throw new Error('account deletion pending')
      return { rows: [] }
    },
    select: () => ({
      from: () => ({
        where: () => ({ for: async () => [state.artifacts.get(state.activeArtifactId)] }),
      }),
    }),
    update: () => ({
      set: (values: { title?: string; latestVersion?: number; updatedAt?: Date }) => ({
        where: async () => {
          const row = state.artifacts.get(state.activeArtifactId)
          if (row) {
            if (values.title !== undefined) row.title = values.title
            if (values.latestVersion !== undefined) row.latestVersion = values.latestVersion
            if (values.updatedAt !== undefined) row.updatedAt = values.updatedAt
          }
          return []
        },
      }),
    }),
    insert: () => ({
      values: async (values: StoredVersion) => {
        state.dbInserts.push({ version: values.version, atOrder: ++state.order })
        const list = state.versions.get(values.artifactId) ?? []
        list.push(values)
        state.versions.set(values.artifactId, list)
        return []
      },
    }),
  }

  return {
    transaction: async <T>(fn: (executor: typeof tx) => Promise<T>) => fn(tx),
  }
}

mock.module('@/lib/db', {
  namedExports: {
    db: makeFakeDb(),
    pool: { query: async () => ({ rows: [] }) },
    withDatabaseTransaction: async <T>(_tx: unknown, fn: () => Promise<T>) => fn(),
  },
})

mock.module('@/lib/artifacts/storage', {
  namedExports: {
    artifactStorage: () => state.storageMode,
    getArtifactObject: async (key: string) => state.r2Writes.find(item => item.key === key)?.body ?? '',
    putArtifactObject: async (key: string, body: string, contentType: string) => {
      state.r2Writes.push({ key, body, contentType, atOrder: ++state.order })
    },
  },
})

mock.module('@/lib/live/artifacts', {
  namedExports: {
    artifactChanged: async (_executor: unknown, ownerId: string, artifactId: string) => {
      state.liveEvents.push({ ownerId, artifactId })
    },
  },
})

mock.module(new URL('./access.ts', import.meta.url).href, {
  namedExports: {
    artifactAccess: async () => undefined,
    artifactReadAccess: async () => ({ artifactPredicate: undefined, taskPredicate: undefined }),
    artifactWorkspace: async (
      reader: string | { id: string; [tokenWorkspace]?: string },
      artifactId: string,
    ) => {
      const userId = typeof reader === 'string' ? reader : reader.id
      const pinnedWorkspace = typeof reader === 'string' ? undefined : reader[tokenWorkspace]
      const row = state.artifacts.get(artifactId)
      if (!row || row.userId !== userId) return null
      if (pinnedWorkspace && row.workspaceId !== pinnedWorkspace) return null
      state.activeArtifactId = artifactId
      return row.workspaceId
    },
    submissionWorkspace: async () => WORKSPACE_ID,
  },
})

mock.module('@/lib/task-workspace', {
  namedExports: {
    activeTaskWorkspaces: async () => [{ id: WORKSPACE_ID, kind: 'personal' as const }],
    activeWorkspaceShareIssuer: async () => true,
    taskReaderScope: (reader: string | { id: string; [tokenWorkspace]?: string }) => ({
      userId: typeof reader === 'string' ? reader : reader.id,
      workspaceId: typeof reader === 'string' ? undefined : reader[tokenWorkspace],
    }),
    withTaskWorkspace: async <T>(
      reader: string | { id: string; [tokenWorkspace]?: string },
      workspaceId: string,
      work: () => Promise<T>,
    ) => {
      const pinned = typeof reader === 'string' ? undefined : reader[tokenWorkspace]
      if (pinned && pinned !== workspaceId) throw new ActionFailureError('workspaceAccessDenied')
      return work()
    },
  },
})

let store: typeof import('./store')

before(async () => {
  store = await import('./store')
})

beforeEach(() => {
  seedFixtures()
})

const ownerEditor = {
  id: OWNER_ID,
  authorName: 'Alex Editor',
  [tokenWorkspace]: WORKSPACE_ID,
  [enterprisePrincipal]: { kind: 'session' as const, sessionId: 'sess-1' },
}

test('saveArtifactVersion increments immutable version, preserves history, strips diff markers, and emits live invalidation', async () => {
  const edited = '# Initial Agent Draft\n\nFirst paragraph updated by human\uE000\uE001.\n\nAdded section.\n'
  const result = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, {
    title: '  Architecture   Notes v2  ',
    content: edited,
    expectedVersion: 1,
  })
  assert.ok(!('error' in result), JSON.stringify(result))
  assert.equal(result.artifactId, MARKDOWN_ID)
  assert.equal(result.version, 2)
  assert.equal(result.title, 'Architecture Notes v2')
  assert.equal(result.kind, 'markdown')
  assert.equal(result.authorName, 'Alex Editor')
  assert.equal(result.authorHarness, null)

  const versions = state.versions.get(MARKDOWN_ID)!
  assert.equal(versions.length, 2, 'v1 stays intact alongside new immutable v2')
  assert.equal(versions[0].version, 1)
  assert.equal(versions[0].authorName, 'Codex')
  assert.equal(versions[0].inlineContent, '# Initial Agent Draft\n\nFirst paragraph.\n')
  assert.equal(versions[1].version, 2)
  assert.equal(versions[1].authorName, 'Alex Editor')
  assert.equal(versions[1].executionIdentity, null)
  assert.equal(versions[1].inlineContent, '# Initial Agent Draft\n\nFirst paragraph updated by human.\n\nAdded section.\n')
  assert.doesNotMatch(versions[1].inlineContent!, /[\uE000-\uE003]/)
  assert.deepEqual(state.liveEvents, [{ ownerId: OWNER_ID, artifactId: MARKDOWN_ID }])
})

test('saveArtifactVersion uploads bytes to R2 before DB insert when storage mode is r2', async () => {
  state.storageMode = 'r2'
  const result = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, {
    content: '# Stored in R2\n\nBody text.',
  })
  assert.ok(!('error' in result), JSON.stringify(result))
  assert.equal(result.version, 2)
  assert.equal(result.title, 'Architecture Notes', 'omitted title preserves existing title')
  assert.equal(state.r2Writes.length, 1)
  assert.equal(state.r2Writes[0].contentType, 'text/markdown; charset=utf-8')
  assert.match(state.r2Writes[0].key, new RegExp(`^${OWNER_ID}/${MARKDOWN_ID}/v2-[a-f0-9]{12}\\.md$`))
  assert.equal(state.dbInserts.length, 1)
  assert.ok(state.r2Writes[0].atOrder < state.dbInserts[0].atOrder, 'object upload must precede DB insert')
  assert.equal(state.versions.get(MARKDOWN_ID)![1].inlineContent, null)
})

test('saveArtifactVersion enforces strict owner and workspace authorization (fail closed)', async () => {
  const wrongOwner = await store.saveArtifactVersion(
    { id: OTHER_USER_ID, authorName: 'Intruder', [tokenWorkspace]: WORKSPACE_ID },
    MARKDOWN_ID,
    { content: '# Stolen edit' },
  )
  assert.deepEqual(wrongOwner, { error: 'not_found', message: 'No artifact with that id for this person.' })

  const wrongWorkspace = await store.saveArtifactVersion(
    { id: OWNER_ID, authorName: 'Alex', [tokenWorkspace]: OTHER_WORKSPACE_ID },
    MARKDOWN_ID,
    { content: '# Cross-tenant edit' },
  )
  assert.deepEqual(wrongWorkspace, { error: 'not_found', message: 'No artifact with that id for this person.' })

  const malformedId = await store.saveArtifactVersion(ownerEditor, 'not-a-uuid', { content: '# Bad id' })
  assert.equal('error' in malformedId && malformedId.error, 'not_found')

  assert.equal(state.versions.get(MARKDOWN_ID)!.length, 1)
  assert.deepEqual(state.r2Writes, [])
  assert.deepEqual(state.liveEvents, [])
})

test('saveArtifactVersion rejects open_artifact, HTML, and Factory acceptance artifacts fail-closed', async () => {
  for (const id of [OPEN_ARTIFACT_ID, HTML_ID, ACCEPTANCE_ID]) {
    const result = await store.saveArtifactVersion(ownerEditor, id, { content: '# Attempted edit' })
    assert.equal('error' in result && result.error, 'not_editable', `expected not_editable for ${id}`)
    assert.equal(state.versions.get(id)!.length, 1)
  }
  assert.deepEqual(state.r2Writes, [])
  assert.deepEqual(state.liveEvents, [])
})

test('saveArtifactVersion enforces optimistic concurrency and reports currentVersion on conflict', async () => {
  const first = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '# v2 edit', expectedVersion: 1 })
  assert.ok(!('error' in first) && first.version === 2)
  state.liveEvents.length = 0

  const stale = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '# stale overwrite', expectedVersion: 1 })
  assert.ok('error' in stale)
  assert.equal(stale.error, 'version_conflict')
  assert.equal(stale.currentVersion, 2)
  assert.equal(state.versions.get(MARKDOWN_ID)!.length, 2, 'stale edit must not create v3')
  assert.deepEqual(state.liveEvents, [], 'conflict emits no live invalidation')

  const invalidExpected = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '# bad version', expectedVersion: 0 })
  assert.ok('error' in invalidExpected && invalidExpected.error === 'version_conflict')
})

test('saveArtifactVersion validates empty content/title and UTF-8 byte limits', async () => {
  const blank = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '   \n\t ' })
  assert.ok('error' in blank && blank.error === 'empty')

  const markersOnly = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '\uE000\uE001' })
  assert.ok('error' in markersOnly && markersOnly.error === 'empty')

  const blankTitle = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { title: '   ', content: '# Valid' })
  assert.ok('error' in blankTitle && blankTitle.error === 'empty')

  // Multi-byte CJK: 333,334 chars = 1,000,002 UTF-8 bytes > ARTIFACT_MAX_BYTES.markdown (1,000,000)
  const oversizedUtf8 = '字'.repeat(Math.floor(ARTIFACT_MAX_BYTES.markdown / 3) + 1)
  assert.ok(oversizedUtf8.length < ARTIFACT_MAX_BYTES.markdown)
  const tooLarge = await store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: oversizedUtf8 })
  assert.ok('error' in tooLarge && tooLarge.error === 'too_large')
  assert.equal(state.versions.get(MARKDOWN_ID)!.length, 1)
  assert.deepEqual(state.liveEvents, [])
})

test('saveArtifactVersion aborts before storage or DB mutation when account is not writable', async () => {
  state.storageMode = 'r2'
  state.writable = false
  await assert.rejects(() => store.saveArtifactVersion(ownerEditor, MARKDOWN_ID, { content: '# Blocked' }), /account deletion pending/)
  assert.deepEqual(state.r2Writes, [])
  assert.equal(state.versions.get(MARKDOWN_ID)!.length, 1)
  assert.deepEqual(state.liveEvents, [])
})
