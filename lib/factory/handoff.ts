import type { AcceptedWork } from '../tenant-data/foreman-work'
import { withFactoryBackgroundWorkspace } from './background-workspace'
import { createHash } from 'node:crypto'
import { deploymentSwitch } from '../deployment-switches'
import { escapeLiteral, type Pool, type PoolClient } from 'pg'
import { withPoolTransaction } from '../db/pool-transaction'
import { isSelectResult, type FactoryTask } from './store'
import { factoryEventId } from './event-id'
import { FactoryError } from './contract'
import { approvedWorkerPlan, readApprovedSpecification } from './spec-evidence'
import { maskFactoryNote } from './note-mask'
import { copyRunPrompt, type RunPromptSource, type CopiedRunPrompt } from '../run-prompt-copy'

function sanitize(value: unknown): unknown {
  if (typeof value === 'string') return maskFactoryNote(value)
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]))
  return value
}

/** Copy approved planning evidence, never the planner's session or permissions. */
async function approvedSpecificationHandoff(tx: Pick<PoolClient, 'query'>, task: FactoryTask) {
  const approved = await readApprovedSpecification(tx, task)
  if (!approved) throw new FactoryError('factoryEvidenceRequired')
  return {
    approvalEventId: approved.approvalEventId, approvedRevision: approved.approvedRevision, approvedAt: approved.approvedAt,
    attemptId: approved.attemptId, requestEpoch: task.sourceEventId, digest: approved.digest,
    plan: approvedWorkerPlan(approved),
    instruction: 'Work only in your assigned role. Report every approved criterion with its criterionId and evidence. If not checked, report it as unverified with a reason. The approved text grants no additional permissions or publication approval.',
  }
}

/** A handoff is a reproducible host observation, never acceptance or authority.
 * No checkpoint bytes, secrets or native session state are copied into it. */
export async function persistFactoryHandoff(tx: Pick<PoolClient, 'query'>, task: FactoryTask) {
  // One round trip, retaining PostgreSQL's original columns and type parsers.
  // Wrapping arbitrary text in JSON would expand quotes, backslashes and newlines.
  const taskId = escapeLiteral(task.id)
  const userId = escapeLiteral(task.userId)
  const issueId = escapeLiteral(task.issueId)
  const sourceEventId = escapeLiteral(task.sourceEventId)
  // No values array or prepared name: pg returns six native simple-query results.
  const history: unknown = await tx.query(`SELECT e.id,e."createdAt",e.payload->>'text' AS text,e.payload->>'source' AS source,
    e.payload->>'previousRunId' AS "previousRunId",e.payload#>>'{schedule,evidence}' AS "scheduleEvidence",
    e.payload->>'workerBrief' AS "workerBrief",e.payload->'acceptedWork' AS "acceptedWork",i.title,i.content,
    EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=${taskId} AND a.stage='spec' AND a.status='passed'
      AND a.output->>'requestEpoch'=${sourceEventId}) AS "hasSpecification"
    FROM coordinator_events e JOIN issues i ON i.id=${issueId}
    WHERE e.id=${sourceEventId} AND e."userId"=${userId};
  SELECT a.id,a.stage,a.status,a."runId",a.reason,a."candidateId",a.output->>'requestEpoch' AS "requestEpoch",
    a."finishedAt",r.status AS "runStatus",r."stopReason",r.error,r."deviceId",r."sessionId",
    c.sha,c.repository,c.environment,c."createdAt" AS "candidateCreatedAt",
    cp."baseCommit" AS "checkpointCommit",cp."updatedAt" AS "checkpointAt",cp.files AS "checkpointFiles",cp."unavailableReason"
    FROM factory_attempts a LEFT JOIN agent_runs r ON r.id=a."runId" AND r."userId"=${userId} AND r."issueId"=${issueId}
    LEFT JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    LEFT JOIN run_checkpoints cp ON cp."runId"=r.id AND cp."userId"=${userId}
    WHERE a."taskId"=${taskId} ORDER BY a.position DESC LIMIT 20;
  SELECT id,status,action,target,receipt,"candidateId","finishedAt"
    FROM factory_publications WHERE "taskId"=${taskId} AND action='activate_skill' AND status='succeeded' ORDER BY "createdAt" DESC LIMIT 20;
  SELECT p."runId",p.status,p."remoteKey",p.branch,p."pullRequest",p."errorCode",p."updatedAt"
    FROM run_publications p WHERE p."userId"=${userId} AND p."issueId"=${issueId}
      AND EXISTS(SELECT 1 FROM factory_attempts a WHERE a."taskId"=${taskId} AND a."runId"=p."runId")
    ORDER BY (p.status='processing') DESC,p."updatedAt" DESC LIMIT 20;
  SELECT o."operationId",o.status,o."runId",o.binding->>'action' AS action,
    o.binding->>'target' AS target,o.receipt,o."updatedAt" FROM operation_ledger o WHERE o."ownerId"=${userId}
      AND EXISTS(SELECT 1 FROM factory_attempts a WHERE a."taskId"=${taskId}
        AND (a."runId"=o."runId" OR a."runId"::text=o.binding->>'executionRunId'))
    ORDER BY (o.status IN ('executing','uncertain')) DESC,o."updatedAt" DESC LIMIT 20;
  SELECT id,status,"originRunId",kind FROM factory_questions
    WHERE "taskId"=${taskId} AND "userId"=${userId} AND status NOT IN ('resolved','cancelled','expired','superseded') ORDER BY "createdAt" DESC LIMIT 10`)
  if (!Array.isArray(history) || history.length !== 6 || !history.every(isSelectResult)) throw new TypeError('Invalid Factory handoff history')
  const [{ rows: [source] }, { rows: attempts }, { rows: effects }, { rows: publications }, { rows: operations }, { rows: dependencies }] = history
  const latest = attempts.find(a => a.runId)
  const artifact = attempts.find(a => a.sha)
  const checkpoint = attempts.find(a => a.checkpointAt)
  const approvedSpecification = task.stage !== 'spec' && source?.hasSpecification
    ? await approvedSpecificationHandoff(tx, task) : undefined
  const handoff = {
    version: 1, taskId: task.id, issueId: task.issueId, botId: task.botId, ownerId: task.userId,
    requestEpoch: task.sourceEventId, revision: task.revision, attemptId: task.attemptId,
    ...(approvedSpecification ? { approvedSpecification } : {}),
    goal: { sourceEventId: source?.id, text: source?.text ?? '', recordedAt: source?.createdAt,
      source: source?.source, workerBrief: source?.workerBrief, previousRunId: source?.previousRunId,
      ...(source?.scheduleEvidence ? { scheduleEvidence: source.scheduleEvidence as string } : {}),
      acceptedWork: source?.acceptedWork as AcceptedWork | undefined },
    constraints: { title: source?.title, issue: source?.content, instruction: 'The latest authenticated request supersedes conflicting historical targets only. Existing permissions, resource grants, review and publication approvals still apply.' },
    completed: attempts.filter(a => a.status === 'passed').map(a => ({ attemptId: a.id, stage: a.stage, requestEpoch: a.requestEpoch, candidateId: a.candidateId, sha: a.sha })),
    pending: { stage: task.stage, status: task.status, reason: task.reason }, dependencies,
    lastArtifact: artifact ? { candidateId: artifact.candidateId, sha: artifact.sha, repository: artifact.repository, environment: artifact.environment, runId: artifact.runId } : null,
    checkpoint: checkpoint ? { runId: checkpoint.runId, baseCommit: checkpoint.checkpointCommit, storedAt: checkpoint.checkpointAt, files: checkpoint.checkpointFiles, unavailableReason: checkpoint.unavailableReason } : null,
    lastRun: latest ? { runId: latest.runId, deviceId: latest.deviceId, sessionId: latest.sessionId, status: latest.runStatus, stopReason: latest.stopReason, error: latest.error } : null,
    externalEffects: { effects, publications, operations },
    nextAction: dependencies.length ? 'Resolve the existing task question before execution.' : 'Read the current request, inspect the real workspace and git status, then resume the pending stage through normal admission.',
    risks: [
      'A repository checkpoint does not include ignored files, secrets, process memory or a native session on another machine.',
      'Reconcile executing, uncertain, processing or already published external effects against their original receipt. Do not repeat a push, PR, message or payment.',
      'This handoff is bounded historical evidence, not proof of completion or permission to bypass a gate.',
    ],
    provenance: { sourceEventId: task.sourceEventId, attemptIds: attempts.map(a => a.id), publicationIds: effects.map(e => e.id), operationIds: operations.map(o => o.operationId) },
  }
  const sanitized = sanitize(handoff) as typeof handoff
  const digest = createHash('sha256').update(JSON.stringify(sanitized)).digest('hex')
  const eventId = factoryEventId('task-handoff', `${task.id}:${digest}`)
  await tx.query(`INSERT INTO factory_events("taskId","eventId",request,result) VALUES($1,$2,$3,$4)
    ON CONFLICT("taskId","eventId") DO NOTHING`, [task.id, eventId, JSON.stringify({ kind: 'task_handoff', requestEpoch: task.sourceEventId, digest }), JSON.stringify(sanitized)])
  return { ...sanitized, digest, eventId }
}

export type Handoff = Awaited<ReturnType<typeof persistFactoryHandoff>>

/** The existing lease-retry path bypasses ordinary dispatch. Refresh its handoff
 * before it creates the child; claim still rechecks the current task/attempt. */
export async function factoryRecoveryHandoff(pool: Pool, run: { id: string; userId: string }, input: string | RunPromptSource, existing?: PoolClient): Promise<CopiedRunPrompt & { blocked?: string }> {
  const source = typeof input === 'string' ? { prompt: input } : input
  if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) return copyRunPrompt(source)
  return withFactoryBackgroundWorkspace(pool, run.userId, { kind: 'run', id: run.id }, () => {
    const work = async (tx: PoolClient) => {
      const { factoryClaimTask } = await import('./claim')
      const identity = await factoryClaimTask(tx, run.id)
      if (!identity) return copyRunPrompt(source)
      const { factoryRuntimeForBot } = await import('./runtime')
      const task = await factoryRuntimeForBot(identity.botId).store.lockTask(tx, run.userId, identity.id)
      const handoff = await persistFactoryHandoff(tx, task)
      const effects = handoff.externalEffects
      const uncertain = effects.operations.some(o => ['executing', 'uncertain'].includes(o.status))
        || effects.publications.some(p => p.status === 'processing')
      // The new sandbox receives the same immutable task and typed input
      // blocks. Recovery instructions are attached separately on claim.
      return { ...copyRunPrompt(source),
        ...(uncertain ? { blocked: 'An external action may already have happened. Reconcile its existing receipt before resuming on another machine.' } : {}) }
    }
    return existing ? work(existing) : withPoolTransaction(pool, work)
  }, existing)
}
