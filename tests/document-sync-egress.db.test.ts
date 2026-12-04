import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Socket } from 'node:net'
import test from 'node:test'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// Only a disposable loopback *_e2e database is admissible; required in CI.
const required = process.env.REQUIRE_DB === '1'
const enabled = disposableDatabase()
if (required && !enabled) throw new Error('Document sync DB test requires a loopback *_e2e database')

// Every byte the database sends to this process, over every pool's sockets.
const sockets = new Set<Socket>()
const connect = Socket.prototype.connect
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  sockets.add(this)
  return Reflect.apply(connect, this, args)
} as typeof Socket.prototype.connect
const received = () => [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0)
async function measured<T>(work: () => Promise<T>) {
  const before = received()
  const value = await work()
  return { value, bytes: received() - before }
}

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

test('a document poll with no edits on either side reads a version, not the body or state', { skip: !enabled }, async t => {
  const { pool } = await import('../lib/db')
  const { actAs } = await import('../lib/acting-user')
  const { saveIssue } = await import('../app/actions/issues')
  const { exchangeDocument } = await import('../app/actions/collaboration')
  const { issueDocumentSeed } = await import('../lib/issue-document-seed')
  const { serverIssueSchema } = await import('../lib/issue-editor-schema-snapshot')
  const owner = `doc-sync-${randomUUID()}`
  const stranger = `doc-sync-stranger-${randomUUID()}`
  // About 20 KB of body: an ordinary long task description.
  const content = { type: 'doc', content: Array.from({ length: 80 }, (_, index) => ({ type: 'paragraph', content: [{ type: 'text', text: `Paragraph ${index}: ${'body text '.repeat(24)}` }] })) }
  try {
    for (const id of [owner, stranger]) await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [id, `${id}@example.invalid`])
    const saved = await actAs(owner, () => saveIssue({ title: 'Document sync egress', content, status: 'todo', priority: 'normal' }))
    assert.ok('issue' in saved && saved.issue, JSON.stringify(saved))
    const id = saved.issue.id
    const seed = issueDocumentSeed(serverIssueSchema(), content, id)
    assert.ok(seed)
    const client = new Y.Doc()

    // First exchange: seeds the stored document and returns its version.
    const first = await actAs(owner, () => exchangeDocument({ id, seed: encode(seed), vector: encode(Y.encodeStateVector(client)) }))
    assert.ok(first.update)
    assert.match(first.version, /^[0-9a-f]{32}$/)
    Y.applyUpdate(client, Buffer.from(first.update, 'base64'))
    const state = encode(Y.encodeStateAsUpdate(client))
    const vector = encode(Y.encodeStateVector(client))
    assert.equal((await pool.query('select md5(state) v from issue_documents where "issueId"=$1', [id])).rows[0].v, first.version)

    // Before: every 1.5 s poll uploaded the whole state with no version, so the server read body and state.
    const legacy = await measured(() => actAs(owner, () => exchangeDocument({ id, seed: encode(seed), vector, update: state })))
    assert.equal(legacy.value.version, first.version)
    // After: a quiet poll sends the version it holds.
    const quiet = await measured(() => actAs(owner, () => exchangeDocument({ id, seed: encode(seed), vector, known: first.version })))
    assert.deepEqual(quiet.value, { version: first.version, workspaceId: first.workspaceId })
    t.diagnostic(JSON.stringify({ bodyBytes: JSON.stringify(content).length, stateBytes: state.length, legacyPollDbBytes: legacy.bytes, quietPollDbBytes: quiet.bytes }))
    assert.ok(quiet.bytes * 5 < legacy.bytes, `quiet poll read ${quiet.bytes} B, legacy ${legacy.bytes} B`)

    // Another writer (Linear, an agent) changes the stored document: the next quiet poll gets the change.
    const other = new Y.Doc()
    Y.applyUpdate(other, Buffer.from(state, 'base64'))
    other.getXmlFragment('default').insert(0, [new Y.XmlText('From elsewhere')])
    await pool.query('update issue_documents set state=$2 where "issueId"=$1', [id, encode(Y.encodeStateAsUpdate(other))])
    const changed = await actAs(owner, () => exchangeDocument({ id, seed: encode(seed), vector, known: first.version }))
    assert.ok(changed.update)
    assert.notEqual(changed.version, first.version)
    Y.applyUpdate(client, Buffer.from(changed.update, 'base64'))
    assert.match(client.getXmlFragment('default').toString(), /From elsewhere/)

    // A known version never bypasses access: a stranger is refused before any document read.
    await assert.rejects(actAs(stranger, () => exchangeDocument({ id, vector, known: changed.version })), { code: 'issueNotFound' })
  } finally {
    await pool.query('delete from issue_documents where "userId"=$1', [owner])
    await pool.query('delete from issue_versions where "userId"=$1', [owner])
    await pool.query('delete from issues where "userId"=$1', [owner])
    await pool.query('delete from "user" where id = any($1)', [[owner, stranger]])
  }
})

test('description restore commits the document and history together, and ordinary edits continue after reopening', { skip: !enabled }, async () => {
  const { pool } = await import('../lib/db')
  const { actAs } = await import('../lib/acting-user')
  const { listIssueVersions, saveIssue } = await import('../app/actions/issues')
  const { exchangeDocument } = await import('../app/actions/collaboration')
  const { issueDocumentSeed } = await import('../lib/issue-document-seed')
  const { serverIssueSchema } = await import('../lib/issue-editor-schema-snapshot')
  const owner = `description-restore-${randomUUID()}`
  const client = new Y.Doc()
  const reopened = new Y.Doc()
  const textDoc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  const historical = textDoc('Historical task description')
  const current = textDoc('Current task description')
  const edited = textDoc('Ordinary editing after restore')
  function edit(doc: Y.Doc, body: ReturnType<typeof textDoc>) {
    const fragment = doc.getXmlFragment('default')
    doc.transact(() => {
      fragment.delete(0, fragment.length)
      prosemirrorJSONToYXmlFragment(serverIssueSchema(), body, fragment)
    })
    return encode(Y.encodeStateAsUpdate(doc))
  }
  try {
    await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [owner, `${owner}@example.invalid`])
    const fields = { title: 'Restore description fixture', status: 'todo', priority: 'normal' }
    const created = await actAs(owner, () => saveIssue({ ...fields, content: historical }))
    assert.ok('issue' in created && created.issue)
    const { id, revision } = created.issue
    const [source] = await actAs(owner, () => listIssueVersions(id))
    assert.ok(source)
    const seed = issueDocumentSeed(serverIssueSchema(), historical, id)
    assert.ok(seed)
    const first = await actAs(owner, () => exchangeDocument({ id, seed: encode(seed) }))
    assert.ok(first.update)
    Y.applyUpdate(client, Buffer.from(first.update, 'base64'))

    const currentState = await actAs(owner, () => exchangeDocument({ id, update: edit(client, current) }))
    const saved = await actAs(owner, () => saveIssue({ ...fields, id, revision, content: current }))
    assert.ok('issue' in saved && saved.issue)
    const expected = { versionId: source.id, revision: saved.issue.revision, documentVersion: currentState.version }
    const snapshot = async () => (await pool.query('select i.content,i.revision,d.state from issues i join issue_documents d on d."issueId"=i.id where i.id=$1', [id])).rows[0]
    const before = await snapshot()
    const versionsBefore = await actAs(owner, () => listIssueVersions(id))
    await assert.rejects(actAs(owner, () => exchangeDocument({ id, restore: { ...expected, documentVersion: '0'.repeat(32) } })), { code: 'issueStale' })
    assert.deepEqual(await snapshot(), before)
    assert.deepEqual(await actAs(owner, () => listIssueVersions(id)), versionsBefore)

    // Reject the history insert after both document rows have already been written.
    await pool.query(`create function reject_restore_history_fixture() returns trigger language plpgsql as $$
      begin raise exception 'injected restore history failure'; end;
    $$`)
    try {
      await pool.query(`create trigger reject_restore_history_fixture before insert on issue_versions for each row
        when (new.title = 'Restore description fixture') execute function reject_restore_history_fixture()`)
      await assert.rejects(actAs(owner, () => exchangeDocument({ id, restore: expected })),
        (error: unknown) => error instanceof Error && error.cause instanceof Error && error.cause.message === 'injected restore history failure')
      assert.deepEqual(await snapshot(), before)
      assert.deepEqual(await actAs(owner, () => listIssueVersions(id)), versionsBefore)
    } finally {
      await pool.query('drop trigger if exists reject_restore_history_fixture on issue_versions')
      await pool.query('drop function reject_restore_history_fixture()')
    }

    const restored = await actAs(owner, () => exchangeDocument({ id, vector: encode(Y.encodeStateVector(client)), restore: expected }))
    assert.ok(restored.restored?.issue)
    const committed = restored.restored.issue
    assert.equal(restored.restored.versionId, source.id)
    assert.equal(committed.title, fields.title)
    assert.equal(committed.revision, expected.revision + 1)
    assert.deepEqual(committed.content.content, historical.content)
    assert.ok(restored.update)
    Y.applyUpdate(client, Buffer.from(restored.update, 'base64'))
    assert.deepEqual(yXmlFragmentToProsemirrorJSON(client.getXmlFragment('default')), historical)
    const versions = await actAs(owner, () => listIssueVersions(id))
    assert.equal(versions.length, versionsBefore.length + 1)
    assert.equal(versions[0]?.revision, committed.revision)
    assert.deepEqual(versions[0]?.content, committed.content)

    const openedAgain = await actAs(owner, () => exchangeDocument({ id, vector: encode(Y.encodeStateVector(reopened)) }))
    assert.ok(openedAgain.update)
    Y.applyUpdate(reopened, Buffer.from(openedAgain.update, 'base64'))
    assert.deepEqual(yXmlFragmentToProsemirrorJSON(reopened.getXmlFragment('default')), historical)
    await actAs(owner, () => exchangeDocument({ id, update: edit(reopened, edited) }))
    const ordinary = await actAs(owner, () => saveIssue({ ...fields, id, revision: committed.revision, content: edited }))
    assert.ok('issue' in ordinary && ordinary.issue)
    assert.deepEqual(ordinary.issue.content.content, edited.content)
    assert.equal(ordinary.issue.revision, expected.revision + 2)
  } finally {
    reopened.destroy()
    client.destroy()
    await pool.query('delete from issue_documents where "userId"=$1', [owner])
    await pool.query('delete from issue_versions where "userId"=$1', [owner])
    await pool.query('delete from issues where "userId"=$1', [owner])
    await pool.query('delete from "user" where id=$1', [owner])
  }
})
