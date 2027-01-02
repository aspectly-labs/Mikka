import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from '@/lib/db/schema'
import { withPoolTransaction } from '@/lib/db/pool-transaction'
import { z } from 'zod'
import { skillAssignmentReceiptSchema } from '@mikka/protocol/skill'
import { BASELINE_ARTIFACT, BASELINE_MARKDOWN } from './builtin-skill'
import { digest, ImprovementError } from './contract'
import { currentSkillEligibility, lockSkillScope, resolveSkillVersion, type SkillEvaluationAuthorization } from './registry'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(db: Pick<Pool | PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return db.query<T>(text, params)
}

type Authorize = (userId: string, issueId: string, tx: PoolClient) => Promise<boolean>
type EvaluationPurpose = { purpose: 'evaluation'; evaluationId: string }
type ActivePurpose = { purpose: 'active'; evaluationId: null }
interface AssignmentDeps {
  pool: Pool
  authorize: Authorize
  authorizeEvaluation?: SkillEvaluationAuthorization
}
type AssignmentRunRow = {
  id: string; issueId: string; agentId: string; deviceRepoId: string; deviceId: string; botId: string | null
  status: string; startedAt: Date | null; leaseExpiresAt: Date | null; stopRequestedAt: Date | null; sessionId: string | null
  agentDeviceId: string; agentHarness: string; deviceKind: string
  agentDefinition: { harness?: string } | null
  questionContinuation: { requireSessionResume?: boolean; originRunId: string; originSessionId: string; questionId: string } | null
}

async function loadOwnedAssignmentRun(deps: AssignmentDeps, tx: PoolClient, userId: string, runId: string, lockRun = false) {
  if (!z.uuid().safeParse(runId).success) throw new ImprovementError('notFound')
  const { rows: [source] } = await querySql<{ issueId: string | null; deviceRepoId: string | null }>(tx,
    sql`SELECT "issueId","deviceRepoId" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId}`)
  if (!source?.issueId || !source.deviceRepoId) throw new ImprovementError('notFound')
  await querySql(tx, sql`SELECT id FROM ${issues} WHERE id=${source.issueId} FOR SHARE`)
  if (!await deps.authorize(userId, source.issueId, tx)) throw new ImprovementError('notFound')
  await lockSkillScope(tx, userId, source.issueId, source.deviceRepoId)
  const lockClause = lockRun ? sql.raw('FOR UPDATE OF r FOR SHARE OF a,repo,d') : sql.raw('FOR SHARE OF r,a,repo,d')
  const { rows: [run] } = await querySql<AssignmentRunRow>(tx, sql`SELECT r.*,a."deviceId" AS "agentDeviceId",a.harness AS "agentHarness",d.kind AS "deviceKind" FROM ${agentRuns} r
    JOIN agents a ON a.id=r."agentId" AND a."userId"=${userId}
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=${userId} AND repo."deviceId"=r."deviceId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=${userId} AND d.enabled=true
    WHERE r.id=${runId} AND r."userId"=${userId} ${lockClause}`)
  if (!run?.issueId || run.issueId !== source.issueId || run.deviceRepoId !== source.deviceRepoId) throw new ImprovementError('notFound')
  // Same-device ownership also covers queue-time configuration before the
  // host provisions a task machine; cloud claim separately requires placement.
  if (run.agentDeviceId !== run.deviceId) {
    // A cloud worker claims its task device, while the frozen Agent remains
    // the subscription consumer. Historical placement survives a Bot runtime
    // rebuild and a same-machine continuation ending the origin machine row.
    if (run.deviceKind !== 'cloud' || !['codex', 'claude_code'].includes(run.agentHarness) ||
      (run.agentDefinition?.harness ?? run.agentHarness) !== run.agentHarness) throw new ImprovementError('notFound')
    // Lock the run above before its placement, matching cloud claim/transfer.
    const placement = await tx.query(`SELECT 1 FROM computer_run_bindings b
      JOIN thread_machines m ON m."runId"=b."runId" AND m."ownerId"=b."ownerId"
        AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
      WHERE b."runId"=$1 AND b."ownerId"=$2 AND m."issueId"=$3
        AND m."repoId"=$4 AND m."deviceId"=$5 AND ($6::uuid IS NULL OR b."botId"=$6)
      FOR SHARE OF b,m`, [runId, userId, run.issueId, run.deviceRepoId, run.deviceId, run.botId])
    if (!placement.rowCount) throw new ImprovementError('notFound')
  }
  if (run.stopRequestedAt || run.status === 'cancelled') throw new ImprovementError('runUnavailable')
  return run
}

type OwnedAssignmentRun = Awaited<ReturnType<typeof loadOwnedAssignmentRun>>

async function ensureBaselineSkillVersion(tx: PoolClient) {
  await tx.query('INSERT INTO improvement_skill_versions(id,artifact,markdown) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [BASELINE_ARTIFACT.versionId, JSON.stringify(BASELINE_ARTIFACT), BASELINE_MARKDOWN])
  const { rows: [row] } = await tx.query('SELECT * FROM improvement_skill_versions WHERE id=$1', [BASELINE_ARTIFACT.versionId])
  if (!row || digest(row.artifact) !== digest(BASELINE_ARTIFACT) || row.markdown !== BASELINE_MARKDOWN)
    throw new ImprovementError('configurationDrift')
}

async function resolveSelectedSkill(deps: AssignmentDeps, tx: PoolClient, userId: string, run: OwnedAssignmentRun, selection: Record<string, string>) {
  if (selection.userId !== userId || selection.issueId !== run.issueId || selection.agentId !== run.agentId ||
    selection.repoId !== run.deviceRepoId || selection.deviceId !== run.deviceId || selection.runId !== run.id)
    throw new ImprovementError('sourceMismatch')
  if (selection.versionId === BASELINE_ARTIFACT.versionId) await ensureBaselineSkillVersion(tx)
  const version = await resolveSkillVersion(tx, userId, run, selection.versionId)
  await currentSkillEligibility(tx, userId, run, version.artifact, deps.authorizeEvaluation)
  return version
}

async function persistSkillSelection(
  deps: AssignmentDeps,
  tx: PoolClient,
  userId: string,
  run: OwnedAssignmentRun,
  versionId: string,
  purpose?: EvaluationPurpose | ActivePurpose,
) {
  const { rows: [prior] } = await tx.query('SELECT * FROM improvement_skill_selections WHERE "runId"=$1', [run.id])
  if (!prior && (run.status !== 'queued' || run.startedAt)) throw new ImprovementError('runUnavailable')
  if (versionId === BASELINE_ARTIFACT.versionId) await ensureBaselineSkillVersion(tx)
  const version = await resolveSkillVersion(tx, userId, run, versionId)
  if (purpose?.purpose === 'evaluation' && (!z.uuid().safeParse(purpose.evaluationId).success || !deps.authorizeEvaluation ||
    !await deps.authorizeEvaluation(tx, userId, run, purpose.evaluationId, version.artifact))) throw new ImprovementError('sourceRequired')
  if (purpose) {
    await tx.query(`INSERT INTO improvement_skill_run_purposes("runId","userId","versionId",purpose,"evaluationId")
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [run.id, userId, versionId, purpose.purpose, purpose.evaluationId])
    const { rows: [stored] } = await tx.query('SELECT * FROM improvement_skill_run_purposes WHERE "runId"=$1', [run.id])
    if (!stored || stored.userId !== userId || stored.versionId !== versionId || stored.purpose !== purpose.purpose ||
      stored.evaluationId !== purpose.evaluationId) throw new ImprovementError('conflict')
  }
  await currentSkillEligibility(tx, userId, run, version.artifact, deps.authorizeEvaluation)
  await tx.query(`INSERT INTO improvement_skill_selections("runId","userId","issueId","agentId","repoId","deviceId","versionId")
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [run.id, userId, run.issueId, run.agentId, run.deviceRepoId, run.deviceId, versionId])
  const { rows: [selection] } = await tx.query('SELECT * FROM improvement_skill_selections WHERE "runId"=$1', [run.id])
  if (!selection || selection.versionId !== versionId) throw new ImprovementError('conflict')
  await resolveSelectedSkill(deps, tx, userId, run, selection)
  return { runId: run.id as string, artifact: version.artifact, status: 'selection_persisted' as const }
}

async function continueQuestionAssignment(deps: AssignmentDeps, userId: string, runId: string, tx: PoolClient) {
  const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
  if (run.status !== 'queued' || run.startedAt) throw new ImprovementError('runUnavailable')
  let child = run
  let taskId: string | undefined
  const visited = new Set<string>([runId])
  for (let depth = 0; depth < 10; depth++) {
    const link = child.questionContinuation
    if (!link || link.requireSessionResume !== true || !z.uuid().safeParse(link.originRunId).success ||
      visited.has(link.originRunId)) throw new ImprovementError('sourceMismatch')
    const { rows: [question] } = await tx.query(`SELECT "taskId" FROM factory_questions
      WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 AND "originRunId"=$4
      AND "originSessionId"=$5 AND "continuationRunId"=$6`,
      [link.questionId, userId, run.issueId, link.originRunId, link.originSessionId, child.id])
    if (!question || (taskId && taskId !== question.taskId)) throw new ImprovementError('sourceMismatch')
    taskId = question.taskId
    const origin = await loadOwnedAssignmentRun(deps, tx, userId, link.originRunId)
    if (origin.status !== 'stopped' || !origin.sessionId || origin.sessionId !== link.originSessionId ||
      (child.sessionId && child.sessionId !== origin.sessionId) || origin.issueId !== run.issueId ||
      origin.agentId !== run.agentId || origin.deviceRepoId !== run.deviceRepoId || origin.deviceId !== run.deviceId)
      throw new ImprovementError('sourceMismatch')
    const { rows: [selection] } = await tx.query('SELECT * FROM improvement_skill_selections WHERE "runId"=$1', [origin.id])
    if (selection) {
      await resolveSelectedSkill(deps, tx, userId, origin, selection)
      const { rows: [purpose] } = await tx.query('SELECT * FROM improvement_skill_run_purposes WHERE "runId"=$1', [origin.id])
      // Benchmark arms bind a fixed run; an answer cannot authorize a replacement arm.
      if (purpose && (purpose.purpose !== 'active' || purpose.evaluationId !== null || purpose.userId !== userId ||
        purpose.versionId !== selection.versionId)) throw new ImprovementError('sourceRequired')
      await persistSkillSelection(deps, tx, userId, run, selection.versionId, purpose ? { purpose: 'active', evaluationId: null } : undefined)
      return
    }
    if (!origin.questionContinuation) return
    visited.add(origin.id)
    child = origin
  }
  throw new ImprovementError('sourceRequired')
}

async function preflightAssignment(deps: AssignmentDeps, userId: string, runId: string, supportsArtifacts: boolean, supportsTeam = false) {
  const { rows: [selection] } = await deps.pool.query('SELECT * FROM improvement_skill_selections WHERE "runId"=$1', [runId])
  if (!selection) {
    const { rows: [ancestor] } = await querySql(deps.pool, sql`WITH RECURSIVE lineage AS (
      SELECT id,"retryOf","questionContinuation","userId",0 AS depth FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId}
      UNION ALL SELECT r.id,r."retryOf",r."questionContinuation",r."userId",l.depth+1 FROM ${agentRuns} r JOIN lineage l
        ON r.id::text IN (l."retryOf"::text,l."questionContinuation"->>'originRunId') WHERE r."userId"=${userId} AND l.depth<10
    ) SELECT 1 FROM lineage l LEFT JOIN improvement_skill_selections s ON s."runId"=l.id AND s."userId"=${userId}
      WHERE s."runId" IS NOT NULL OR l.depth=10 LIMIT 1`)
    if (ancestor) throw new ImprovementError('sourceRequired')
    return
  }
  if (selection.userId !== userId) throw new ImprovementError('notFound')
  if (!supportsArtifacts) throw new ImprovementError('workerCapabilityRequired')
  return withPoolTransaction(deps.pool, async tx => {
    const version = await resolveSelectedSkill(deps, tx, userId, await loadOwnedAssignmentRun(deps, tx, userId, runId), selection)
    if (version.artifact.registryId === 'mikka-team' && !supportsTeam) throw new ImprovementError('workerCapabilityRequired')
    return version
  })
}

async function recordAssignmentClaim(
  deps: AssignmentDeps,
  userId: string,
  deviceId: string,
  runId: string,
  leaseExpiresAt: string,
  supportsArtifacts: boolean,
  supportsTeam = false,
) {
  const prepared = await preflightAssignment(deps, userId, runId, supportsArtifacts, supportsTeam)
  const teamGuard = prepared?.artifact.registryId === 'mikka-team'
    ? (await import('./team-skills')).teamSkillMembershipGuard(userId, prepared.artifact.versionId) : undefined
  const claim = async (tx: PoolClient) => {
    const { rows: [selection] } = await tx.query('SELECT * FROM improvement_skill_selections WHERE "runId"=$1', [runId])
    if (!selection) return {}
    if (!supportsArtifacts) throw new ImprovementError('workerCapabilityRequired')
    const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
    if (run.status !== 'preparing' || run.deviceId !== deviceId || !run.startedAt || !run.leaseExpiresAt ||
      run.leaseExpiresAt.getTime() !== new Date(leaseExpiresAt).getTime() || run.leaseExpiresAt.getTime() <= Date.now())
      throw new ImprovementError('runUnavailable')
    const version = await resolveSelectedSkill(deps, tx, userId, run, selection)
    const receipt = skillAssignmentReceiptSchema.parse({
      id: randomUUID(), runId, issueId: run.issueId,
      agentId: run.agentId, repoId: run.deviceRepoId, deviceId, leaseExpiresAt,
      assignedAt: new Date().toISOString(), artifact: version.artifact,
    })
    await tx.query('INSERT INTO improvement_skill_receipts(id,"runId","userId",receipt) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [receipt.id, runId, userId, JSON.stringify(receipt)])
    const { rows: [stored] } = await tx.query('SELECT * FROM improvement_skill_receipts WHERE "runId"=$1', [runId])
    const parsed = skillAssignmentReceiptSchema.parse(stored.receipt)
    if (stored.userId !== userId || parsed.runId !== runId || parsed.issueId !== run.issueId || parsed.agentId !== run.agentId ||
      parsed.repoId !== run.deviceRepoId || parsed.deviceId !== deviceId || parsed.leaseExpiresAt !== leaseExpiresAt ||
      digest(parsed.artifact) !== digest(version.artifact)) throw new ImprovementError('conflict')
    return { skills: [version.skill], skillReceipt: parsed }
  }
  return teamGuard ? writeTransaction(deps.pool, claim, { guard: teamGuard }) : withPoolTransaction(deps.pool, claim)
}

async function lockQuestionAssignment(deps: AssignmentDeps, userId: string, issueId: string, runId: string, tx: PoolClient) {
  const { rows: [source] } = await querySql<{ repoPath: string }>(tx, sql`SELECT repo."repoPath" FROM ${agentRuns} r
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${userId} AND r."issueId"=${issueId} FOR SHARE OF repo`)
  if (!source) throw new ImprovementError('sourceMismatch')
  // Admission and continuations use the same repository -> issue order: the
  // person's repository installation row, then the issue.
  // The host acquires CLI policy before any source run/worker lock.
  await tx.query('SELECT 1 FROM github_repository_installations WHERE "userId"=$1 AND "remoteKey"=$2 FOR SHARE', [userId, source.repoPath])
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [JSON.stringify(['dispatch-issue', userId, issueId])])
  const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
  if (run.issueId !== issueId) throw new ImprovementError('sourceMismatch')
}

async function revalidateAssignment(deps: AssignmentDeps, userId: string, runId: string, receiptId: string, supportsArtifacts: boolean, supportsTeam = false) {
  if (!supportsArtifacts) throw new ImprovementError('workerCapabilityRequired')
  return withPoolTransaction(deps.pool, async tx => {
    const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
    if (!['preparing', 'running', 'waiting_input', 'finishing'].includes(run.status) || !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now())
      throw new ImprovementError('runUnavailable')
    const source = await assignedSkillForRun(tx, userId, run)
    if (source.skillUsage === 'assigned' && source.skillArtifact.registryId === 'mikka-team' && !supportsTeam) throw new ImprovementError('workerCapabilityRequired')
    if (source.skillUsage !== 'assigned' || source.skillReceipt.id !== receiptId) throw new ImprovementError('sourceMismatch')
    await currentSkillEligibility(tx, userId, run, source.skillArtifact, deps.authorizeEvaluation)
    return { skillReceipt: source.skillReceipt, leaseExpiresAt: run.leaseExpiresAt.toISOString() }
  })
}

export function createSkillAssignments(pool: Pool, authorize: Authorize, authorizeEvaluation?: SkillEvaluationAuthorization) {
  const deps: AssignmentDeps = { pool, authorize, authorizeEvaluation }
  return {
    selectBaseline: (userId: string, runId: string, existingTransaction?: PoolClient) => {
      const work = async (tx: PoolClient) => persistSkillSelection(deps, tx, userId, await loadOwnedAssignmentRun(deps, tx, userId, runId), BASELINE_ARTIFACT.versionId)
      return existingTransaction ? work(existingTransaction) : withPoolTransaction(pool, work)
    },
    selectTeam: async (userId: string, runId: string, versionId: string) => {
      if (!z.uuid().safeParse(versionId).success) throw new ImprovementError('invalid')
      const { teamSkillRunScope, teamSkillMembershipGuard } = await import('./team-skills')
      return writeTransaction(pool, async tx => {
        const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
        const scope = await teamSkillRunScope(tx, userId, run)
        const visible = await tx.query(`SELECT 1 FROM improvement_team_skill_metadata WHERE "versionId"=$1 AND "workspaceId"=$2`, [versionId, scope.workspaceId])
        if (!visible.rowCount) throw new ImprovementError('notFound')
        return persistSkillSelection(deps, tx, userId, run, versionId)
      }, { guard: teamSkillMembershipGuard(userId, versionId) })
    },
    // Internal only: the benchmark service owns the transaction and frozen run binding.
    selectVersion: async (userId: string, runId: string, versionId: string, purpose: EvaluationPurpose, tx: PoolClient) => {
      if (purpose.purpose !== 'evaluation') throw new ImprovementError('invalid')
      return persistSkillSelection(deps, tx, userId, await loadOwnedAssignmentRun(deps, tx, userId, runId), versionId, purpose)
    },
    selectActive: (userId: string, runId: string, existingTransaction?: PoolClient) => {
      const work = async (tx: PoolClient) => {
        const run = await loadOwnedAssignmentRun(deps, tx, userId, runId)
        const { rows: [latest] } = await tx.query(`SELECT * FROM improvement_skill_lifecycle
          WHERE "userId"=$1 AND "issueId"=$2 AND "repoId"=$3 ORDER BY "createdAt" DESC,id DESC LIMIT 1`,
          [userId, run.issueId, run.deviceRepoId])
        if (!latest || latest.operation !== 'activate') throw new ImprovementError('sourceRequired')
        return persistSkillSelection(deps, tx, userId, run, latest.versionId, { purpose: 'active', evaluationId: null })
      }
      return existingTransaction ? work(existingTransaction) : withPoolTransaction(pool, work)
    },
    // Match dispatch -> selection and scope -> run ordering before Factory locks the origin.
    lockQuestion: (userId: string, issueId: string, runId: string, tx: PoolClient) => lockQuestionAssignment(deps, userId, issueId, runId, tx),
    // The question answer owns this transaction, so selection commits before the run can be claimed.
    continueQuestion: (userId: string, runId: string, tx: PoolClient) => continueQuestionAssignment(deps, userId, runId, tx),
    preflight: (userId: string, runId: string, supportsArtifacts: boolean, supportsTeam = false) => preflightAssignment(deps, userId, runId, supportsArtifacts, supportsTeam),
    // Called after the actual claim CAS, before returning that assignment. A
    // receipt proves the server prepared assignment bytes, never delivery/use.
    recordClaim: (userId: string, deviceId: string, runId: string, leaseExpiresAt: string, supportsArtifacts: boolean, supportsTeam = false) =>
      recordAssignmentClaim(deps, userId, deviceId, runId, leaseExpiresAt, supportsArtifacts, supportsTeam),
    revalidate: (userId: string, runId: string, receiptId: string, supportsArtifacts: boolean, supportsTeam = false) =>
      revalidateAssignment(deps, userId, runId, receiptId, supportsArtifacts, supportsTeam),
  }
}

/** Historical provenance stays readable after source withdrawal or task revocation. */
export async function assignedSkillForRun(tx: PoolClient, userId: string, run: {
  id: string; issueId: string; agentId: string; deviceRepoId: string; deviceId: string; startedAt?: Date | null
}) {
  const { rows: [row] } = await tx.query(`SELECT s.*,v.artifact,v.markdown FROM improvement_skill_receipts s
    JOIN improvement_skill_versions v ON v.id=${jsonbSafeUuidSql(`s.receipt->'artifact'`, 'versionId')}
    WHERE s."runId"=$1 AND s."userId"=$2`, [run.id, userId])
  if (!row) return { skillUsage: 'unrecorded' as const }
  const receipt = skillAssignmentReceiptSchema.safeParse(row.receipt)
  if (!receipt.success || receipt.data.issueId !== run.issueId || receipt.data.agentId !== run.agentId ||
    receipt.data.repoId !== run.deviceRepoId || receipt.data.deviceId !== run.deviceId || !run.startedAt ||
    new Date(receipt.data.assignedAt).getTime() < run.startedAt.getTime() ||
    digest(row.artifact) !== digest(receipt.data.artifact) ||
    createHash('sha256').update(row.markdown,'utf8').digest('hex') !== receipt.data.artifact.sha256)
    throw new ImprovementError('sourceMismatch')
  const version = await resolveSkillVersion(tx, userId, run, receipt.data.artifact.versionId)
  if (digest(version.artifact) !== digest(receipt.data.artifact)) throw new ImprovementError('sourceMismatch')
  return { skillUsage: 'assigned' as const, skillReceipt: receipt.data, skillArtifact: receipt.data.artifact,
    usageClaim: 'server_prepared_assignment_not_execution' as const }
}
