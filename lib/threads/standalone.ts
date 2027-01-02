import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { pool } from '@/lib/db'
import { verifiedDelegation } from '@/lib/factory/foreman-decision'
import { freezeDirectInput } from '@/lib/factory/worker-input'
import { admitDirectTurn } from '@/lib/factory/direct-turn-store'
import { agentRuns, devices, runMessages, threads } from '@/lib/db/schema'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { withProjectResourceLease } from '@/lib/project-resources/store'
import { readOwnedBotEnvironment } from '@/lib/tenant-data/bot-ownership'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { threadModelChoice } from '@/lib/thread-model-choice'
import { StandaloneMachineBusy, type StandaloneAdmission } from './standalone-input'

type Run = typeof agentRuns.$inferSelect

export async function enqueueThreadWorker(client: PoolClient, input: StandaloneAdmission & { workerBrief?: string; scheduleEvidence?: string; branchContext?: string; referencedFilesContext?: string }, dispatchKey: string, fingerprint: string,
  foremanAttemptId?: string) {
  if (!input.sourceRun && !foremanAttemptId) throw new ActionFailureError('threadCannotContinue')
  const {rows:[proof]}=await client.query(`SELECT a.output->'delegation' AS delegation,
      f.attempt_id AS submission, f.settings->'workerModel' AS choice, f.settings ? 'automation' AS automated
    FROM factory_tasks ft JOIN factory_attempts a ON ft."attemptId"=a.id AND a."taskId"=ft.id
    LEFT JOIN factory_thread_turns f ON f.attempt_id=a.id AND f.thread_id=ft."threadId" AND f.owner_id=ft."userId"
      AND f.workspace_id=ft."workspaceId" AND f.bot_id=ft."botId" AND f.request_hash=$7 AND f.outcome IS NULL
    WHERE ft."threadId"=$1 AND ft."workspaceId"=$2 AND ft."userId"=$3 AND ft."botId"=$4 AND ft."issueId" IS NULL
      AND (($5::uuid IS NOT NULL AND a.id=$5 AND a.output->>'foremanOutcome'='execution'
        AND a.status='passed' AND ft.status='passed' AND a."runId" IS NULL AND ft.reason='foreman')
        OR ($5 IS NULL AND a."runId"=$6 AND a.stage='execute' AND ft.reason='direct_turn'))
    FOR UPDATE OF ft,a`, [input.threadId,input.workspaceId,input.userId,input.botId,foremanAttemptId??null,input.sourceRun?.id??null,fingerprint])
  const decision = proof && verifiedDelegation(proof.delegation)
  if (decision?.stage !== 'execute') throw new ActionFailureError('threadCannotContinue')
  const queue = input.machine.kind === 'cloud'
    ? (await import('./queue-cloud')).queueStandaloneCloud
    : (await import('./queue-device')).queueStandaloneDevice
  // A stopped turn needs new execution authority, not a new default account.
  // A switch must come from this exact owner's pending Foreman submission.
  let selection: StandaloneAdmission['selection']
  if (foremanAttemptId) {
    const { selectThreadWorker, selectThreadAccount } = await import('./worker-selection')
    if (input.sourceRun) {
      if (!proof.submission || decision.continuation?.runId !== input.sourceRun.id ||
          decision.continuation.issueId || decision.continuation.stage !== 'execute')
        throw new ActionFailureError('threadCannotContinue')
      if (proof.choice != null)
        selection = await selectThreadAccount(client, input, threadModelChoice.parse(proof.choice))
    } else {
      if (proof.choice != null || decision.resumedVia) throw new ActionFailureError('threadCannotContinue')
      selection = await selectThreadWorker(client, input, decision.stage)
    }
  }
  const { runId } = await queue(client, { ...input, foremanAttemptId, selection, readOnly: input.readOnly || decision.outcome === 'answer' })
  const [saved] = await drizzle(client).update(agentRuns).set({
    dispatchKey, dispatchFingerprint: fingerprint, continuesRunId: input.sourceRun?.id ?? null,
  }).where(and(
    eq(agentRuns.id, runId), eq(agentRuns.userId, input.userId), eq(agentRuns.workspaceId, input.workspaceId),
    eq(agentRuns.threadId, input.threadId), isNull(agentRuns.issueId),
    eq(agentRuns.botId, input.botId),
    eq(agentRuns.status, 'queued'), eq(agentRuns.kind, 'implement'),
  )).returning({ id: agentRuns.id, prompt: agentRuns.prompt, agentDefinition: agentRuns.agentDefinition })
  if (!saved) throw new ActionFailureError('runInvalid')
  await admitDirectTurn(client, runId, input.userId, input.workspaceId, foremanAttemptId)
  await freezeDirectInput(client, input.userId, input.workspaceId, saved, input.workerBrief, input.scheduleEvidence, proof.automated ? undefined : input.message, input.branchContext, input.referencedFilesContext)
  return runId
}

export async function wakeThreadExecution(userId: string, workspaceId: string, runId: string, deviceId: string | null,
  mode: 'standalonePending' | 'factoryPending' = 'standalonePending') {
  if (deviceId) notifyDeviceWork(deviceId)
  // The Factory queues already register their live updates on commit.
  if (mode === 'standalonePending') {
    await runListChanged(pool, runId)
    await runChanged(pool, runId)
  }
  if (deviceId) return
  const { startThreadMachine } = await import('@/lib/run-leases')
  await startThreadMachine({ userId, workspaceId }, runId, true, mode)
}

export async function continueStandaloneThread(previous: Run, text: string, eventId: string = randomUUID(),
  afterRun = false) {
  const { userId, workspaceId, threadId, botId } = previous
  if (!workspaceId || !threadId || !botId) throw new ActionFailureError('threadCannotContinue')
  const result = await withProjectResourceLease(userId, workspaceId, () => writeTransaction(pool, async client => {
    const tx = drizzle(client)
    // Lock bots FOR SHARE before threads FOR UPDATE to match deleteOwnedBot lock order.
    const boundBot = await readOwnedBotEnvironment(client, { ownerId: userId, workspaceId }, botId, 'share')
    if (!boundBot?.environmentId) throw new ActionFailureError('threadCannotContinue')
    const { environmentId } = boundBot
    const [thread] = await tx.select().from(threads).where(and(
      eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId),
      eq(threads.kind, 'work'), eq(threads.botId, botId), eq(threads.environmentId, environmentId),
      isNull(threads.issueId), isNull(threads.archivedAt),
    )).for('update')
    if (!thread) throw new ActionFailureError('threadCannotContinue')
    const chain = await readOwnedThread(client, { ownerId: userId, workspaceId, runId: threadId })
    if (chain?.latestRunId !== previous.id) throw new ActionFailureError('threadReplaced')
    const [current] = await tx.select({ run: agentRuns, kind: devices.kind }).from(agentRuns)
      .innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, userId), eq(devices.enabled, true)))
      .where(and(eq(agentRuns.id, previous.id), eq(agentRuns.threadId, threadId), eq(agentRuns.userId, userId),
        eq(agentRuns.workspaceId, workspaceId), isNull(agentRuns.deletedAt), isNull(agentRuns.issueId),
        eq(agentRuns.botId, botId)))
      .for('update', { of: agentRuns })
    if (!current || !current.run.deviceId || UNFINISHED_RUN_STATUSES.some(status => status === current.run.status))
      throw new ActionFailureError('threadCannotContinue')
    const [root] = await tx.select({ key: agentRuns.dispatchKey }).from(agentRuns)
      .where(and(eq(agentRuns.id, chain.rootRunId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
        eq(agentRuns.threadId, threadId), isNull(agentRuns.deletedAt))).for('share')
    if (!root?.key?.startsWith('standalone:')) throw new ActionFailureError('threadCannotContinue')
    const cloud = current.kind === 'cloud'
    if (afterRun) {
      if (current.run.status !== 'succeeded' || current.run.stopRequestedAt) throw new ActionFailureError('threadDeliveryUnavailable')
      // A lifecycle observation can complete after the wake's preflight.
      // Hold the machine through admission so its phase cannot change again.
      if (cloud) {
        const { rows: [machine] } = await client.query(`SELECT "workerLeaseId" IS NOT NULL OR "workerLeaseUntil">now()
          OR state='starting' OR (state='running' AND lifecycle->>'phase' IN ('pause_failed','needs_reconciliation','provisioning')) AS busy
          FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
            AND "issueId" IS NULL AND state<>'ended' FOR UPDATE`, [previous.id, userId, workspaceId])
        if (machine?.busy) throw new StandaloneMachineBusy()
      }
    }
    const key = `thread:${previous.id}:${eventId}`
    const runId = await enqueueThreadWorker(client, {
      userId, workspaceId, threadId, botId, message: text, sourceRun: current.run, environmentId,
      machine: cloud ? { kind: 'cloud' } : { kind: 'device', deviceId: current.run.deviceId, agentId: current.run.agentId },
    }, key, createHash('sha256').update(text).digest('hex'))
    await tx.insert(runMessages).values({ id: eventId, runId, userId, text, origin: 'owner', mailboxWakeDepth: -1, deliveredAt: new Date() })
    // The claim, successor and display row commit together. Losing or
    // replacing the claim rolls back the new turn before any device wake.
    if (afterRun) {
      const confirmed = await client.query(`UPDATE thread_queued_messages q SET status='sent',"sentRunId"=$1
        FROM coordinator_events e WHERE e.id=$2 AND e."userId"=$3 AND e.payload#>>'{threadSubmission,requestId}'=q.id::text
          AND q."userId"=$3 AND q."workspaceId"=$4 AND q."rootRunId"=$5 AND q."claimRunId"=$6
          AND q.status='delivering' AND q."claimMode"='afterRun' AND q."systemEvent" IS NULL RETURNING q.text`,
      [runId, eventId, userId, workspaceId, chain.rootRunId, previous.id])
      // Draft edits preserve whitespace. Compare with the same normalization as sendThreadMessage.
      if (confirmed.rows[0]?.text.trim() !== text) throw new ActionFailureError('threadDeliveryUnavailable')
    }
    return { deviceId: cloud ? null : current.run.deviceId, runId }
  }))
  await wakeThreadExecution(userId, workspaceId, result.runId, result.deviceId)
  return { runId: result.runId, continued: true }
}
