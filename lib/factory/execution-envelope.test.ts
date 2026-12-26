import assert from 'node:assert/strict'
import test from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { FactoryError, resolveFactoryOutcome, type FactoryOutcome } from './contract'
import {
  buildFactoryExecutionEnvelope,
  buildWebSubagentExecutionEnvelope,
  enforceSourceFactoryExecution,
  factoryExecutionEnvelopeSchema,
  localRunSealingMatchesReplay,
  readAgentDefinitionFactoryOutcome,
  resolveLocalRunSealing,
} from './execution-envelope'
import { createFactoryStore } from './store'
import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding, type FactoryQueueContext } from './dispatch'
import { SubagentStore } from '../cloud-computer/subagents'

test('Side Thread and Fork entrypoints converge onto unified Warp Factory outcome and seal GitHub writes for Q&A', () => {
  const sideQa = buildFactoryExecutionEnvelope({
    entrypoint: 'side_thread',
    hasQuestion: true,
    hasRepository: true,
    requestedOutcome: 'pull_request',
    needsSpec: true,
  })
  assert.equal(sideQa.outcome, 'answer')
  assert.equal(sideQa.initialStage, 'execute')
  assert.equal(sideQa.nextStageAfterExecute, null)
  assert.equal(sideQa.skipsReviewAndApproval, true)
  assert.equal(sideQa.githubWriteAllowed, false)
  assert.equal(sideQa.readOnly, true)
  assert.equal(sideQa.workStatus, 'waiting')

  const sideDefault = buildFactoryExecutionEnvelope({
    entrypoint: 'side_thread',
    hasRepository: true,
  })
  assert.equal(sideDefault.outcome, 'answer')
  assert.equal(sideDefault.githubWriteAllowed, false)
  assert.equal(sideDefault.readOnly, true)

  assert.equal(
    resolveFactoryOutcome({ entrypoint: 'side_thread', requestedOutcome: 'pull_request', hasRepository: false }),
    'answer',
  )

  const forkPullRequest = buildFactoryExecutionEnvelope({
    entrypoint: 'fork',
    parentOutcome: 'pull_request',
    hasRepository: true,
    needsSpec: true,
  })
  assert.equal(forkPullRequest.outcome, 'pull_request')
  assert.equal(forkPullRequest.initialStage, 'spec')
  assert.equal(forkPullRequest.nextStageAfterExecute, 'review')
  assert.equal(forkPullRequest.skipsReviewAndApproval, false)
  assert.equal(forkPullRequest.githubWriteAllowed, true)
  assert.equal(forkPullRequest.readOnly, false)

  const forkReadOnly = buildFactoryExecutionEnvelope({
    entrypoint: 'fork',
    parentOutcome: 'pull_request',
    readOnly: true,
    hasRepository: true,
  })
  assert.equal(forkReadOnly.outcome, 'answer')
  assert.equal(forkReadOnly.githubWriteAllowed, false)
  assert.equal(forkReadOnly.readOnly, true)

  const forkNoRepo = buildFactoryExecutionEnvelope({
    entrypoint: 'fork',
    parentOutcome: 'pull_request',
    hasRepository: false,
  })
  assert.equal(forkNoRepo.outcome, 'deliverable')
  assert.equal(forkNoRepo.githubWriteAllowed, false)

  assert.equal(readAgentDefinitionFactoryOutcome({ factoryExecution: sideQa }), 'answer')
  assert.equal(readAgentDefinitionFactoryOutcome({ factoryExecution: forkPullRequest }), 'pull_request')
  assert.equal(readAgentDefinitionFactoryOutcome({ factoryExecution: { outcome: 'forged' } }), undefined)
  assert.equal(readAgentDefinitionFactoryOutcome(null), undefined)
})

test('resolveFactoryOutcome fails closed when hasRepository is omitted (undefined) across all entrypoints', () => {
  assert.equal(resolveFactoryOutcome({ entrypoint: 'side_thread', requestedOutcome: 'pull_request' }), 'answer')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'fork', requestedOutcome: 'pull_request' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'fork', parentOutcome: 'pull_request' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'fork', requestedOutcome: 'detect' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'group_chat', action: 'delegate', requestedOutcome: 'pull_request' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'group_chat', action: 'delegate', requestedOutcome: 'detect' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'automation', taskKind: 'dispatch_task', requestedOutcome: 'pull_request' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'automation', taskKind: 'dispatch_task', requestedOutcome: 'detect' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'thread', requestedOutcome: 'pull_request' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'thread', requestedOutcome: 'detect' }), 'deliverable')
})

test('buildFactoryExecutionEnvelope rejects contradictory review/approval/spec stages for answer outcomes', () => {
  for (const stage of ['spec', 'review', 'verify', 'approval', 'publish', 'monitor'] as const) {
    assert.throws(
      () => buildFactoryExecutionEnvelope({
        entrypoint: 'side_thread',
        hasQuestion: true,
        stage,
        taskStatus: 'waiting',
      }),
      error => error instanceof FactoryError && error.code === 'factoryTransition',
    )
  }
})

test('enforceSourceFactoryExecution inherits sealed envelopes and rejects outcome escalation fail-closed', () => {
  const codeReviewEnvelope = buildFactoryExecutionEnvelope({
    entrypoint: 'automation',
    taskKind: 'dispatch_task',
    codeReview: true,
    readOnly: true,
    hasRepository: true,
  })
  const inherited = enforceSourceFactoryExecution({ factoryExecution: codeReviewEnvelope }, undefined)
  assert.ok(inherited)
  assert.equal(inherited.outcome, 'answer')
  assert.equal(inherited.readOnly, true)
  assert.equal(inherited.githubWriteAllowed, false)

  // Escalation attempts fail closed with factoryTransition.
  for (const forged of ['pull_request', 'detect', 'deliverable'] as const) {
    assert.throws(
      () => enforceSourceFactoryExecution({ factoryExecution: codeReviewEnvelope }, forged),
      error => error instanceof FactoryError && error.code === 'factoryTransition',
    )
  }

  // Deliverable envelope cannot widen githubWriteAllowed false -> true, but may narrow to answer.
  const deliverableEnvelope = buildFactoryExecutionEnvelope({
    entrypoint: 'group_chat',
    action: 'delegate',
    hasRepository: false,
  })
  assert.throws(
    () => enforceSourceFactoryExecution({ factoryExecution: deliverableEnvelope }, 'pull_request'),
    error => error instanceof FactoryError && error.code === 'factoryTransition',
  )
  assert.throws(
    () => enforceSourceFactoryExecution({ factoryExecution: deliverableEnvelope }, 'detect'),
    error => error instanceof FactoryError && error.code === 'factoryTransition',
  )
  const narrowed = enforceSourceFactoryExecution({ factoryExecution: deliverableEnvelope }, 'answer')
  assert.equal(narrowed?.outcome, 'answer')
  assert.equal(narrowed?.readOnly, true)
  assert.equal(narrowed?.githubWriteAllowed, false)

  // Legacy schedule.codeReview: true without persisted factoryExecution still seals to answer/readOnly.
  const legacyReview = enforceSourceFactoryExecution({ schedule: { codeReview: true } }, undefined)
  assert.equal(legacyReview?.outcome, 'answer')
  assert.equal(legacyReview?.readOnly, true)
  assert.throws(
    () => enforceSourceFactoryExecution({ schedule: { codeReview: true } }, 'pull_request'),
    error => error instanceof FactoryError && error.code === 'factoryTransition',
  )

  // Malformed persisted factoryExecution fails closed.
  assert.throws(
    () => enforceSourceFactoryExecution({ factoryExecution: { outcome: 'pull_request', forged: true } }, undefined),
    error => error instanceof FactoryError && error.code === 'factoryTransition',
  )
})

test('store.route() and createFactoryDispatch enforce source payload.factoryExecution sealing end-to-end', async () => {
  const ISSUE_ID = '11111111-1111-4111-8111-111111111111'
  const SOURCE_EVENT_ID = '22222222-2222-4222-8222-222222222222'
  const ROUTE_EVENT_ID = '33333333-3333-4333-8333-333333333333'
  const WORKSPACE_ID = '44444444-4444-4444-8444-444444444444'
  const AGENT_ID = '55555555-5555-4555-8555-555555555555'
  const REPO_ID = '66666666-6666-4666-8666-666666666666'
  const RUN_ID = '77777777-7777-4777-8777-777777777777'

  const answerEnvelope = buildFactoryExecutionEnvelope({
    entrypoint: 'automation',
    taskKind: 'dispatch_task',
    codeReview: true,
    readOnly: true,
    hasRepository: true,
  })

  let insertedTask: Record<string, unknown> | null = null
  let insertedAttempt: Record<string, unknown> | null = null
  let updatedRunDef: Record<string, unknown> | null = null
  const mockTx = {
    async query(sqlText: string, params: unknown[] = []) {
      if (sqlText.includes('FROM factory_publications') && sqlText.includes('FROM operation_ledger')) {
        return [
          { command: 'SELECT', rows: [{ id: SOURCE_EVENT_ID, text: 'Review PR changes', createdAt: new Date().toISOString(), title: 'Code Review', content: null }] },
          { command: 'SELECT', rows: [] },
          { command: 'SELECT', rows: [] },
          { command: 'SELECT', rows: [] },
          { command: 'SELECT', rows: [] },
          { command: 'SELECT', rows: [] },
        ]
      }
      if (sqlText === 'SELECT prompt FROM agent_runs WHERE id=$1') {
        return { rows: [{ prompt: 'Review PR changes' }] }
      }
      if (sqlText.startsWith('SELECT ') && sqlText.includes('FROM agent_runs') && sqlText.includes('WHERE id=$1')) {
        return {
          rows: [{
            id: RUN_ID,
            userId: 'owner-1',
            issueId: ISSUE_ID,
            botId: null,
            agentId: AGENT_ID,
            deviceRepoId: REPO_ID,
            deviceId: '88888888-8888-4888-8888-888888888888',
            kind: 'implement',
            sessionId: null,
            status: 'queued',
            stopRequestedAt: null,
            agentDefinition: updatedRunDef ?? { harness: 'codex', prompt: 'Review PR changes' },
          }],
        }
      }
      if (sqlText.startsWith('SELECT kind FROM devices WHERE')) {
        return { rows: [{ kind: 'cloud' }] }
      }
      if (sqlText.includes('FROM factory_attempts WHERE "taskId"=') && sqlText.includes('FROM factory_candidates WHERE "taskId"=')) {
        return [
          { command: 'SELECT', rows: insertedAttempt ? [insertedAttempt] : [] },
          { command: 'SELECT', rows: [] },
        ]
      }
      if (sqlText.startsWith('INSERT INTO factory_attempts')) {
        insertedAttempt = {
          id: params[0],
          taskId: params[1],
          stage: params[2],
          ordinal: 1,
          position: 1,
          status: params[3],
          reason: params[4],
          output: JSON.parse(String(params[5])),
          evidence: [],
          runId: null,
          sessionId: null,
          candidateId: null,
        }
        return { rows: [] }
      }
      if (sqlText.includes('FROM factory_tasks t WHERE')) return { rows: [] }
      if (sqlText.includes('FROM issues WHERE id=$1')) {
        return { rows: [{ id: ISSUE_ID, workspaceId: WORKSPACE_ID, ownershipState: 'bound', scopeVersion: 1 }] }
      }
      if (/FROM coordinator_events e\s+WHERE e\.id=\$1/.test(sqlText)) {
        return { rows: [{ id: SOURCE_EVENT_ID, payload: { factoryExecution: answerEnvelope, schedule: { codeReview: true } } }] }
      }
      if (sqlText.startsWith('INSERT INTO factory_tasks')) {
        insertedTask = {
          id: params[0],
          userId: params[1],
          issueId: params[2],
          sourceEventId: params[3],
          route: JSON.parse(String(params[4])),
          stage: params[5],
          status: params[6],
          revision: 1,
          attemptId: params[7],
          candidateId: null,
          reason: params[8],
          botId: params[9],
          scopeVersion: params[10],
          workspaceId: params[11],
        }
        return { rows: [] }
      }
      if (sqlText.includes('SELECT * FROM factory_tasks WHERE id=$1')) {
        return { rows: insertedTask ? [insertedTask] : [] }
      }
      if (sqlText.startsWith('SELECT * FROM factory_attempts WHERE id=$1')) {
        return { rows: insertedAttempt ? [insertedAttempt] : [] }
      }
      if (sqlText.startsWith('UPDATE agent_runs SET "agentDefinition"=$2,prompt=$3')) {
        updatedRunDef = JSON.parse(String(params[1]))
        return { rows: [], rowCount: 1 }
      }
      if (sqlText.startsWith('UPDATE factory_tasks SET') && insertedTask) {
        insertedTask.revision = Number(insertedTask.revision) + 1
        return { rows: [insertedTask], rowCount: 1 }
      }
      if (sqlText.startsWith('UPDATE ')) return { rows: [], rowCount: 1 }
      if (sqlText.includes('FROM factory_events WHERE "taskId"=$1')) return { rows: [] }
      if (sqlText.includes('FROM factory_attempts WHERE "taskId"=$1')) return { rows: insertedAttempt ? [insertedAttempt] : [] }
      if (sqlText.includes('FROM factory_candidates WHERE "taskId"=$1')) return { rows: [] }
      if (sqlText.includes('FROM factory_approvals WHERE "taskId"=$1')) return { rows: [] }
      if (sqlText.includes('FROM factory_merges WHERE "taskId"=$1')) return { rows: [] }
      if (sqlText.includes('FROM factory_deliverable_acceptances')) return { rows: [] }
      if (sqlText.includes('FROM factory_questions WHERE "taskId"=$1')) return { rows: [] }
      if (sqlText.includes('SELECT r.*,a.harness,a.instructions FROM agent_runs r')) {
        return {
          rows: [{
            id: RUN_ID,
            prompt: 'Review PR changes',
            harness: 'codex',
            instructions: '',
            agentDefinition: {
              harness: 'codex',
              prompt: 'Review PR changes',
              repositoryAdmission: { branch: 'mikka/forged-1' },
            },
          }],
        }
      }
      return { rows: [] }
    },
  } as unknown as PoolClient

  const store = createFactoryStore({} as Pool, async () => true, null, {})

  // 1. Escalating a code-review/answer source event to pull_request is rejected BEFORE inserting factory_tasks.
  await assert.rejects(
    () => store.route('owner-1', {
      issueId: ISSUE_ID,
      eventId: ROUTE_EVENT_ID,
      sourceEventId: SOURCE_EVENT_ID,
      needsSpec: true,
      outcome: 'pull_request',
      rationale: 'Attempted escalation',
    }, mockTx),
    error => error instanceof FactoryError && error.code === 'factoryTransition',
  )
  assert.equal(insertedTask, null)

  // 2. Omitting outcome inherits the sealed answer envelope, skips spec, and seals readOnly.
  const routed = await store.route('owner-1', {
    issueId: ISSUE_ID,
    eventId: ROUTE_EVENT_ID,
    sourceEventId: SOURCE_EVENT_ID,
    needsSpec: true,
    rationale: 'Host dispatch',
  }, mockTx)
  assert.equal(routed.task.stage, 'execute')
  assert.equal((routed.task.route as Record<string, unknown>).outcome, 'answer')
  assert.equal((routed.task.route as Record<string, unknown>).readOnly, true)

  // 3. createFactoryDispatch propagates readOnly/allowGitHubWrite into queue context and freeze strips repositoryAdmission.
  let capturedContext: FactoryQueueContext | null = null
  const dispatch = createFactoryDispatch(
    {} as Pool,
    store,
    async (_tx, _uid, _req, _bot, ctx) => {
      capturedContext = ctx
      return { runId: RUN_ID }
    },
    {
      ...defaultFactoryDispatchAdapters,
      configure: { execute: async () => ({ preservePrompt: true }) },
    },
  )
  await dispatch('owner-1', { binding: factoryBinding(routed.task), agentId: AGENT_ID, deviceRepoId: REPO_ID }, mockTx)
  assert.ok(capturedContext)
  assert.equal((capturedContext as FactoryQueueContext).outcome, 'answer')
  assert.equal((capturedContext as FactoryQueueContext).readOnly, true)
  assert.equal((capturedContext as FactoryQueueContext).allowGitHubWrite, false)
  assert.ok(updatedRunDef)
  assert.equal((updatedRunDef as Record<string, unknown>).readOnly, true)
  assert.equal((updatedRunDef as Record<string, unknown>).repositoryAdmission, undefined)
  assert.equal(((updatedRunDef as Record<string, unknown>).factoryExecution as Record<string, unknown>).githubWriteAllowed, false)
})

test('Group Chat turns and delegations converge onto unified Warp Factory envelope', () => {
  for (const action of ['reply', 'clarify', 'observe', 'ignore'] as const) {
    const turn = buildFactoryExecutionEnvelope({
      entrypoint: 'group_chat',
      action,
      requestedOutcome: 'pull_request',
      hasRepository: true,
      taskStatus: 'running',
    })
    assert.equal(turn.outcome, 'answer')
    assert.equal(turn.nextStageAfterExecute, null)
    assert.equal(turn.skipsReviewAndApproval, true)
    assert.equal(turn.githubWriteAllowed, false)
    assert.equal(turn.readOnly, true)
    assert.equal(turn.workStatus, 'working')
  }

  const standalone = buildFactoryExecutionEnvelope({
    entrypoint: 'group_chat',
    action: 'delegate',
    hasRepository: false,
  })
  assert.equal(standalone.outcome, 'deliverable')
  assert.equal(standalone.nextStageAfterExecute, 'review')
  assert.equal(standalone.skipsReviewAndApproval, false)
  assert.equal(standalone.githubWriteAllowed, false)

  const repoDelegated = buildFactoryExecutionEnvelope({
    entrypoint: 'group_chat',
    action: 'delegate',
    hasRepository: true,
  })
  assert.equal(repoDelegated.outcome, 'detect')
  assert.equal(repoDelegated.githubWriteAllowed, true)
  assert.equal(repoDelegated.readOnly, false)
})

test('Automation entrypoints enforce fail-closed answer sealing for read-only and code-review automations', () => {
  for (const taskKind of ['reminder', 'issue_snapshot', 'agent_read'] as const) {
    const env = buildFactoryExecutionEnvelope({
      entrypoint: 'automation',
      taskKind,
      requestedOutcome: 'pull_request',
      hasRepository: true,
    })
    assert.equal(env.outcome, 'answer')
    assert.equal(env.skipsReviewAndApproval, true)
    assert.equal(env.githubWriteAllowed, false)
    assert.equal(env.readOnly, true)
  }

  const reviewAuto = buildFactoryExecutionEnvelope({
    entrypoint: 'automation',
    taskKind: 'dispatch_task',
    codeReview: true,
    requestedOutcome: 'pull_request',
    hasRepository: true,
  })
  assert.equal(reviewAuto.outcome, 'answer')
  assert.equal(reviewAuto.githubWriteAllowed, false)
  assert.equal(reviewAuto.readOnly, true)

  const repoDispatch = buildFactoryExecutionEnvelope({
    entrypoint: 'automation',
    taskKind: 'dispatch_task',
    hasRepository: true,
  })
  assert.equal(repoDispatch.outcome, 'detect')
  assert.equal(repoDispatch.githubWriteAllowed, true)

  const answerDispatch = buildFactoryExecutionEnvelope({
    entrypoint: 'automation',
    taskKind: 'dispatch_task',
    requestedOutcome: 'answer',
    hasRepository: true,
    taskStatus: 'passed',
  })
  assert.equal(answerDispatch.outcome, 'answer')
  assert.equal(answerDispatch.workStatus, 'done')
  assert.equal(answerDispatch.githubWriteAllowed, false)
})

test('Web Subagent entrypoint seals GitHub writes, maps lifecycle states, and createWithReceipt prevents duplicate starts on retry', async () => {
  assert.equal(resolveFactoryOutcome({ entrypoint: 'web_subagent', requestedOutcome: 'pull_request' }), 'answer')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'web_subagent', requestedOutcome: 'detect' }), 'answer')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'web_subagent', requestedOutcome: 'deliverable' }), 'deliverable')
  assert.equal(resolveFactoryOutcome({ entrypoint: 'web_subagent', requestedOutcome: 'forged' as FactoryOutcome }), 'answer')

  const states: Array<[string, string]> = [
    ['queued', 'waiting'],
    ['running', 'working'],
    ['needs_you', 'needs_you'],
    ['done', 'done'],
    ['failed', 'blocked'],
    ['stopped', 'done'],
  ]
  for (const [subagentState, expectedWorkStatus] of states) {
    const env = buildWebSubagentExecutionEnvelope(subagentState)
    assert.equal(env.entrypoint, 'web_subagent')
    assert.equal(env.outcome, 'answer')
    assert.equal(env.githubWriteAllowed, false)
    assert.equal(env.skipsReviewAndApproval, true)
    assert.equal(env.workStatus, expectedWorkStatus, `subagent state ${subagentState} should map to ${expectedWorkStatus}`)
    assert.equal(factoryExecutionEnvelopeSchema.safeParse(env).success, true)
  }

  // SubagentStore.createWithReceipt reports created=true once, created=false on replay, and 409 on payload conflict.
  const rows = new Map<string, Record<string, unknown>>()
  const fakePool = {
    async query(sqlText: string, params: unknown[] = []) {
      if (sqlText.startsWith('SELECT id FROM bots')) return { rows: [{ id: params[0] }] }
      if (sqlText.startsWith('INSERT INTO bot_subagents')) {
        const id = String(params[0])
        if (rows.has(id)) return { rows: [] }
        const row = { id, ownerId: params[1], workspaceId: params[2], botId: params[3], task: params[4], status: 'queued', step: '', needs: null, targetId: null }
        rows.set(id, row)
        return { rows: [row] }
      }
      if (sqlText.startsWith('SELECT * FROM bot_subagents')) {
        const hit = rows.get(String(params[0]))
        return { rows: hit ? [hit] : [] }
      }
      return { rows: [] }
    },
  } as unknown as Pool

  const store = new SubagentStore(fakePool)
  const actor = { userId: 'owner-1', workspaceId: 'ws-1' }
  const first = await store.createWithReceipt(actor, 'bot-1', 'Check status page', 'id-1')
  assert.equal(first.created, true)
  assert.equal(first.row.id, 'id-1')

  const retry = await store.createWithReceipt(actor, 'bot-1', 'Check status page', 'id-1')
  assert.equal(retry.created, false)
  assert.equal(retry.row.id, 'id-1')

  await assert.rejects(
    () => store.createWithReceipt(actor, 'bot-1', 'Different task body', 'id-1'),
    { status: 409 },
  )
})

test('Group message POST honors Stripe Idempotency-Key header deduplication and rejects header/body requestId mismatch with 409', async () => {
  const { handleGroup } = await import('../group-conversations-store')
  const CONV_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const WS_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const storedMessages = new Map<string, Record<string, unknown>>()
  let lastPosition = 0

  const fakePool = {
    async connect() {
      return {
        async query(sqlText: string, params: unknown[] = []) {
          if (sqlText === 'BEGIN' || sqlText === 'COMMIT' || sqlText === 'ROLLBACK') return { rows: [] }
          if (sqlText.includes('FROM conversations WHERE id=$1')) {
            return { rows: [{ id: CONV_ID, workspaceId: WS_ID, kind: 'group', creationPurpose: 'group', createdBy: 'user-1', lastPosition: String(lastPosition) }] }
          }
          if (sqlText.includes('FROM conversation_members')) {
            return { rows: [{ memberType: 'user', memberId: 'user-1', role: 'owner' }] }
          }
          if (sqlText.includes('SELECT * FROM conversation_messages WHERE id=$1')) {
            const hit = storedMessages.get(String(params[0]))
            return { rows: hit ? [hit] : [] }
          }
          if (sqlText.includes('UPDATE conversations SET "lastPosition"')) {
            lastPosition++
            return { rows: [{ position: String(lastPosition) }] }
          }
          if (sqlText.includes('INSERT INTO conversation_messages')) {
            const row = {
              id: String(params[0]),
              conversationId: CONV_ID,
              position: String(params[2]),
              authorType: 'user',
              authorId: 'user-1',
              body: String(params[4]),
              mentions: JSON.parse(String(params[5])),
              replyToId: params[6] ?? null,
            }
            storedMessages.set(row.id, row)
            return { rows: [row] }
          }
          return { rows: [] }
        },
        release() {},
      }
    },
  } as unknown as Pool

  const directory = async () => true
  const first = await handleGroup(fakePool, directory, {
    userId: 'user-1',
    method: 'POST',
    resource: 'messages',
    id: CONV_ID,
    origin: 'https://mikka.test',
    host: 'mikka.test',
    body: JSON.stringify({ body: 'Deploy status?' }),
    idempotencyKey: 'idem-chat-1',
  })
  assert.equal(first.status, 201)
  assert.equal(storedMessages.size, 1)

  // Retry with same Idempotency-Key replays the existing message without creating a duplicate.
  const retry = await handleGroup(fakePool, directory, {
    userId: 'user-1',
    method: 'POST',
    resource: 'messages',
    id: CONV_ID,
    origin: 'https://mikka.test',
    host: 'mikka.test',
    body: JSON.stringify({ body: 'Deploy status?' }),
    idempotencyKey: 'idem-chat-1',
  })
  assert.equal(retry.status, 200)
  assert.equal(storedMessages.size, 1)

  // Header Idempotency-Key conflicting with body requestId fails closed with 409.
  const mismatch = await handleGroup(fakePool, directory, {
    userId: 'user-1',
    method: 'POST',
    resource: 'messages',
    id: CONV_ID,
    origin: 'https://mikka.test',
    host: 'mikka.test',
    body: JSON.stringify({ requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', body: 'Deploy status?' }),
    idempotencyKey: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  })
  assert.equal(mismatch.status, 409)
})

test('Local Factory dispatch suppresses run_publications and preserves replay parity for both answer and deliverable outcomes', () => {
  // Local deliverable (readOnly: false, allowGitHubWrite: false) blocks publication and synthesizes sealed envelope.
  const deliverable = resolveLocalRunSealing({
    definitionReadOnly: false,
    factoryContext: { outcome: 'deliverable', readOnly: false, allowGitHubWrite: false },
  })
  assert.equal(deliverable.readOnly, false)
  assert.equal(deliverable.githubWriteBlocked, true)
  assert.equal(deliverable.sealedEnvelope?.outcome, 'deliverable')
  assert.equal(deliverable.sealedEnvelope?.githubWriteAllowed, false)
  assert.equal(
    localRunSealingMatchesReplay({
      readOnly: deliverable.readOnly,
      githubWriteBlocked: deliverable.githubWriteBlocked,
      priorReadOnly: false,
      priorGitHubWriteAllowed: false,
      priorHasRepositoryAdmission: false,
      sameRun: true,
    }),
    true,
  )
  // Cannot match a prior run that had readOnly=true or a repositoryAdmission branch grant.
  assert.equal(
    localRunSealingMatchesReplay({
      readOnly: deliverable.readOnly,
      githubWriteBlocked: deliverable.githubWriteBlocked,
      priorReadOnly: true,
      priorGitHubWriteAllowed: false,
      priorHasRepositoryAdmission: false,
      sameRun: true,
    }),
    false,
  )
  assert.equal(
    localRunSealingMatchesReplay({
      readOnly: deliverable.readOnly,
      githubWriteBlocked: deliverable.githubWriteBlocked,
      priorReadOnly: false,
      priorGitHubWriteAllowed: false,
      priorHasRepositoryAdmission: true,
      sameRun: true,
    }),
    false,
  )

  // Local answer (context.readOnly=true even when caller omitted definition.readOnly) seals both readOnly and publication.
  const answer = resolveLocalRunSealing({
    definitionReadOnly: false,
    factoryContext: { outcome: 'answer', readOnly: true, allowGitHubWrite: false },
  })
  assert.equal(answer.readOnly, true)
  assert.equal(answer.githubWriteBlocked, true)
  assert.equal(answer.sealedEnvelope?.outcome, 'answer')
  assert.equal(
    localRunSealingMatchesReplay({
      readOnly: answer.readOnly,
      githubWriteBlocked: answer.githubWriteBlocked,
      priorReadOnly: true,
      priorGitHubWriteAllowed: false,
      priorHasRepositoryAdmission: false,
      sameRun: true,
    }),
    true,
  )

  // Writable pull_request delegates to normal publication replay matching (returns null).
  const writable = resolveLocalRunSealing({
    definitionReadOnly: false,
    factoryContext: { outcome: 'pull_request', readOnly: false, allowGitHubWrite: true },
  })
  assert.equal(writable.readOnly, false)
  assert.equal(writable.githubWriteBlocked, false)
  assert.equal(
    localRunSealingMatchesReplay({
      readOnly: writable.readOnly,
      githubWriteBlocked: writable.githubWriteBlocked,
      priorReadOnly: false,
      priorGitHubWriteAllowed: true,
      priorHasRepositoryAdmission: true,
      sameRun: true,
    }),
    null,
  )
})

test('Clarify-stage resolve preserves sealed answer outcome and skips spec even when needsSpec is true', async () => {
  const { routeStage } = await import('./contract')
  assert.equal(
    routeStage({ missingInformation: [], missingPermissions: [], needsSpec: true, outcome: 'answer' }),
    'execute',
  )
  assert.equal(
    routeStage({ missingInformation: [], missingPermissions: [], needsSpec: true, outcome: 'pull_request' }),
    'spec',
  )
})
