import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertSafeThreadExportBundle,
  buildThreadExportBundle,
  findForbiddenExportKeys,
  threadExportBundleSchema,
  verifyThreadExportDigest,
} from './export-and-audit-contract'

const WS_ID = 'a0000000-0000-4000-8000-000000000001'
const THREAD_ID = 'b0000000-0000-4000-8000-000000000002'
const ENV_ID = 'c0000000-0000-4000-8000-000000000003'
const BOT_ID = 'd0000000-0000-4000-8000-000000000004'
const MSG_1 = 'e0000000-0000-4000-8000-000000000005'
const MSG_2 = 'f0000000-0000-4000-8000-000000000006'
const ART_1 = '10000000-0000-4000-8000-000000000007'
const RUN_ID = '20000000-0000-4000-8000-000000000008'

test('buildThreadExportBundle strips internal Run and credential fields, applies redaction, and produces a verifiable SHA-256 digest', () => {
  const bundle = buildThreadExportBundle({
    threadId: THREAD_ID.toUpperCase(),
    workspaceId: WS_ID.toUpperCase(),
    environmentId: ENV_ID,
    botId: BOT_ID,
    taskId: null,
    title: 'Audit token=sk-secret-123',
    status: 'done',
    exportedAt: '2026-12-06T15:00:00.000Z',
    messages: [
      {
        messageId: MSG_2,
        role: 'assistant',
        text: 'Completed with sk-secret-123',
        createdAt: '2026-12-06T14:05:00.000Z',
        runId: RUN_ID,
        apiKey: 'should-be-stripped',
      },
      {
        messageId: MSG_1,
        role: 'user',
        text: 'Run audit',
        createdAt: '2026-12-06T14:00:00.000Z',
        rootRunId: RUN_ID,
        token: 'should-be-stripped',
      },
    ],
    artifacts: [
      {
        artifactId: ART_1,
        group: 'reports',
        title: 'Summary for sk-secret-123',
        url: 'https://example.invalid/report',
        createdAt: '2026-12-06T14:06:00.000Z',
        runId: RUN_ID,
        secret: 'should-be-stripped',
      },
    ],
    redactText: text => text.replace(/sk-secret-123/g, '[REDACTED]'),
  })

  assert.equal(bundle.threadId, THREAD_ID)
  assert.equal(bundle.workspaceId, WS_ID)
  assert.equal(bundle.taskId, null)
  assert.equal(bundle.title, 'Audit token=[REDACTED]')
  assert.deepEqual(bundle.messages.map(m => m.messageId), [MSG_1, MSG_2])
  assert.equal(bundle.messages[1]?.text, 'Completed with [REDACTED]')
  assert.equal(bundle.artifacts[0]?.title, 'Summary for [REDACTED]')
  assert.deepEqual(findForbiddenExportKeys(bundle), [])
  assert.equal(verifyThreadExportDigest(bundle), true)

  // Tampering invalidates the digest
  assert.equal(verifyThreadExportDigest({ ...bundle, title: 'Tampered' }), false)
})

test('threadExportBundleSchema and assertSafeThreadExportBundle fail closed on leaked runId or credential keys', () => {
  const bundle = buildThreadExportBundle({
    threadId: THREAD_ID,
    workspaceId: WS_ID,
    status: 'working',
    exportedAt: '2026-12-06T15:00:00.000Z',
    messages: [],
    artifacts: [],
  })

  assert.equal(threadExportBundleSchema.safeParse({ ...bundle, runId: RUN_ID }).success, false)
  assert.equal(threadExportBundleSchema.safeParse({ ...bundle, apiKey: 'leak' }).success, false)
  assert.equal(threadExportBundleSchema.safeParse({ ...bundle, mcpCredential: 'leak' }).success, false)

  const leaky = { ...bundle, nested: { rootRunId: RUN_ID, oauthToken: 'tok' } }
  assert.deepEqual(findForbiddenExportKeys(leaky), ['nested.rootRunId', 'nested.oauthToken'])
  assert.throws(() => assertSafeThreadExportBundle(leaky), /forbidden key/)
})
