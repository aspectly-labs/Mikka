import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { mock } from 'node:test'
import * as Y from 'yjs'
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import { issueDocuments, issues, issueVersions } from './db/schema'
import { serverIssueSchema } from './issue-editor-schema-snapshot'
import { readIssueMetadata, withIssueMetadata } from './issue-metadata'
import { addThread } from './rich-text/comments-model'
import { readDocumentThreads } from './task-activity-wake'
import '../scripts/server-test.mjs'

// A fake transaction that records every write exchangeDocument attempts; no database is opened.
const ISSUE = '6a1f6f4e-6d2c-4a3c-9a52-6a3f2f0d0c11'
const WORKSPACE = '6a1f6f4e-6d2c-4a3c-9a52-6a3f2f0d0c22'
const HISTORY = '6a1f6f4e-6d2c-4a3c-9a52-6a3f2f0d0c33'
const paragraph = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const state = { content: {} as unknown, stored: [] as { state: string }[], writes: [] as string[], revision: 4,
  historical: [] as { content: unknown }[], versions: [] as Record<string, unknown>[], failVersion: false, wakeWrites: 0 }
const rows = (table: unknown) => table === issues ? [{ id: ISSUE, userId: 'owner', workspaceId: WORKSPACE, scopeVersion: 1,
  content: state.content, scope: 'personal', linearSyncPolicy: 'disabled', linearSyncBlocked: true, revision: state.revision,
  title: 'Current title', status: 'todo', priority: 'normal' }] : table === issueDocuments ? state.stored : table === issueVersions ? state.historical : []
const tx = {
  select: () => ({ from: (table: unknown) => ({ where: () => ({ for: async () => rows(table), limit: async () => rows(table) }) }) }),
  insert: (table: unknown) => ({ values: (value: { state: string } & Record<string, unknown>) => {
    if (table === issueVersions) {
      if (state.failVersion) throw new Error('injected version write failure')
      state.versions.push(value)
      state.writes.push('issue_versions')
      return
    }
    return { onConflictDoUpdate: async () => { state.stored = [{ state: value.state }]; state.writes.push('issue_documents') } }
  } }),
  update: () => ({ set: (value: { content: unknown; revision?: number }) => ({ where: () => {
    state.content = value.content
    if (value.revision !== undefined) state.revision = value.revision
    state.writes.push('issues.content')
    const result = Promise.resolve(rows(issues))
    return Object.assign(result, { returning: () => result })
  } }) }),
}
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { db: { transaction: async (fn: (t: typeof tx) => unknown) => {
  const before = structuredClone(state)
  try { return await fn(tx) }
  catch (error) { Object.assign(state, before); throw error }
} }, pool: {} } })
mock.module(new URL('./workspace-db.ts', import.meta.url).href, { namedExports: { workspacePool: {} } })
mock.module(new URL('./live/panels.ts', import.meta.url).href, { namedExports: {
  documentLiveWorkspace: async (_database: unknown, _workspaceDatabase: unknown, id: string, viewerId: string) => { assert.equal(id, ISSUE); assert.equal(viewerId, 'owner'); return null },
  documentChanged: async (executor: unknown, id: string) => { assert.equal(executor, tx); assert.equal(id, ISSUE) },
} })
mock.module(new URL('./live/lists.ts', import.meta.url).href, { namedExports: {
  issueListChanged: async (executor: unknown, id: string) => { assert.equal(executor, tx); assert.equal(id, ISSUE) },
} })
const access = async () => ({ issue: { id: ISSUE, userId: 'owner', workspaceId: WORKSPACE, scopeVersion: 1 }, user: { id: 'owner', name: 'Owner', email: 'o@example.invalid' } })
mock.module(new URL('./issue-access.ts', import.meta.url).href, { namedExports: { requireIssueAccess: access, requireIssueAccessWithoutBody: access } })
mock.module(new URL('./issue-scope-authorization.ts', import.meta.url).href, { namedExports: {
  requireLockedIssueScope: (row: { workspaceId: string }, userId: string, version: number, workspaceId: string) => {
    assert.equal(row.workspaceId, WORKSPACE); assert.equal(userId, 'owner'); assert.equal(version, 1); assert.equal(workspaceId, WORKSPACE)
  },
  requireCurrentIssueWorkspace: async (reader: { id: string }, workspaceId: string) => { assert.equal(reader.id, 'owner'); assert.equal(workspaceId, WORKSPACE) },
  withIssueReadTransaction: async (work: (transaction: typeof tx) => Promise<unknown>) => work(tx),
  withIssueWorkspace: async (reader: { id: string }, workspaceId: string, access: { issueId: string; action: string }, work: () => Promise<unknown>) => {
    assert.equal(reader.id, 'owner'); assert.equal(workspaceId, WORKSPACE)
    assert.deepEqual(access, { issueId: ISSUE, action: 'canSteer' }); return work()
  },
} })
mock.module(new URL('./issue-numbering.ts', import.meta.url).href, { namedExports: { allocateIssueNumbers: async () => { throw new Error('not reached') } } })
mock.module(new URL('./task-workspace.ts', import.meta.url).href, { namedExports: { requireTaskWorkspace: async () => { throw new Error('not reached') } } })
mock.module(new URL('./task-resource-registration.ts', import.meta.url).href, { namedExports: { registerTaskResourceAccess: async () => { throw new Error('not reached') } } })
mock.module(new URL('./task-identifier-server.ts', import.meta.url).href, { namedExports: { issueView: (issue: unknown) => issue, syncWorkspaceTaskPrefix: () => { throw new Error('not reached') } } })
mock.module(new URL('./task-activity-wake-store.ts', import.meta.url).href, { namedExports: { recordTaskActivityWakes: async () => { state.wakeWrites++ } } })
const exchangeDocument: typeof import('../app/actions/collaboration').exchangeDocument = async input => (await import('../app/actions/collaboration')).exchangeDocument(input)

// What a client without the read-only guard sends: an empty document as the seed.
const emptySeed = () => { const doc = new Y.Doc(); doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]); try { return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64') } finally { doc.destroy() } }

test('invalid issues.content with no issue_documents row: a seed is refused and nothing is written', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const invalid = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mystery', text: 'original body' }] }] }
  state.content = invalid; state.stored = []; state.writes = []
  const before = JSON.stringify(invalid)
  await assert.rejects(exchangeDocument({ id: ISSUE, seed: emptySeed() }), /document content invalid/)
  assert.deepEqual(state.writes, [])
  assert.equal(JSON.stringify(state.content), before)
})

test('valid issues.content with no issue_documents row still seeds and persists', async () => {
  state.content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }] }; state.stored = []; state.writes = []; state.wakeWrites = 0
  await exchangeDocument({ id: ISSUE, seed: emptySeed() })
  assert.deepEqual(state.writes, ['issue_documents', 'issues.content'])
  assert.equal(state.wakeWrites, 1)
})

test('editing a description keeps legacy label snapshots out of the workspace registry', async () => {
  const labels = [{ name: 'Historical', color: 'violet' }]
  state.content = { ...paragraph('Original'), attrs: { mikka: { number: 1 }, orvilo: { labels } } }
  state.stored = []
  state.writes = []
  await exchangeDocument({ id: ISSUE, seed: emptySeed() })
  assert.deepEqual(state.writes, ['issue_documents', 'issues.content'])
  const { attrs } = state.content as { attrs: { mikka: object; orvilo: { labels: unknown } } }
  assert.deepEqual(attrs.orvilo.labels, labels)
  assert.equal(Object.hasOwn(attrs.mikka, 'labels'), false)
})

test('issue creation rejects content the editor schema cannot render', async () => {
  state.writes = []
  const { createIssueForUserInTransaction } = await import('./issue-create')
  const created = await createIssueForUserInTransaction(tx as never, 'owner', { title: 'T', content: { type: 'doc', content: [{ type: 'mystery' }] }, status: 'todo', priority: 'normal' }, { kind: 'user', id: 'owner' } as never, { workspaceId: WORKSPACE })
  assert.equal(created, null)
  assert.deepEqual(state.writes, [])
})

function restoreFixture() {
  const original = paragraph('Current body')
  const historical = paragraph('Historical body')
  const doc = prosemirrorJSONToYDoc(serverIssueSchema(), original, 'default')
  const at = '2026-12-04T00:00:00Z'
  addThread(doc, { id: 'thread', author: 'Owner', authorUserId: 'owner', createdAt: at, messages: [{ author: 'Owner', authorUserId: 'owner', body: 'Keep this comment', at }] }, 'test')
  const encoded = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  doc.destroy()
  Object.assign(state, { revision: 4, content: original, stored: [{ state: encoded }], historical: [{ content: historical }], writes: [], versions: [], failVersion: false, wakeWrites: 0 })
  const restore = { versionId: HISTORY, revision: 4, documentVersion: createHash('md5').update(encoded).digest('hex') }
  return { original, historical, encoded, restore }
}

test('description restore publishes the historical body and version together, preserving discussion and metadata', async () => {
  const { historical, original, restore } = restoreFixture()
  const expected = withIssueMetadata(historical, readIssueMetadata(original))
  const result = await exchangeDocument({ id: ISSUE, restore })
  assert.deepEqual(state.writes, ['issue_documents', 'issues.content', 'issue_versions'])
  assert.equal(state.revision, 5)
  assert.deepEqual(state.content, expected)
  assert.equal(result.restored?.versionId, HISTORY)
  assert.equal(result.restored?.issue.revision, 5)
  assert.equal(result.restored?.issue.title, 'Current title')
  assert.equal(state.wakeWrites, 0)
  assert.deepEqual(state.versions.map(({ revision, content, actorType, actorId }) => ({ revision, content, actorType, actorId })),
    [{ revision: 5, content: expected, actorType: 'user', actorId: 'owner' }])
  const reopened = new Y.Doc()
  try {
    Y.applyUpdate(reopened, Buffer.from(state.stored[0]!.state, 'base64'))
    assert.deepEqual(yXmlFragmentToProsemirrorJSON(reopened.getXmlFragment('default')), historical)
    assert.equal(readDocumentThreads(reopened)[0]?.messages[0]?.body, 'Keep this comment')
  } finally { reopened.destroy() }
  await assert.rejects(exchangeDocument({ id: ISSUE, restore }), /issueStale/)
  assert.equal(state.versions.length, 1)
})

test('description restore leaves the original body and history unchanged when its version insert fails', async () => {
  const { original, encoded, restore } = restoreFixture()
  state.failVersion = true
  await assert.rejects(exchangeDocument({ id: ISSUE, restore }), /injected version write failure/)
  assert.deepEqual(state.writes, [])
  assert.deepEqual(state.content, original)
  assert.equal(state.stored[0]?.state, encoded)
  assert.equal(state.revision, 4)
  assert.deepEqual(state.versions, [])
})
