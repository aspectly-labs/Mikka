import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import * as Y from 'yjs'

type Call = { seed?: string; update?: string; known?: string; restore?: { versionId: string; revision: number; documentVersion: string } }
const calls: Call[] = []
let answer: (call: Call) => { update?: string; version: string; restored?: { versionId: string; issue: { id: string; revision: number } } }
mock.module('@/app/actions/collaboration', { namedExports: { exchangeDocument: async (input: Call) => { calls.push(input); return answer(input) } } })
const load = () => import('./document-sync')

const seed = (() => {
  const doc = new Y.Doc()
  doc.getXmlFragment('default').insert(0, [new Y.XmlText('Seed')])
  return Y.encodeStateAsUpdate(doc)
})()

test('a poll with no local edits sends the version it holds, not the document', async () => {
  const { DocumentSync } = await load()
  const sync = new DocumentSync('issue-1', seed)
  answer = () => ({ update: Buffer.from(seed).toString('base64'), version: 'a'.repeat(32) })
  await sync.exchange()
  assert.equal(calls.at(-1)?.update, undefined, 'the first exchange seeds; it has nothing to upload')

  answer = () => ({ version: 'a'.repeat(32) })
  await sync.exchange()
  assert.equal(calls.at(-1)?.update, undefined)
  assert.equal(calls.at(-1)?.known, 'a'.repeat(32))
  assert.deepEqual(sync.getSnapshot(), { ready: true, pending: false, error: false, syncing: false })

  // A local edit uploads the whole state and drops the version until the server answers.
  sync.doc.getXmlFragment('default').insert(0, [new Y.XmlText('Edit')])
  answer = () => ({ update: '', version: 'b'.repeat(32) })
  await sync.exchange()
  assert.ok(calls.at(-1)?.update)
  assert.equal(calls.at(-1)?.known, undefined)
  assert.equal(sync.getSnapshot().pending, false)

  answer = () => ({ version: 'b'.repeat(32) })
  await sync.exchange()
  assert.equal(calls.at(-1)?.update, undefined)
  assert.equal(calls.at(-1)?.known, 'b'.repeat(32))
  sync.doc.getMap('threads').set('local', 'draft')
  await sync.refresh()
  const checked = calls.at(-1)
  assert.equal(checked?.known, 'b'.repeat(32))
  assert.equal(checked?.seed, undefined)
  assert.equal(checked?.update, undefined)
  assert.equal(checked?.restore, undefined)
  assert.equal(sync.doc.getMap('threads').get('local'), 'draft')
  assert.equal(sync.getSnapshot().pending, true)
  sync.destroy()
})

test('discussion acknowledgement follows the original Yjs write through a failed save and retry', async () => {
  const { DocumentSync } = await load()
  const sync = new DocumentSync('issue-1', seed)
  answer = () => ({ update: Buffer.from(seed).toString('base64'), version: 'a'.repeat(32) })
  await sync.exchange()
  const observed: string[] = []
  sync.doc.getMap('threads').set('discussion-1', 'reply')
  sync.afterAcknowledged(() => observed.push('first reply'))
  answer = () => { throw new Error('temporary failure') }
  await assert.rejects(sync.flush(), /temporary failure/)
  assert.equal(observed.length, 0)
  sync.doc.getMap('threads').set('discussion-2', 'another reply')
  sync.afterAcknowledged(() => observed.push('second reply'))
  answer = () => ({ version: 'b'.repeat(32) })
  await sync.flush()
  await sync.exchange()
  assert.deepEqual(observed, ['first reply', 'second reply'])
  sync.destroy()
})

test('restore applies a document only after the server confirms the requested version and new revision', async () => {
  const { DocumentSync } = await load()
  const sync = new DocumentSync('issue-1', seed)
  const authoritative = new Y.Doc()
  try {
    const firstVersion = 'a'.repeat(32)
    answer = () => ({ update: Buffer.from(seed).toString('base64'), version: firstVersion })
    await sync.exchange()
    Y.applyUpdate(authoritative, seed)
    const body = authoritative.getXmlFragment('default')
    authoritative.transact(() => {
      body.delete(0, body.length)
      body.insert(0, [new Y.XmlText('Historical')])
    })
    const update = Buffer.from(Y.encodeStateAsUpdate(authoritative)).toString('base64')
    const nextVersion = 'b'.repeat(32)
    const receipt = { versionId: 'version-3', issue: { id: 'issue-1', revision: 5 } }

    // An older server may ignore the added restore field and answer as a normal exchange.
    answer = () => ({ update, version: nextVersion })
    await assert.rejects(sync.restoreVersion('version-3', 4), /documentRestoreUnconfirmed/)
    assert.equal(sync.doc.getXmlFragment('default').toString(), 'Seed')
    assert.equal(sync.getSnapshot().error, false)
    assert.equal(calls.at(-1)?.update, undefined)
    assert.deepEqual(calls.at(-1)?.restore, { versionId: 'version-3', revision: 4, documentVersion: firstVersion })

    answer = () => ({ update, version: nextVersion, restored: receipt })
    assert.deepEqual(await sync.restoreVersion('version-3', 4), receipt.issue)
    assert.equal(sync.doc.getXmlFragment('default').toString(), 'Historical')
  } finally {
    authoritative.destroy()
    sync.destroy()
  }
})
