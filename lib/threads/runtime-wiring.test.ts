import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { InteropError } from '@/lib/interop/errors'

const ROOT = new URL('../../', import.meta.url)

test('Stage 3 anti-cascade-delete contract: agent_runs.issueId uses ON DELETE SET NULL in schema and migration', () => {
  const schema = readFileSync(new URL('lib/db/schema.ts', ROOT), 'utf8')
  const agentRunsSection = schema.slice(schema.indexOf("export const agentRuns = pgTable('agent_runs'"))
  const issueIdLine = agentRunsSection.split('\n').find(line => line.includes("issueId: uuid('issueId')"))
  assert.ok(issueIdLine, 'agentRuns.issueId column must exist in lib/db/schema.ts')
  assert.match(issueIdLine, /onDelete:\s*'set null'/)
  assert.doesNotMatch(issueIdLine, /onDelete:\s*'cascade'/)

  const migration = readFileSync(
    new URL('drizzle/20261207000058_agent_runs_issue_on_delete_set_null.sql', ROOT),
    'utf8',
  )
  assert.match(migration, /--\s*migrate:\s*reviewed-data\s+#4072\b/)
  assert.match(migration, /DROP CONSTRAINT IF EXISTS "agent_runs_issueId_fkey"/)
  assert.match(migration, /FOREIGN KEY \("issueId"\) REFERENCES issues\(id\) ON DELETE SET NULL/)
})

test('Stage 3 production wiring: runtime-wiring connects store & invariants into interop and run-dispatch paths', async () => {
  const {
    ensureDirectThreadHome,
    ensureWorkThreadForRun,
    readThreadMetadataByRunIds,
    reparentAuthorizedWorkThread,
  } = await import('./runtime-wiring')
  const { ThreadInvariantError } = await import('./invariants')

  const wsId = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const botId = '1f8fad5b-d9cb-469f-a165-70867728950e'
  const bot2Id = '2f8fad5b-d9cb-469f-a165-70867728950e'
  const envId = '3f8fad5b-d9cb-469f-a165-70867728950e'
  const env2Id = '4f8fad5b-d9cb-469f-a165-70867728950e'
  const threadId = '5f8fad5b-d9cb-469f-a165-70867728950e'
  const runId = '6f8fad5b-d9cb-469f-a165-70867728950e'
  const fakeDb = {} as Parameters<typeof ensureDirectThreadHome>[0]
  const now = new Date()
  const baseThread = { workspaceId: wsId, ownerId: 'owner-1', botId, environmentId: envId, issueId: null, title: null, archivedAt: null, createdAt: now, updatedAt: now }

  // 1. ensureDirectThreadHome delegates to ensureBotHomeThread and returns record
  let homeCalled = false
  const home = await ensureDirectThreadHome(
    fakeDb,
    { workspaceId: wsId, ownerId: 'owner-1', botId },
    {
      ensureBotHomeThread: async (_db, input) => {
        homeCalled = true
        assert.equal(input.workspaceId, wsId)
        assert.equal(input.botId, botId)
        return { id: threadId, kind: 'bot_home', ...baseThread }
      },
    },
  )
  assert.equal(homeCalled, true)
  assert.equal(home.id, threadId)

  // 2. ensureWorkThreadForRun attaches to existing threadId without creating a duplicate
  let createCalls = 0
  let attachCalls = 0
  const attached = await ensureWorkThreadForRun(
    fakeDb,
    { runId, workspaceId: wsId, threadId },
    {
      createThread: async () => { createCalls += 1; throw new Error('should not create when threadId is provided') },
      attachRunToThread: async (_db, input) => { attachCalls += 1; assert.deepEqual(input, { runId, workspaceId: wsId, threadId }); return true },
    },
  )
  assert.deepEqual(attached, { threadId, attached: true })
  assert.equal(createCalls, 0)
  assert.equal(attachCalls, 1)

  // 3. ensureWorkThreadForRun creates a work thread when createIfMissing=true
  const createdAndAttached = await ensureWorkThreadForRun(
    fakeDb,
    { runId, workspaceId: wsId, ownerId: 'owner-1', botId, environmentId: envId, createIfMissing: true },
    {
      createThread: async (_db, input) => {
        createCalls += 1
        assert.equal(input.kind, 'work')
        assert.equal(input.environmentId, envId)
        return { id: threadId, kind: 'work', ...baseThread }
      },
      attachRunToThread: async () => { attachCalls += 1; return true },
    },
  )
  assert.deepEqual(createdAndAttached, { threadId, attached: true })
  assert.equal(createCalls, 1)
  assert.equal(attachCalls, 2)

  // 4. reparentAuthorizedWorkThread enforces immutable environmentId and maps invariant errors with cause
  await assert.rejects(
    reparentAuthorizedWorkThread(
      fakeDb,
      { threadId, workspaceId: wsId, targetBotId: bot2Id, currentEnvironmentId: envId, expectedEnvironmentId: env2Id },
      { reparentWorkThread: async () => { throw new Error('must not reach store on env mismatch') } },
    ),
    (error: unknown) =>
      error instanceof InteropError &&
      error.code === 'interop_invalid_request' &&
      error.cause instanceof ThreadInvariantError &&
      error.cause.code === 'thread_environment_immutable',
  )

  // 5. Store errors map fail-closed to InteropError while preserving cause
  await assert.rejects(
    ensureDirectThreadHome(
      fakeDb,
      { workspaceId: wsId, ownerId: 'owner-1', botId },
      { ensureBotHomeThread: async () => { throw Object.assign(new Error('thread_not_found'), { code: 'thread_not_found' }) } },
    ),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_not_found' && error.cause instanceof Error,
  )
  await assert.rejects(
    reparentAuthorizedWorkThread(
      fakeDb,
      { threadId, workspaceId: wsId, targetBotId: null },
      { reparentWorkThread: async () => { throw new ThreadInvariantError('bot_home_not_reparentable') } },
    ),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request' && error.cause instanceof ThreadInvariantError,
  )

  // 6. readThreadMetadataByRunIds short-circuits empty input and maps batched rows by runId
  let selectCalls = 0
  const fakeSelectDb = (rows: Array<Record<string, unknown>>) => ({
    select: () => {
      selectCalls += 1
      return {
        from: () => ({
          innerJoin: () => ({
            where: async () => rows,
          }),
        }),
      }
    },
  }) as unknown as Parameters<typeof readThreadMetadataByRunIds>[0]

  const empty = await readThreadMetadataByRunIds(fakeSelectDb([]), wsId, [])
  assert.equal(empty.size, 0)
  assert.equal(selectCalls, 0)

  const populated = await readThreadMetadataByRunIds(
    fakeSelectDb([{ runId, threadId, kind: 'work', botId, environmentId: envId, title: 'Stage 3 thread' }]),
    wsId,
    [runId, runId],
  )
  assert.equal(selectCalls, 1)
  assert.deepEqual(populated.get(runId), {
    runId,
    threadId,
    kind: 'work',
    botId,
    environmentId: envId,
    title: 'Stage 3 thread',
  })
})
