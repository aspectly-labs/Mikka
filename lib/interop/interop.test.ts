import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { USER_ERROR_CODES } from '@mikka/protocol/user-error-codes'
import { INTEROP_ERRORS, INTEROP_ERROR_STATUS, InteropError } from './errors'
import { INTEROP_TOOLS, INTEROP_TOOL_IDS, WORKER_RUN_TOOLS } from './tool-schemas'
import { agentDriveOwner, driveScopeProblem, isAgentDriveScope } from '../drive/contract'
import { API_SCOPES, READ_ONLY_API_SCOPES } from '../tokens/format'
import { AGENT_TOOL_IDS, PLATFORM_TOOL_ADDED } from '../agent-kit/registry'

const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'

test('every interop refusal is a registered user error with copy in both languages', () => {
  const messages = ['en', 'zh-CN'].map(locale => JSON.parse(readFileSync(new URL(`../../messages/${locale}.json`, import.meta.url), 'utf8')).RunErrors)
  for (const [code, details] of Object.entries(INTEROP_ERRORS)) {
    assert.deepEqual(details, USER_ERROR_CODES[code as keyof typeof USER_ERROR_CODES], code)
    assert.ok(INTEROP_ERROR_STATUS[code as keyof typeof INTEROP_ERRORS] >= 400, code)
    for (const copy of messages) {
      assert.equal(typeof copy[code]?.default, 'string', code)
      for (const detail of details) assert.equal(typeof copy[code][detail], 'string', `${code}.${detail}`)
    }
  }
  const error = new InteropError('interop_send_unavailable', { detail: 'bot_unavailable', cause: new Error('inner') })
  assert.deepEqual([error.code, error.detail, error.status, (error.cause as Error).message], ['interop_send_unavailable', 'bot_unavailable', 409, 'inner'])
})

test('tool inputs are strict: ids are uuids, sends need a key, Drive writes need the head they read', () => {
  for (const tool of [INTEROP_TOOLS.read_thread_messages, INTEROP_TOOLS.read_run_diff, INTEROP_TOOLS.send_to_thread]) {
    const fields = tool === INTEROP_TOOLS.send_to_thread ? { text: 'continue', key: 'test-1' } : {}
    const discovery = tool.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' })
    assert.deepEqual(discovery.oneOf, [{ required: ['threadId'] }, { required: ['runId'] }])
    assert.ok(tool.inputSchema.safeParse({ ...fields, threadId: uuid }).success)
    assert.ok(tool.inputSchema.safeParse({ ...fields, runId: uuid }).success)
    assert.ok(!tool.inputSchema.safeParse(fields).success)
    assert.ok(!tool.inputSchema.safeParse({ ...fields, threadId: uuid, runId: uuid }).success)
  }
  const artifacts = INTEROP_TOOLS.list_artifacts.inputSchema
  assert.deepEqual(artifacts['~standard'].jsonSchema.input({ target: 'draft-2020-12' }).not, { required: ['threadId', 'runId'] })
  assert.ok(artifacts.safeParse({}).success)
  assert.ok(artifacts.safeParse({ threadId: uuid }).success)
  assert.ok(!INTEROP_TOOLS.list_artifacts.inputSchema.safeParse({ threadId: uuid, runId: uuid }).success)
  assert.ok(INTEROP_TOOLS.read_thread_messages.inputSchema.safeParse({ runId: uuid }).success)
  assert.ok(!INTEROP_TOOLS.read_thread_messages.inputSchema.safeParse({ runId: 'run-1' }).success)
  assert.ok(!INTEROP_TOOLS.read_thread_messages.inputSchema.safeParse({ runId: uuid, userId: 'someone-else' }).success, 'no caller-chosen identity')
  assert.ok(!INTEROP_TOOLS.send_to_thread.inputSchema.safeParse({ runId: uuid, text: 'hi' }).success)
  assert.ok(INTEROP_TOOLS.send_to_thread.inputSchema.safeParse({ runId: uuid, text: 'hi', key: 'a-1', delivery: 'steer' }).success)
  assert.ok(!INTEROP_TOOLS.send_to_thread.inputSchema.safeParse({ runId: uuid, text: 'hi', key: 'a-1', delivery: 'interrupt' }).success, 'a peer cannot interrupt')
  assert.ok(!INTEROP_TOOLS.send_to_bot.inputSchema.safeParse({ botId: uuid, text: 'hi', key: 'has space' }).success)
  assert.ok(!INTEROP_TOOLS.drive_write.inputSchema.safeParse({ scope: 'bot', scopeId: uuid, path: 'a.md', content: 'x', mutationId: 'mutation-1' }).success)
  assert.ok(INTEROP_TOOLS.drive_write.inputSchema.safeParse({ scope: 'bot', scopeId: uuid, path: 'a.md', content: 'x', expectedDigest: 'a'.repeat(64), mutationId: 'mutation-1' }).success)
  assert.ok(!INTEROP_TOOLS.drive_list.inputSchema.safeParse({ scope: 'user' }).success, 'a person\'s own Drive is not an interop scope')
  assert.deepEqual(Object.keys(WORKER_RUN_TOOLS), ['list_runs', 'get_run'])
})

test('the interop tools are registered platform tools added after earlier stored versions', () => {
  for (const id of INTEROP_TOOL_IDS) {
    assert.ok((AGENT_TOOL_IDS as readonly string[]).includes(id), id)
    assert.ok(PLATFORM_TOOL_ADDED[id as keyof typeof PLATFORM_TOOL_ADDED], id)
  }
  const definition = JSON.parse(readFileSync(new URL('../../agents/default/agent.json', import.meta.url), 'utf8')) as { tools: string[] }
  for (const id of INTEROP_TOOL_IDS) assert.ok(definition.tools.includes(id), id)
})

test('agent Drive scopes name a uuid and their own storage namespace', () => {
  for (const scope of ['bot', 'thread', 'environment'] as const) {
    assert.ok(isAgentDriveScope(scope))
    assert.equal(driveScopeProblem(scope, uuid, null), null)
    assert.equal(driveScopeProblem(scope, 'not-a-uuid', null), 'scope_id_empty')
    assert.equal(driveScopeProblem(scope, uuid, 'person'), 'scope_user_unexpected')
  }
  assert.ok(!isAgentDriveScope('team-workspace'))
  assert.equal(agentDriveOwner(uuid, 'bot', uuid), `drive-scope:${uuid}:bot:${uuid}`)
})

test('interop PAT scopes are selectable and the read-only set holds no write scope', () => {
  for (const scope of ['threads:read', 'threads:write', 'artifacts:read', 'drive:read', 'drive:write', 'bots:read', 'bots:write', 'grants:read', 'grants:write'])
    assert.ok((API_SCOPES as readonly string[]).includes(scope), scope)
  assert.ok(READ_ONLY_API_SCOPES.every(scope => scope.endsWith(':read')))
})

test('POST /api/v1/threads input validation is strict and supports Idempotency-Key fallback', async () => {
  const { createThreadInputSchema, extractCreateThreadInput } = await import('./create-thread')
  const reqId = 'a1111111-1111-4111-8111-11111111111a'
  const envId = 'b2222222-2222-4222-8222-22222222222b'
  const botId = 'c3333333-3333-4333-8333-33333333333c'
  const devId = 'd4444444-4444-4444-8444-44444444444d'

  assert.equal(createThreadInputSchema.safeParse({ message: 'Fix flaky build' }).success, true)
  assert.equal(createThreadInputSchema.safeParse({
    message: 'Run diagnostics',
    requestId: reqId.toUpperCase(),
    environmentId: envId,
    botId,
    model: { id: 'claude-sonnet-4-5', effort: 'high' },
    machine: { kind: 'device', deviceId: devId },
  }).success, true)

  // Reject empty message, legacy projectId, caller-chosen userId, or mandatory-task field
  assert.equal(createThreadInputSchema.safeParse({ message: '   ' }).success, false)
  assert.equal(createThreadInputSchema.safeParse({ message: 'hi', projectId: envId }).success, false)
  assert.equal(createThreadInputSchema.safeParse({ message: 'hi', taskId: envId }).success, false)
  assert.equal(createThreadInputSchema.safeParse({ message: 'hi', userId: 'other' }).success, false)

  // Header fallback + mismatch refusal
  const fromHeader = extractCreateThreadInput({ message: 'hello' }, reqId.toUpperCase())
  assert.equal(fromHeader.requestId, reqId)
  assert.throws(
    () => extractCreateThreadInput({ message: 'hello', requestId: reqId }, '55555555-5555-4555-8555-555555555555'),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request',
  )
  assert.throws(
    () => extractCreateThreadInput({ message: 'hello' }, 'not-a-uuid'),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request',
  )
})

test('createDirectThread dispatches without a task, honors idempotency, and enforces fail-closed tenancy', async () => {
  const { createDirectThread } = await import('./create-thread')
  const { SubmissionConflictError } = await import('../coordinator/record-submission')
  const { ActionFailureError } = await import('../action-error')

  const wsId = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const coordBotId = '1f8fad5b-d9cb-469f-a165-70867728950e'
  const customBotId = '2f8fad5b-d9cb-469f-a165-70867728950e'
  const envId = '3f8fad5b-d9cb-469f-a165-70867728950e'
  const devId = '4f8fad5b-d9cb-469f-a165-70867728950e'
  const agentId = '5f8fad5b-d9cb-469f-a165-70867728950e'
  const reqId = '6f8fad5b-d9cb-469f-a165-70867728950e'
  const eventId = '7f8fad5b-d9cb-469f-a165-70867728950e'
  const principal = { kind: 'account' as const, userId: 'owner-1', workspaceId: wsId }

  // 1. Minimal message without taskId/botId resolves Coordinator bot, ensures bot_home thread, and wakes Eve once
  const wakes: string[] = []
  const ensuredHomes: Array<{ workspaceId: string; ownerId: string; botId: string }> = []
  const submissions: Array<{ userId: string; text: string; options: Record<string, unknown> }> = []
  const minimal = await createDirectThread(principal, { message: 'Investigate latency' }, {
    admit: async () => {},
    resolveDefaultBotId: async () => coordBotId,
    assertCredentialSafe: async () => {},
    generateRequestId: () => reqId,
    recordSubmission: async (userId, text, options) => {
      submissions.push({ userId, text, options })
      return { eventId, duplicate: false }
    },
    ensureBotHomeThread: async input => {
      ensuredHomes.push(input)
      return { id: reqId }
    },
    wake: async uid => { wakes.push(uid) },
  })
  assert.deepEqual(minimal, {
    eventId,
    botId: coordBotId,
    workspaceId: wsId,
    requestId: reqId,
    duplicate: false,
    status: 'accepted',
    environmentId: null,
    model: null,
    machine: null,
  })
  assert.deepEqual(ensuredHomes, [{ workspaceId: wsId, ownerId: 'owner-1', botId: coordBotId }])
  assert.deepEqual(wakes, ['owner-1'])
  assert.equal(submissions[0]?.options.botId, coordBotId)
  assert.equal(submissions[0]?.options.submissionId, reqId)

  // 2. Full payload with botId, environmentId, model, and device machine (asserting exact tenant/owner SQL predicates & params)
  const queries: Array<{ sql: string; params: readonly unknown[] }> = []
  const resolveOwnedBotId = async (p: { userId: string; workspaceId: string }, id: string) => {
    if (id === customBotId && p.userId === 'owner-1' && p.workspaceId === wsId) return customBotId
    throw new InteropError('interop_not_found')
  }
  const scopedPool = {
    query: async (sqlText: string, params: readonly unknown[] = []) => {
      queries.push({ sql: sqlText, params })
      if (sqlText.includes('FROM coordinator_events')) {
        assert.match(sqlText, /"userId"=\$1 AND kind='user_message' AND payload->>'submissionId'=\$2 AND "botId" IS DISTINCT FROM \$3::uuid/)
        return { rows: [], rowCount: 0 }
      }
      if (sqlText.includes('FROM devices')) {
        assert.match(sqlText, /"ownerId"=\$2 AND kind='local' AND enabled=true/)
        return params[0] === devId && params[1] === 'owner-1'
          ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sqlText.includes('FROM agents')) {
        assert.match(sqlText, /"userId"=\$2 AND "deviceId"=\$3/)
        return params[0] === agentId && params[1] === 'owner-1' && params[2] === devId
          ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const scopedWorkspacePool = {
    query: async (sqlText: string, params: readonly unknown[] = []) => {
      queries.push({ sql: sqlText, params })
      assert.match(sqlText, /FROM workspace_environments WHERE id=\$1 AND "workspaceId"=\$2 AND "archivedAt" IS NULL AND \(scope='workspace' OR "ownerId"=\$3\)/)
      return params[0] === envId && params[1] === wsId && params[2] === 'owner-1'
        ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
    },
  }
  const full = await createDirectThread(principal, {
    message: 'Run migrations check',
    requestId: reqId,
    botId: customBotId,
    environmentId: envId,
    model: { id: 'gpt-5.4', effort: 'medium' },
    machine: { kind: 'device', deviceId: devId, agentId },
  }, {
    admit: async () => {},
    resolveOwnedBotId,
    pool: scopedPool,
    workspacePool: scopedWorkspacePool,
    assertCredentialSafe: async () => {},
    recordSubmission: async (userId, text, options) => {
      submissions.push({ userId, text, options })
      return { eventId, duplicate: false }
    },
    ensureBotHomeThread: async input => {
      ensuredHomes.push(input)
      return { id: reqId }
    },
    wake: async uid => { wakes.push(uid) },
  })
  assert.equal(ensuredHomes.length, 2)
  assert.deepEqual(ensuredHomes[1], { workspaceId: wsId, ownerId: 'owner-1', botId: customBotId })
  assert.equal(full.botId, customBotId)
  assert.equal(full.environmentId, envId)
  assert.deepEqual(full.model, { id: 'gpt-5.4', effort: 'medium' })
  assert.deepEqual(full.machine, { kind: 'device', deviceId: devId, agentId })
  assert.deepEqual(submissions[1]?.options.threadRunSettings, { environmentId: envId, model: { id: 'gpt-5.4', effort: 'medium' } })
  assert.deepEqual(submissions[1]?.options.taskDestination, { kind: 'device', deviceId: devId, agentId })
  assert.ok(queries.some(q => q.sql.includes('FROM workspace_environments') && q.params[1] === wsId && q.params[2] === 'owner-1'))
  assert.ok(queries.some(q => q.sql.includes('FROM devices') && q.params[1] === 'owner-1'))

  // 3. Idempotent replay returns duplicate: true without waking Eve a second time
  const wakesBefore = wakes.length
  const replay = await createDirectThread(principal, { message: 'Investigate latency', requestId: reqId }, {
    admit: async () => {},
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
    resolveDefaultBotId: async () => coordBotId,
    assertCredentialSafe: async () => {},
    recordSubmission: async () => ({ eventId, duplicate: true }),
    wake: async uid => { wakes.push(uid) },
  })
  assert.equal(replay.duplicate, true)
  assert.equal(wakes.length, wakesBefore, 'duplicate replay must not wake Eve again')

  // 3b. Reusing requestId with a different owned botId fails closed with 400 interop_invalid_request
  await assert.rejects(
    createDirectThread(principal, { message: 'Investigate latency', requestId: reqId, botId: customBotId }, {
      admit: async () => {},
      resolveOwnedBotId,
      pool: {
        query: async sqlText => {
          if (sqlText.includes('FROM coordinator_events')) return { rows: [{ id: eventId }], rowCount: 1 }
          return { rows: [], rowCount: 0 }
        },
      },
      assertCredentialSafe: async () => {},
    }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request',
  )

  // 4. Conflicting requestId maps SubmissionConflictError -> 400 interop_invalid_request with cause
  await assert.rejects(
    createDirectThread(principal, { message: 'Different text', requestId: reqId }, {
      admit: async () => {},
      pool: { query: async () => ({ rows: [], rowCount: 0 }) },
      resolveDefaultBotId: async () => coordBotId,
      assertCredentialSafe: async () => {},
      recordSubmission: async () => { throw new SubmissionConflictError() },
    }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request' && error.cause instanceof SubmissionConflictError,
  )

  // 5. Service principal is rejected with 403 interop_scope_required
  await assert.rejects(
    createDirectThread({ kind: 'service', serviceId: 'svc-1', workspaceId: wsId }, { message: 'hi' }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_scope_required' && error.status === 403,
  )

  // 6. Cross-tenant / foreign-owned botId, environmentId, or deviceId fail closed with 404 interop_not_found
  const foreignPrincipal = { kind: 'account' as const, userId: 'other-user', workspaceId: wsId }
  await assert.rejects(
    createDirectThread(foreignPrincipal, { message: 'hi', botId: customBotId }, { admit: async () => {}, resolveOwnedBotId }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_not_found',
  )
  await assert.rejects(
    createDirectThread(foreignPrincipal, { message: 'hi', environmentId: envId }, {
      admit: async () => {}, resolveDefaultBotId: async () => coordBotId, workspacePool: scopedWorkspacePool,
    }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_not_found',
  )
  await assert.rejects(
    createDirectThread(foreignPrincipal, { message: 'hi', machine: { kind: 'device', deviceId: devId } }, {
      admit: async () => {}, resolveDefaultBotId: async () => coordBotId, pool: scopedPool,
    }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_not_found',
  )

  // 7. Credential leak guard blocks submission before recording or waking
  await assert.rejects(
    createDirectThread(principal, { message: 'secret leak' }, {
      admit: async () => {},
      resolveDefaultBotId: async () => coordBotId,
      assertCredentialSafe: async () => { throw new ActionFailureError('validationGeneric') },
    }),
    (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request',
  )
})
