import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, test, type TestContext } from 'node:test'
import { taskReviewSubmission, type ReviewBatchReceipt } from '@mikka/protocol/coding-workspace-review'
import { REVIEW_ENDPOINTS, ReviewRequestError, sendToAgent } from './client'
import type { NativeReviewSendReceipt, NativeReviewSubmission, ReviewSendReceipt, ReviewSubmission } from './contract'

const taskId = '6f1c8a52-1b0e-4c3a-9d2f-0a1b2c3d4e5f'
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const submission = (): ReviewSubmission => ({ reviewRef: { snapshotId: randomUUID(), sourceVersion: 'a'.repeat(64) },
  comments: [{ id: 'local-only', path: 'alpha.ts', line: 22, side: 'new', body: '保留这个边界。' }],
  note: '  Preserve the original feedback.  ', attachedChecks: ['check-unit'], idempotencyKey: randomUUID() })
function batch(input: ReviewSubmission | NativeReviewSubmission, destination: ReviewBatchReceipt['destination'], state: ReviewBatchReceipt['state']): ReviewBatchReceipt {
  const messageId = randomUUID()
  const headSha = 'nativeRef' in input ? input.nativeRef.headSha : 'b'.repeat(40)
  return { batchId: randomUUID(), destination, state, sourceVersion: 'nativeRef' in input ? input.sourceVersion : input.reviewRef.sourceVersion, revision: 7,
    delivery: state !== 'accepted' ? null : destination === 'agent'
      ? { kind: 'run_message', id: messageId, messageId, runId: randomUUID(), ...('nativeRef' in input ? { headSha } : {}) }
      : { kind: 'github_review', id: '9007199254741001', url: 'https://github.com/fixture/review/pull/7#pullrequestreview-9007199254741001',
        headSha, commitSha: headSha } }
}

const nativeSubmission = (): NativeReviewSubmission => {
  const { reviewRef: _legacy, ...fields } = submission()
  return { ...fields, nativeRef: { runId: randomUUID(), repoId: randomUUID(), repositoryId: '9007199254741001',
    number: 7, baseSha: 'c'.repeat(40), headSha: 'b'.repeat(40) }, sourceVersion: 'a'.repeat(64), attachedChecks: [] }
}
function nativeSent(input: NativeReviewSubmission): NativeReviewSendReceipt & { state: 'sent' } {
  const agent = batch(input, 'agent', 'accepted')
  return { submissionId: randomUUID(), nativeRef: input.nativeRef, sourceVersion: input.sourceVersion,
    state: 'sent', agent, github: batch(input, 'github', 'accepted'), messageId: agent.delivery!.messageId!, attempt: 1 }
}
function sent(input: ReviewSubmission): ReviewSendReceipt & { state: 'sent' } {
  const agent = batch(input, 'agent', 'accepted')
  return { submissionId: randomUUID(), reviewRef: input.reviewRef, state: 'sent', agent, github: null,
    messageId: agent.delivery!.messageId!, attempt: 2 }
}

/** This checks the adapter over a real TCP socket. The peer is a controlled
 * response fixture; send.db.test.ts covers the actual HTTP/auth/PG owner. */
async function http(t: TestContext, status: number, body: unknown) {
  let reply = { status, body }
  const calls: { url: string; method: string; body: unknown }[] = [], errors: unknown[] = []
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
      calls.push({ url: incoming.url!, method: incoming.method!, body: JSON.parse(Buffer.concat(chunks).toString()) })
      outgoing.writeHead(reply.status, { 'content-type': 'application/json' })
      outgoing.end(JSON.stringify(reply.body))
    } catch (error) { errors.push(error); outgoing.writeHead(500); outgoing.end() }
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    assert.deepEqual(errors, [])
  })
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  globalThis.fetch = (input, init) => realFetch(new URL(String(input), 'http://127.0.0.1:' + address.port), init)
  return { calls, answer: (status: number, body: unknown) => { reply = { status, body } } }
}

test('feedback transmits the frozen reference and key, removes only local IDs and preserves canonical receipts on explicit replay', async t => {
  const input = submission(), original = structuredClone(input), receipt = sent(input), peer = await http(t, 200, receipt)
  const expected = { kind: 'sent', messageId: receipt.messageId, attempt: receipt.attempt, receipt }
  assert.deepEqual(await sendToAgent(taskId, input), expected)
  assert.deepEqual(await sendToAgent(taskId, input, receipt), expected)
  const { comments: _comments, ...fields } = input
  const payload = { ...fields, comments: input.comments.map(({ id: _id, ...comment }) => comment) }
  assert.deepEqual(peer.calls, [0, 1].map(() => ({ url: REVIEW_ENDPOINTS.send(taskId), method: 'POST', body: payload })))
  assert.deepEqual(taskReviewSubmission.parse(peer.calls[0]!.body), payload)
  assert.deepEqual(input, original)
})

test('native feedback transmits its frozen PR and manifest without a snapshot, preserving canonical receipts on an explicit new-key replay', async t => {
  const input = nativeSubmission(), receipt = nativeSent(input), original = structuredClone(input), peer = await http(t, 200, receipt)
  const first = await sendToAgent(taskId, input)
  assert.deepEqual(first, { kind: 'sent', messageId: receipt.messageId, attempt: receipt.attempt, receipt })
  const replay = { ...input, idempotencyKey: randomUUID() }
  assert.deepEqual(await sendToAgent(taskId, replay, receipt), first)
  assert.deepEqual(input, original); assert.equal(peer.calls.length, 2)
  for (const [index, request] of peer.calls.entries()) {
    const sent = index === 0 ? input : replay
    assert.deepEqual(request.body, { ...sent, comments: sent.comments.map(({ id: _local, ...comment }) => comment) })
    assert.equal(Object.hasOwn(request.body as object, 'reviewRef'), false)
  }
})

test('native feedback rejects mixed source families and transplanted provider or child receipts without retry', async t => {
  const input = nativeSubmission(), receipt = nativeSent(input), peer = await http(t, 200, receipt)
  await assert.rejects(sendToAgent(taskId, { ...input, reviewRef: submission().reviewRef }))
  await assert.rejects(sendToAgent(taskId, input, { ...receipt, nativeRef: { ...input.nativeRef, repoId: randomUUID() } }), TypeError)
  assert.equal(peer.calls.length, 0)
  for (const body of [
    { ...receipt, nativeRef: { ...input.nativeRef, runId: randomUUID() } },
    { ...receipt, nativeRef: { ...input.nativeRef, repositoryId: '2' } },
    { ...receipt, nativeRef: { ...input.nativeRef, baseSha: 'd'.repeat(40) } },
    { ...receipt, sourceVersion: 'e'.repeat(64) },
    { ...receipt, github: null },
    { ...receipt, agent: { ...receipt.agent, delivery: { ...receipt.agent.delivery!, headSha: 'd'.repeat(40) } } },
    { ...receipt, reviewRef: submission().reviewRef },
  ]) {
    const before: number = peer.calls.length
    peer.answer(200, body)
    await assert.rejects(sendToAgent(taskId, input), ReviewRequestError)
    assert.equal(peer.calls.length, before + 1)
  }
})

test('pending, partial, blocked and rejected outcomes retain both child states without a synthetic message or retry', async t => {
  const input = submission(), peer = await http(t, 202, null), base = { submissionId: randomUUID(), reviewRef: input.reviewRef }
  const pending: ReviewSendReceipt = { ...base, state: 'pending', agent: batch(input, 'agent', 'prepared'),
    github: { ...batch(input, 'github', 'uncertain'), reason: 'delivery_uncertain' }, error: 'workspace_review_delivery_uncertain' }
  const partial: ReviewSendReceipt = { ...base, state: 'partial', agent: { ...batch(input, 'agent', 'rejected'), reason: 'source_changed' },
    github: batch(input, 'github', 'accepted') }
  const blocked: ReviewSendReceipt = { ...base, state: 'blocked', agent: batch(input, 'agent', 'prepared'), github: null,
    error: 'workspace_review_conflict' }
  const rejected: ReviewSendReceipt = { ...base, state: 'rejected', agent: batch(input, 'agent', 'prepared'),
    github: { ...batch(input, 'github', 'rejected'), reason: 'target_unavailable' }, error: 'workspace_review_github_unavailable' }
  for (const [status, receipt] of [[202, pending], [409, partial], [409, blocked], [409, rejected]] as const) {
    peer.answer(status, receipt)
    assert.deepEqual(await sendToAgent(taskId, input), { kind: receipt.state, receipt })
  }
  assert.equal(peer.calls.length, 4)
})

test('a durable permission refusal keeps its receipt, while a bare authority refusal never borrows an old receipt', async t => {
  const input = submission(), peer = await http(t, 403, null), prior = sent(input)
  const receipt: ReviewSendReceipt = { submissionId: randomUUID(), reviewRef: input.reviewRef, state: 'rejected',
    agent: batch(input, 'agent', 'prepared'), github: { ...batch(input, 'github', 'rejected'), reason: 'authorization_changed' },
    error: 'github_permission', reason: 'github_permission' }
  peer.answer(403, receipt)
  assert.deepEqual(await sendToAgent(taskId, input), { kind: 'denied', reason: 'github_permission', message: null, receipt })
  peer.answer(403, { error: 'not_owner_send', reason: 'not_owner_send' })
  assert.deepEqual(await sendToAgent(taskId, input, prior), { kind: 'denied', reason: 'not_owner_send', message: null })
  peer.answer(403, { error: 'somebody_else', reason: 'somebody_else' })
  await assert.rejects(sendToAgent(taskId, input), error => error instanceof ReviewRequestError && error.status === 403)
  peer.answer(403, { error: 'github_permission', reason: 'github_permission', submissionId: 'broken' })
  await assert.rejects(sendToAgent(taskId, input), ReviewRequestError)
  assert.equal(peer.calls.length, 4)
})

test('invalid or missing frozen input is rejected before any HTTP and an old reference is never rebound', async t => {
  const input = submission(), receipt = sent(input), peer = await http(t, 200, receipt)
  const { reviewRef: _ref, ...missingRef } = input, { idempotencyKey: _key, ...missingKey } = input
  for (const invalid of [missingRef, missingKey, { ...input, comments: [{ ...input.comments[0]!, line: 0 }] },
    { ...input, comments: [], note: '  ', attachedChecks: [] }, { ...input, expectedHeadSha: 'b'.repeat(40) }])
    await assert.rejects(sendToAgent(taskId, invalid as ReviewSubmission))
  await assert.rejects(sendToAgent(taskId, input, { ...receipt, reviewRef: { ...input.reviewRef, snapshotId: randomUUID() } }), TypeError)
  assert.equal(peer.calls.length, 0)
})

test('permission normalization follows the real renderer without confusing an Agent refusal or partial delivery', async t => {
  const input = submission(), peer = await http(t, 409, null)
  const base = { submissionId: randomUUID(), reviewRef: input.reviewRef,
    agent: batch(input, 'agent', 'prepared'), github: batch(input, 'github', 'prepared') }
  peer.answer(409, { ...base, state: 'blocked', error: 'workspace_review_github_forbidden' })
  await assert.rejects(sendToAgent(taskId, input), ReviewRequestError)
  const partial: ReviewSendReceipt = { ...base, state: 'partial',
    agent: { ...batch(input, 'agent', 'rejected'), reason: 'authorization_changed' }, github: batch(input, 'github', 'accepted') }
  peer.answer(409, partial)
  assert.deepEqual(await sendToAgent(taskId, input), { kind: 'partial', receipt: partial })
  // The renderer gives permission precedence in HTTP status. This is static
  // contract coverage, not a claimed real-world 403/partial observation.
  const permission = { ...partial, error: 'github_permission', reason: 'github_permission' }
  peer.answer(403, permission)
  assert.deepEqual(await sendToAgent(taskId, input), { kind: 'denied', reason: 'github_permission', message: null, receipt: permission })
  assert.equal(peer.calls.length, 3)
})

test('accepted continuations and Factory repairs retain their distinct attempt, Run and display-message identities', async t => {
  const input = submission(), original = sent(input), peer = await http(t, 200, null)
  for (const kind of ['run_continuation', 'factory_repair'] as const) {
    const runId = randomUUID(), id = kind === 'run_continuation' ? runId : randomUUID()
    const receipt = { ...original, agent: { ...original.agent,
      delivery: { kind, id, runId, messageId: original.messageId, headSha: 'b'.repeat(40) } } }
    peer.answer(200, receipt)
    assert.deepEqual(await sendToAgent(taskId, input), { kind: 'sent', messageId: original.messageId, attempt: original.attempt, receipt })
  }
  assert.equal(peer.calls.length, 2)
})

test('wrong source, malformed IDs, contradictory child delivery and status mismatches remain request errors', async t => {
  const input = submission(), original = sent(input), peer = await http(t, 200, null)
  const github = batch(input, 'github', 'accepted')
  const pending = { ...original, state: 'pending', agent: batch(input, 'agent', 'prepared'), messageId: undefined, attempt: undefined }
  const malformed: unknown[] = [
    { messageId: original.messageId, attempt: original.attempt },
    { ...original, submissionId: 'not-a-uuid' },
    { ...original, state: 'maybe' },
    { ...original, reviewRef: { ...input.reviewRef, snapshotId: randomUUID() } },
    { ...original, agent: { ...original.agent, sourceVersion: 'f'.repeat(64) } },
    { ...original, agent: { ...original.agent, destination: 'github' } },
    { ...original, agent: { ...original.agent, delivery: null } },
    { ...original, agent: { ...original.agent, state: 'uncertain' } },
    { ...original, messageId: randomUUID() },
    { ...original, github: { ...batch(input, 'github', 'accepted'), batchId: original.agent.batchId } },
    { ...original, github: { ...batch(input, 'github', 'accepted'), delivery: original.agent.delivery } },
    { ...original, github: { ...github, delivery: { ...github.delivery, url: undefined } } },
    { ...original, github: { ...github, delivery: { ...github.delivery, id: 'opaque-invalid-native-id' } } },
    { ...original, github: { ...github, delivery: { ...github.delivery, commitSha: 'c'.repeat(40) } } },
    { ...original, agent: { ...original.agent, delivery: { ...original.agent.delivery, kind: 'factory_repair', id: 'not-an-attempt' } } },
    { ...original, error: 'workspace_review_conflict' },
    { ...pending, messageId: original.messageId },
    pending,
  ]
  for (const body of malformed) { peer.answer(200, body); await assert.rejects(sendToAgent(taskId, input), ReviewRequestError) }
  for (const status of [201, 202, 403, 409, 500]) {
    peer.answer(status, original); await assert.rejects(sendToAgent(taskId, input), ReviewRequestError)
  }
  assert.equal(peer.calls.length, malformed.length + 5)
})

test('explicit previous receipts bind only stable IDs while allowing canonical deduplication and fresh board observations', async t => {
  const input = submission(), original = sent(input), peer = await http(t, 200, original)
  const alias = { ...input, idempotencyKey: randomUUID() }
  assert.equal((await sendToAgent(taskId, alias, original)).kind, 'sent')
  const advanced = { ...original, agent: { ...original.agent, revision: 100 } }
  peer.answer(200, advanced)
  assert.deepEqual(await sendToAgent(taskId, input, original), { kind: 'sent', messageId: original.messageId,
    attempt: original.attempt, receipt: advanced })
  for (const changed of [{ ...original, submissionId: randomUUID() },
    { ...original, agent: { ...original.agent, batchId: randomUUID() } },
    { ...original, github: batch(input, 'github', 'accepted') }]) {
    peer.answer(200, changed); await assert.rejects(sendToAgent(taskId, input, original), ReviewRequestError)
  }
  const withGitHub = { ...original, github: { ...batch(input, 'github', 'accepted'), revision: 9 } }
  peer.answer(200, withGitHub)
  assert.equal((await sendToAgent(taskId, input, withGitHub)).kind, 'sent')
  peer.answer(200, { ...withGitHub, github: { ...withGitHub.github, batchId: randomUUID() } })
  await assert.rejects(sendToAgent(taskId, input, withGitHub), ReviewRequestError)
  assert.equal(peer.calls.length, 7)
})
