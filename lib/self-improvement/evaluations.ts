import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { notifyQueuedLocalRun } from '../device-gateway-notify'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agents, agentRuns, artifacts, artifactVersions, devices, deviceRepos, issues } from '../db/schema'
import { z } from 'zod'
import { runExecution } from '@mikka/protocol/run'
import { skillAssignmentReceiptSchema, type SkillArtifactRef } from '@mikka/protocol/skill'
import type { QueueFactoryRun } from '../factory/dispatch'
import { withFactoryTransaction } from '../factory/transaction'
import { assignedSkillForRun } from './assignments'
import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'
import { collectComparison, type ComparisonDocument, type ComparisonEvidence, type ReadComparisonObject } from './comparison-collector'
import { currentModelEvaluation, evaluationResult, type EvaluationComparisonSnapshot, type StoredEvaluation } from './evaluation-comparison'
import type { RegisteredAssessment, RegisteredSkillEvaluator } from './registered-evaluation'
import { BASELINE_ARTIFACT, BASELINE_MARKDOWN } from './builtin-skill'
import { digest, ImprovementError } from './contract'
import { BASELINE, type FailureQualityProvider, type ReportQualitySignals } from './regression'
import { resolveSkillVersion, type CurrentSkillRun } from './registry'
import { REPORT_BENCHMARK, buildTask, freezeBenchmarkInstance, evaluateTask, type ReportBenchmarkRun } from './report-benchmark'
import { parseJsonResult } from '@/lib/primitives/json'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(tx: PoolClient, statement: SQL) => { const q = dialect.sqlToQuery(statement); return tx.query<T>(q.sql, q.params) }
const settingsSchema = z.object({ harness: z.string().trim().min(1), model: z.string().trim().min(1),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), fixtureDigest: z.string().regex(/^[a-f0-9]{64}$/),
  verifyCommand: z.literal(REPORT_BENCHMARK.verifyCommand) }).strict()
export type EvaluationSettings = z.infer<typeof settingsSchema>
type BenchmarkAssignment = EvaluationSettings & { sourceCommit:string; benchmarkDigest:string; caseId:string }
function assertBenchmarkExecution(execution:unknown, expected:BenchmarkAssignment):void {
  const {model,...settings}=expected
  if (digest(execution)!==digest({...settings,requestedModel:model,observedModel:model})) throw new ImprovementError('sourceMismatch')
}
type Authorize = (userId: string, issueId: string, tx: PoolClient) => Promise<boolean>
type BenchmarkSourceRun = CurrentSkillRun & { userId: string; deviceId: string; report: { sourceCommit?: string }; harness: string }
export type EvaluationDependencies = {
  authorize: Authorize
  /** Production acquires tenant/resource authority before benchmark APP locks. */
  withQueueWorkspace?: <T>(userId: string, id: string, training: boolean, work: () => Promise<T>) => Promise<T>
  assess?: RegisteredSkillEvaluator
  readObject?: ReadComparisonObject
  queue: QueueFactoryRun
  lockQueuePolicy?: (tx: PoolClient, userId: string, sourceRunId: string) => Promise<void>
  lockQueueOrigin?: (tx: PoolClient, userId: string, issueId: string, sourceRunId: string) => Promise<void>
  settings: (tx: PoolClient, userId: string, source: BenchmarkSourceRun) => Promise<EvaluationSettings>
  selectVersion: (userId: string, runId: string, versionId: string,
    purpose: { purpose: 'evaluation'; evaluationId: string }, tx: PoolClient) => Promise<unknown>
  selectBaseline: (userId: string, runId: string, tx: PoolClient) => Promise<unknown>
}
type Instance = { id: string; userId: string; issueId: string; agentId: string; repoId: string; sourceRunId: string;
  sourceCommit: string; definitionDigest: string; instanceDigest: string; seed: string; settings: EvaluationSettings; createdAt: Date }
type Evaluation = { id: string; instanceId: string; userId: string; proposalId: string; candidateVersionId: string;
  scope: { issueId: string; agentId: string; repoId: string; sourceCommit: string; factoryTaskId: string; candidateId: string }; createdAt: Date }

function frozen(row: Instance) {
  const instance = freezeBenchmarkInstance(row.seed)
  if (row.definitionDigest !== REPORT_BENCHMARK.digest || row.instanceDigest !== instance.digest)
    throw new ImprovementError('configurationDrift')
  settingsSchema.parse(row.settings)
  return instance
}
function publicInstance(row: Instance) {
  return { id: row.id, issueId: row.issueId, agentId: row.agentId, repoId: row.repoId,
    sourceCommit: row.sourceCommit, definitionDigest: row.definitionDigest, instanceDigest: row.instanceDigest, createdAt: row.createdAt }
}

/** Only persisted summary text is scored; the mount is a host-written immutable ledger. */
export function benchmarkEvidence(row: {
  runId: string; caseId: string; versionId: string; status: string; report: { summary?: unknown; sourceCommit?: unknown; verify?: {status?:unknown;command?:unknown;exitCode?:unknown;timedOut?:unknown;signal?:unknown} } | null;
  sessionId: string; stopRequestedAt: Date | null; finishedAt: Date | null; deviceId: string;
  mount: { receiptId: string; sessionId: string; versionId: string; sha256: string; deviceId: string; execution?: unknown } | null
}, expected: { sourceCommit: string; instanceDigest: string; settings: EvaluationSettings; artifact: SkillArtifactRef; receiptId: string }): ReportBenchmarkRun {
  if (row.status !== 'succeeded' || row.stopRequestedAt || !row.finishedAt || !row.sessionId ||
    typeof row.report?.summary !== 'string' || row.report.sourceCommit !== expected.sourceCommit ||
    row.report.verify?.status!=='passed' || row.report.verify.command!==expected.settings.verifyCommand ||
    row.report.verify.exitCode!==0 || row.report.verify.timedOut===true || row.report.verify.signal!=null ||
    row.mount?.sessionId !== row.sessionId || row.mount.deviceId !== row.deviceId ||
    row.mount.receiptId !== expected.receiptId || row.mount.versionId !== expected.artifact.versionId ||
    row.versionId !== expected.artifact.versionId || row.mount.sha256 !== expected.artifact.sha256)
    throw new ImprovementError('sourceMismatch')
  assertBenchmarkExecution(row.mount.execution, { ...expected.settings, sourceCommit: expected.sourceCommit,
    benchmarkDigest: expected.instanceDigest, caseId: row.caseId })
  return { caseId: row.caseId, benchmarkVersion: REPORT_BENCHMARK.version, benchmarkDigest: expected.instanceDigest,
    status: 'completed', actualOutput: row.report.summary, ...expected.settings,
    provenance: { runId: row.runId, sessionId: row.sessionId, mountReceiptId: row.mount.receiptId,
      artifactDigest: row.mount.sha256, sourceCommit: expected.sourceCommit } }
}

interface EvaluationContext {
  pool: Pool
  dependencies: EvaluationDependencies
}

type EvalRunRow = BenchmarkSourceRun & { status: string; finishedAt: Date | null; startedAt: Date | null; sessionId: string; stopRequestedAt: Date | null; baseBranch: string | null; prompt: string; report: { sourceCommit?: string; summary: string; verify?: { status?: unknown; command?: unknown; exitCode?: unknown; timedOut?: unknown; signal?: unknown } } }
async function loadOwnedEvalRun(ctx: EvaluationContext, tx: PoolClient, userId: string, runId: string) {
  const { rows: [source] } = await querySql<{ issueId: string | null }>(tx, sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId}`)
  if (!source?.issueId) throw new ImprovementError('notFound')
  await querySql(tx, sql`SELECT id FROM ${issues} WHERE id=${source.issueId} FOR SHARE`)
  if (!await ctx.dependencies.authorize(userId, source.issueId, tx)) throw new ImprovementError('notFound')
  const { rows: [run] } = await querySql<EvalRunRow>(tx, sql`SELECT r.*,a.harness FROM ${agentRuns} r
    JOIN agents a ON a.id=r."agentId" AND a."userId"=${userId} AND a."deviceId"=r."deviceId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=${userId} AND repo."deviceId"=r."deviceId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=${userId} AND d.enabled=true
    WHERE r.id=${runId} AND r."userId"=${userId} FOR SHARE OF r,a,repo,d`)
  if (!run || run.issueId !== source.issueId || run.stopRequestedAt || run.status === 'cancelled') throw new ImprovementError('runUnavailable')
  return run
}

async function loadEvalInstance(ctx: EvaluationContext, tx: PoolClient, userId: string, id: string) {
  const { rows: [row] } = await tx.query<Instance>('SELECT * FROM improvement_benchmark_instances WHERE id=$1 AND "userId"=$2', [id, userId])
  if (!row) throw new ImprovementError('notFound')
  const source = await loadOwnedEvalRun(ctx, tx, userId, row.sourceRunId)
  if (!['succeeded', 'failed'].includes(source.status) || !source.finishedAt || !source.sessionId ||
    source.issueId !== row.issueId || source.agentId !== row.agentId || source.deviceRepoId !== row.repoId ||
    source.report?.sourceCommit !== row.sourceCommit || source.harness !== row.settings.harness)
    throw new ImprovementError('sourceMismatch')
  const assigned = await assignedSkillForRun(tx, userId, source)
  if (assigned.skillUsage !== 'assigned' || digest(assigned.skillArtifact) !== digest(BASELINE_ARTIFACT))
    throw new ImprovementError('sourceMismatch')
  return { ...row, benchmark: frozen(row), source, sourceReceipt: assigned.skillReceipt }
}

async function lockEvaluationTask(tx: PoolClient, userId: string, evaluationId: string) {
  await tx.query(`SELECT t.id FROM improvement_skill_evaluations e JOIN factory_tasks t ON t.id=${jsonbSafeUuidSql('e.scope', 'factoryTaskId')}
    WHERE e.id=$1 AND e."userId"=$2 AND t."userId"=$2 FOR SHARE OF t`, [evaluationId, userId])
}

// Claim/lease/mount callbacks hold execution locks already; never take Factory task locks here.
async function loadEvalBinding(ctx: EvaluationContext, tx: PoolClient, userId: string, evaluationId: string) {
  const { rows: [evaluation] } = await tx.query<Evaluation>('SELECT * FROM improvement_skill_evaluations WHERE id=$1 AND "userId"=$2', [evaluationId, userId])
  if (!evaluation) throw new ImprovementError('notFound')
  const instance = await loadEvalInstance(ctx, tx, userId, evaluation.instanceId)
  const resolved = await resolveSkillVersion(tx, userId, { issueId: instance.issueId, agentId: instance.agentId, deviceRepoId: instance.repoId }, evaluation.candidateVersionId)
  const m = resolved.metadata
  if (!m || m.proposalId !== evaluation.proposalId || digest(evaluation.scope) !== digest({
    issueId: instance.issueId,
    agentId: instance.agentId, repoId: instance.repoId, sourceCommit: instance.sourceCommit, factoryTaskId: m.factoryTaskId, candidateId: m.candidateId,
  }))
    throw new ImprovementError('sourceMismatch')
  const { rows: [task] } = await tx.query('SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2', [m.factoryTaskId, userId])
  const { rows: [candidate] } = await tx.query('SELECT * FROM factory_candidates WHERE id=$1 AND "taskId"=$2', [m.candidateId, m.factoryTaskId])
  const { rows: [withdrawn] } = await tx.query(`SELECT 1 FROM improvement_skill_lifecycle WHERE "versionId"=$1 AND operation='withdraw'`, [m.versionId])
  if (!task || task.issueId !== instance.issueId || task.candidateId !== m.candidateId || ['cancelled', 'revoked'].includes(task.status) ||
    !candidate || candidate.sha !== m.commitSha || candidate.repository !== m.repository || withdrawn)
    throw new ImprovementError('runUnavailable')
  return { evaluation, instance, resolved, metadata: m, task, candidate }
}

async function freezeBenchmarkImpl(ctx: EvaluationContext, userId: string, sourceRunId: string) {
  return withFactoryTransaction(ctx.pool, async tx => {
    const source = await loadOwnedEvalRun(ctx, tx, userId, sourceRunId)
    if (!['succeeded', 'failed'].includes(source.status) || !source.finishedAt || !source.sessionId ||
      !/^[a-f0-9]{40}$/.test(source.report?.sourceCommit ?? '')) throw new ImprovementError('sourceRequired')
    const assigned = await assignedSkillForRun(tx, userId, source)
    if (assigned.skillUsage !== 'assigned' || digest(assigned.skillArtifact) !== digest(BASELINE_ARTIFACT)) throw new ImprovementError('sourceRequired')
    const settings = settingsSchema.parse(await ctx.dependencies.settings(tx, userId, source))
    if (settings.harness !== source.harness) throw new ImprovementError('sourceMismatch')
    const seed = randomBytes(32).toString('hex'), instance = freezeBenchmarkInstance(seed)
    await tx.query(`INSERT INTO improvement_benchmark_instances(id,"userId","issueId","agentId","repoId","sourceRunId","sourceCommit","definitionDigest","instanceDigest",seed,settings)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    [randomUUID(), userId, source.issueId, source.agentId, source.deviceRepoId, sourceRunId, source.report.sourceCommit, REPORT_BENCHMARK.digest, instance.digest, seed, JSON.stringify(settings)])
    const { rows: [row] } = await tx.query<Instance>('SELECT * FROM improvement_benchmark_instances WHERE "userId"=$1 AND "sourceRunId"=$2 AND "definitionDigest"=$3', [userId, sourceRunId, REPORT_BENCHMARK.digest])
    return publicInstance(await loadEvalInstance(ctx, tx, userId, row.id))
  })
}

async function beginEvaluationImpl(ctx: EvaluationContext, userId: string, instanceId: string, proposalId: string, candidateVersionId: string) {
  return withFactoryTransaction(ctx.pool, async tx => {
    await tx.query(`SELECT t.id FROM improvement_skill_candidates c JOIN factory_tasks t ON t.id=c."factoryTaskId"
      WHERE c."versionId"=$1 AND c."userId"=$2 AND t."userId"=$2 FOR SHARE OF t`, [candidateVersionId, userId])
    const instance = await loadEvalInstance(ctx, tx, userId, instanceId)
    const resolved = await resolveSkillVersion(tx, userId, { issueId: instance.issueId, agentId: instance.agentId, deviceRepoId: instance.repoId }, candidateVersionId)
    const m = resolved.metadata
    const { rows: [proposal] } = await tx.query('SELECT * FROM improvement_proposals WHERE id=$1 AND "userId"=$2', [proposalId, userId])
    const { rows: [chronology] } = await tx.query(`SELECT 1 FROM improvement_benchmark_instances i,improvement_proposals p,
      factory_candidates c,improvement_skill_candidates v WHERE i.id=$1 AND p.id=$2 AND c.id=$3 AND v."versionId"=$4
      AND i."createdAt"<p."createdAt" AND i."createdAt"<c."createdAt" AND i."createdAt"<v."createdAt"`, [instanceId, proposalId, m?.candidateId ?? null, candidateVersionId])
    if (!m || m.proposalId !== proposalId || !proposal || proposal.issueId !== instance.issueId || !chronology ||
      proposal.candidate?.signals?.reportQuality?.instanceId !== instance.id || proposal.candidate?.signals?.reportQuality?.instanceDigest !== instance.instanceDigest) throw new ImprovementError('sourceMismatch')
    const scope = { issueId: instance.issueId, agentId: instance.agentId, repoId: instance.repoId, sourceCommit: instance.sourceCommit, factoryTaskId: m.factoryTaskId, candidateId: m.candidateId }
    await tx.query(`INSERT INTO improvement_skill_evaluations(id,"instanceId","userId","proposalId","candidateVersionId",scope)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [randomUUID(), instanceId, userId, proposalId, candidateVersionId, JSON.stringify(scope)])
    const { rows: [evaluation] } = await tx.query<Evaluation>('SELECT * FROM improvement_skill_evaluations WHERE "instanceId"=$1 AND "candidateVersionId"=$2', [instanceId, candidateVersionId])
    await loadEvalBinding(ctx, tx, userId, evaluation.id)
    return evaluation
  })
}

async function benchmarkAssignmentImpl(ctx: EvaluationContext, tx: PoolClient, userId: string, runId: string) {
  const { rows: [assignment] } = await tx.query('SELECT * FROM improvement_benchmark_runs WHERE "runId"=$1 AND "userId"=$2', [runId, userId])
  if (!assignment) return undefined
  const instance = assignment.evaluationId ? (await loadEvalBinding(ctx, tx, userId, assignment.evaluationId)).instance : await loadEvalInstance(ctx, tx, userId, assignment.instanceId)
  const run = await loadOwnedEvalRun(ctx, tx, userId, runId)
  assertBenchmarkRun(run, instance, assignment.caseId)
  return { ...instance.settings, sourceCommit: instance.sourceCommit, benchmarkDigest: instance.instanceDigest, caseId: assignment.caseId }
}

function assertBenchmarkRun(run: Awaited<ReturnType<typeof loadOwnedEvalRun>>, instance: Awaited<ReturnType<typeof loadEvalInstance>>, caseId: string) {
  if (run.issueId !== instance.issueId || run.agentId !== instance.agentId || run.deviceRepoId !== instance.repoId ||
    run.baseBranch !== instance.sourceCommit || run.prompt !== buildTask(caseId, instance.benchmark).prompt) throw new ImprovementError('sourceMismatch')
}

async function dispatchNextImpl(ctx: EvaluationContext, userId: string, id: string, training: boolean) {
  const dispatch = async () => {
    let wakeRun: string | undefined
    const dispatched = await withFactoryTransaction(ctx.pool, async tx => {
      const { rows: [hint] } = await tx.query<Pick<Instance, 'sourceRunId' | 'issueId'>>(training
        ? 'SELECT "sourceRunId","issueId" FROM improvement_benchmark_instances WHERE id=$1 AND "userId"=$2'
        : `SELECT i."sourceRunId",i."issueId" FROM improvement_skill_evaluations e JOIN improvement_benchmark_instances i ON i.id=e."instanceId" AND i."userId"=e."userId" WHERE e.id=$1 AND e."userId"=$2`, [id, userId])
      if (!hint) throw new ImprovementError('notFound')
      await ctx.dependencies.lockQueuePolicy?.(tx, userId, hint.sourceRunId)
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`benchmark:${userId}:${id}`])
      if (!training) await lockEvaluationTask(tx, userId, id)
      await querySql(tx, sql`SELECT id FROM ${issues} WHERE id=${hint.issueId} FOR SHARE`)
      await ctx.dependencies.lockQueueOrigin?.(tx, userId, hint.issueId, hint.sourceRunId)
      const state = training ? { instance: await loadEvalInstance(ctx, tx, userId, id), evaluation: null } : await loadEvalBinding(ctx, tx, userId, id)
      const { instance, evaluation } = state
      const { rows: prior } = await querySql<{ runId: string; caseId: string; arm: string; status: string | null; stopRequestedAt: Date | null }>(tx, sql`SELECT b.*,r.status,r."stopRequestedAt" FROM improvement_benchmark_runs b
        LEFT JOIN ${agentRuns} r ON r.id=b."runId" AND r."userId"=b."userId" WHERE b."instanceId"=${instance.id} AND b."evaluationId" IS NOT DISTINCT FROM ${evaluation?.id ?? null}::uuid`)
      if (prior.some(r => !r.status || r.stopRequestedAt || ['cancelled', 'failed'].includes(r.status))) throw new ImprovementError('runUnavailable')
      const live = prior.find(r => r.status !== 'succeeded')
      if (live) return { runId: live.runId, status: live.status, complete: false }
      const slots = training ? REPORT_BENCHMARK.trainingCaseIds.map(caseId => ({ caseId, arm: 'training' as const, versionId: BASELINE_ARTIFACT.versionId }))
        : (['baseline', 'candidate'] as const).flatMap(arm => REPORT_BENCHMARK.evaluationCaseIds.map(caseId => ({ caseId, arm, versionId: arm === 'baseline' ? BASELINE_ARTIFACT.versionId : evaluation!.candidateVersionId })))
      const slot = slots.find(s => !prior.some(r => r.caseId === s.caseId && r.arm === s.arm))
      if (!slot) return { complete: true }
      const task = buildTask(slot.caseId, instance.benchmark)
      const result = await ctx.dependencies.queue(tx, userId, {
        issueId: instance.issueId, agentId: instance.agentId, deviceRepoId: instance.repoId,
        note: task.prompt, requestKey: `benchmark:${evaluation?.id ?? instance.id}:${slot.arm}:${slot.caseId}`,
      }, instance.sourceRunId)
      if (result.replayed) throw new ImprovementError('conflict')
      // Dispatch already froze the exact case text for the worker and the
      // visible run. Pin only the checkout, never replace the request afterwards.
      const [updated] = await drizzle(tx).update(agentRuns).set({ baseBranch: instance.sourceCommit })
        .where(and(eq(agentRuns.id, result.runId), eq(agentRuns.userId, userId), eq(agentRuns.issueId, instance.issueId),
          eq(agentRuns.status, 'queued'), eq(agentRuns.kind, 'implement'), eq(agentRuns.prompt, task.prompt)))
        .returning({ id: agentRuns.id })
      if (!updated) throw new ImprovementError('runUnavailable')
      if (slot.arm !== 'candidate') await ctx.dependencies.selectBaseline(userId, result.runId, tx)
      await tx.query(`INSERT INTO improvement_benchmark_runs("runId","instanceId","evaluationId","caseId",arm,"versionId","userId") VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [result.runId, instance.id, evaluation?.id ?? null, slot.caseId, slot.arm, slot.versionId, userId])
      if (slot.arm === 'candidate') await ctx.dependencies.selectVersion(userId, result.runId, slot.versionId, { purpose: 'evaluation', evaluationId: evaluation!.id }, tx)
      wakeRun = result.runId
      return { ...result, complete: false }
    })
    if (wakeRun) await notifyQueuedLocalRun(ctx.pool, userId, wakeRun)
    return dispatched
  }
  return ctx.dependencies.withQueueWorkspace ? ctx.dependencies.withQueueWorkspace(userId, id, training, dispatch) : dispatch()
}

type ComparisonRun = Parameters<typeof benchmarkEvidence>[0] & {
  arm: 'baseline' | 'candidate'
  provenance: { startedAt: string; prompt: string; receipt: unknown; repoPath: string }
  mount: { mountedAt: string }
}

/** Reuse the owned source, Factory fence and resolved version once for all eight runs. */
async function loadComparisonState(ctx: EvaluationContext, tx: PoolClient, userId: string, requestedId: string, expectedDigest?: string) {
  await lockEvaluationTask(tx, userId, requestedId)
  const { evaluation, instance, resolved, metadata, task, candidate } = await loadEvalBinding(ctx, tx, userId, requestedId)
  const evaluationId = evaluation.id
  const { source, sourceReceipt, sourceCommit, instanceDigest, settings } = instance
  if (sourceReceipt.runId !== instance.sourceRunId || !(Date.parse(sourceReceipt.assignedAt) <= Number(source.finishedAt) &&
    Number(source.finishedAt) <= Date.now()) || !/^[a-f0-9]{40}$/.test(metadata.commitSha) || !/^[a-f0-9]{40}$/.test(sourceCommit))
    throw new ImprovementError('sourceMismatch')
  const tasks = REPORT_BENCHMARK.evaluationCaseIds.map(caseId => buildTask(caseId, instance.benchmark))
  // Check slot count before joining so missing provenance cannot hide a surplus assignment.
  // Preserve the ordered prefix for historical digests and keep new provenance separate.
  const query = dialect.sqlToQuery(sql`WITH slots AS (
    SELECT * FROM improvement_benchmark_runs WHERE "evaluationId"=${evaluationId} AND "userId"=${userId}
  ) SELECT b.*,r.status,r.report,r."sessionId",r."stopRequestedAt",r."finishedAt",r."deviceId",to_jsonb(m) AS mount,
    jsonb_build_object('startedAt',r."startedAt",'prompt',r.prompt,'receipt',rc.receipt,'repoPath',repo."repoPath") AS provenance
    FROM slots b JOIN ${agentRuns} r ON r.id=b."runId" AND r."userId"=b."userId"
    JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=b."userId" AND a."deviceId"=r."deviceId"
    JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=b."userId" AND d.enabled
    JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."userId"=b."userId" AND repo."deviceId"=r."deviceId"
    JOIN improvement_skill_receipts src ON src."runId"=${instance.sourceRunId} AND src.id=${sourceReceipt.id} AND src."userId"=b."userId"
    JOIN improvement_skill_mounts m ON m."runId"=r.id AND m."userId"=b."userId"
    JOIN improvement_skill_receipts rc ON rc.id=m."receiptId" AND rc."runId"=r.id AND rc."userId"=b."userId"
    JOIN improvement_skill_selections s ON s."runId"=r.id AND s."userId"=b."userId" AND s."issueId"=r."issueId"
      AND s."agentId"=r."agentId" AND s."repoId"=r."deviceRepoId" AND s."deviceId"=r."deviceId" AND s."versionId"=b."versionId"
    LEFT JOIN improvement_skill_run_purposes p ON p."runId"=r.id AND p."userId"=b."userId"
    WHERE (SELECT count(*) FROM slots)=${tasks.length * 2} AND b."instanceId"=${instance.id}
      AND r."issueId"=${instance.issueId} AND r."agentId"=${instance.agentId} AND r."deviceRepoId"=${instance.repoId}
      AND r."baseBranch"=${sourceCommit} AND a.harness=${settings.harness}
      AND (b.arm='baseline' OR (p.purpose='evaluation' AND p."evaluationId"=b."evaluationId" AND p."versionId"=b."versionId"))
    ORDER BY b.arm,b."caseId",b."runId" FOR SHARE OF r,a,repo,d`)
  const { rows: runs } = await tx.query<ComparisonRun>(query.sql, query.params)
  if (runs.length !== tasks.length * 2) throw new ImprovementError('sourceRequired')
  if (new Set(runs.map(row => row.runId)).size !== runs.length || new Set(runs.map(row => row.sessionId)).size !== runs.length)
    throw new ImprovementError('sourceMismatch')
  function observations(arm: 'baseline' | 'candidate', artifact: SkillArtifactRef) {
    return tasks.map(({ caseId, prompt }) => {
      const run = runs.find(row => row.arm === arm && row.caseId === caseId)
      if (!run) throw new ImprovementError('sourceRequired')
      const { runId, sessionId, deviceId, mount, provenance } = run
      const receipt = skillAssignmentReceiptSchema.safeParse(provenance.receipt)
      if (!receipt.success || receipt.data.runId !== runId || receipt.data.issueId !== instance.issueId ||
        receipt.data.agentId !== instance.agentId || receipt.data.repoId !== instance.repoId || receipt.data.deviceId !== deviceId ||
        digest(receipt.data.artifact) !== digest(artifact) || provenance.prompt !== prompt) throw new ImprovementError('sourceMismatch')
      const { actualOutput: output } = benchmarkEvidence(run, { sourceCommit, instanceDigest, settings, artifact, receiptId: receipt.data.id })
      const startedAt = Date.parse(provenance.startedAt), assignedAt = Date.parse(receipt.data.assignedAt)
      const mountedAt = Date.parse(mount.mountedAt), finishedAt = Number(run.finishedAt)
      if (!(startedAt <= assignedAt && assignedAt <= mountedAt && mountedAt <= finishedAt && finishedAt <= Date.now()) ||
        !output || Buffer.byteLength(output) > REPORT_BENCHMARK.rules.maxOutputBytes) throw new ImprovementError('sourceMismatch')
      return { caseId, arm, runId, sessionId, deviceId, sourceCommit, artifact, mountReceiptId: mount.receiptId,
        startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(),
        mountedAt: new Date(mountedAt).toISOString(), output }
    })
  }
  const baselineRuns = observations('baseline', BASELINE_ARTIFACT), candidateRuns = observations('candidate', resolved.artifact)
  const rows = runs.map(({ provenance: _provenance, ...row }) => row)
  const { rows: documents } = await querySql<ComparisonDocument>(tx, sql`SELECT a.id AS "artifactId",a."runId",a.kind,v.version,v."storageKey",v."inlineContent",v.sha256,v.size,v."createdAt"
    FROM ${artifacts} a JOIN ${artifactVersions} v ON v."artifactId"=a.id
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=a."userId" AND r."issueId"=a."issueId"
    WHERE a."userId"=${userId} AND a."issueId"=${instance.issueId} AND a."runId"=ANY(${sql.param(rows.map(row => row.runId))}::uuid[]) ORDER BY a.id,v.version LIMIT 101`)
  const snapshot: EvaluationComparisonSnapshot = {
    evaluationId, instanceId: instance.id, proposalId: evaluation.proposalId, candidateVersionId: evaluation.candidateVersionId,
    scope: evaluation.scope, instanceDigest, baselineSha256: BASELINE_ARTIFACT.sha256, candidateSha256: resolved.artifact.sha256,
    evidenceDigest: createHash('sha256').update(JSON.stringify({ rows, documents })).digest('hex'),
  }
  const evidence: ComparisonEvidence = {
    evaluationId, proposalId: evaluation.proposalId, issueId: instance.issueId, instanceId: instance.id, instanceDigest,
    definitionDigest: instance.definitionDigest, sourceCommit, candidateCommitSha: metadata.commitSha, settings,
    baseline: { artifact: BASELINE_ARTIFACT, markdown: BASELINE_MARKDOWN },
    candidate: { artifact: resolved.artifact, markdown: resolved.markdown },
    documentDigests: { baseline: digest(BASELINE), candidate: digest(resolved.skill.instructions.trim() + '\n') },
    tasks, baselineRuns, candidateRuns,
    evidenceDigest: createHash('sha256').update(JSON.stringify({ snapshot, source, sourceReceipt, task, candidate, metadata, runs })).digest('hex'),
  }
  if (expectedDigest && evidence.evidenceDigest !== expectedDigest) throw new ImprovementError('sourceMismatch')
  const { rows: [stored] } = await tx.query<StoredEvaluation>('SELECT result,digest FROM improvement_evaluation_results WHERE "evaluationId"=$1', [evaluationId])
  return { snapshot, evidence, documents, result: stored ? currentModelEvaluation(stored, snapshot) : null }
}

async function compareEvaluation(ctx: EvaluationContext, userId: string, requestedId: string) {
  const { pool, dependencies } = ctx
  const before = await withFactoryTransaction(pool, tx => loadComparisonState(ctx, tx, userId, requestedId))
  if (before.result) return before.result
  const { snapshot, evidence, documents } = before
  const { evaluationId } = snapshot
  const refresh = (tx: PoolClient) => loadComparisonState(ctx, tx, userId, evaluationId, evidence.evidenceDigest)
  const comparison = await collectComparison(userId, evidence, documents, dependencies.readObject)
  let assessment: RegisteredAssessment | undefined
  let reason = comparison ? 'decision_model_unavailable' : 'trusted_comparison_unavailable'
  if (comparison && dependencies.assess) {
    if (documents.some(doc => doc.inlineContent === null)) {
      const current = await withFactoryTransaction(pool, refresh)
      if (current.result) return current.result
    }
    try { assessment = await dependencies.assess(userId, comparison) }
    catch { reason = 'comparison_unavailable' }
  }
  const record = evaluationResult(snapshot, evidence, assessment, reason)
  return withFactoryTransaction(pool, async tx => {
    const current = await refresh(tx)
    if (current.result) return current.result
    if (record.semantic.status === 'pending') return record
    await tx.query('INSERT INTO improvement_evaluation_results("evaluationId",result,digest) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [evaluationId, JSON.stringify(record), digest(record)])
    const { rows: [stored] } = await tx.query<StoredEvaluation>('SELECT result,digest FROM improvement_evaluation_results WHERE "evaluationId"=$1', [evaluationId])
    return currentModelEvaluation(stored, snapshot)
  })
}

async function computeTrainingQuality(ctx: EvaluationContext, tx: PoolClient, userId: string, sources: Parameters<FailureQualityProvider>[2], frozen?: ReportQualitySignals): Promise<ReportQualitySignals> {
  if (!sources.length || new Set(sources.map(source => source.runId)).size !== sources.length) throw new ImprovementError('sourceRequired')
  const fields: ReportQualitySignals['fields'] = frozen?.fields ?? {
    command: { missing: 0, incorrect: 0 }, exitCode: { missing: 0, incorrect: 0 }, commit: { missing: 0, incorrect: 0 },
    environment: { missing: 0, incorrect: 0 }, verification: { missing: 0, incorrect: 0 }, unknowns: { missing: 0, incorrect: 0 },
  }
  let identity: Awaited<ReturnType<typeof loadEvalInstance>> | undefined
  const evidence: { runId: string; caseId: string; reportDigest: string }[] = []
  for (const source of sources) {
    const run = await loadOwnedEvalRun(ctx, tx, userId, source.runId)
    const { rows: [score] } = await tx.query('SELECT * FROM improvement_scores WHERE id=$1 AND "userId"=$2 AND "runId"=$3', [source.id, userId, source.runId])
    const { rows: [assignment] } = await tx.query('SELECT * FROM improvement_benchmark_runs WHERE "runId"=$1 AND "userId"=$2', [source.runId, userId])
    if (!score || score.outcome !== 'failure' || score.snapshot?.reportDigest !== source.reportDigest || digest(run.report) !== source.reportDigest ||
      !assignment || assignment.arm !== 'training' || assignment.evaluationId !== null || assignment.versionId !== BASELINE_ARTIFACT.versionId ||
      !REPORT_BENCHMARK.trainingCaseIds.includes(assignment.caseId)) throw new ImprovementError('sourceMismatch')
    if (identity && identity.id !== assignment.instanceId) throw new ImprovementError('sourceMismatch')
    const instance = identity ??= await loadEvalInstance(ctx, tx, userId, assignment.instanceId)
    assertBenchmarkRun(run, instance, assignment.caseId)
    const assigned = await assignedSkillForRun(tx, userId, run)
    const { rows: [mount] } = await tx.query('SELECT * FROM improvement_skill_mounts WHERE "runId"=$1 AND "userId"=$2', [source.runId, userId])
    if (assigned.skillUsage !== 'assigned') throw new ImprovementError('sourceRequired')
    benchmarkEvidence({ ...run, runId: run.id, caseId: assignment.caseId, versionId: assignment.versionId, mount },
      { sourceCommit: instance.sourceCommit, instanceDigest: instance.instanceDigest, settings: instance.settings, artifact: assigned.skillArtifact, receiptId: assigned.skillReceipt.id })
    evidence.push({ runId: source.runId, caseId: assignment.caseId, reportDigest: source.reportDigest })
    // Handoff revalidates the locked evidence, not its frozen score.
    if (frozen) continue
    const outcome = evaluateTask(assignment.caseId, run.report.summary, instance.benchmark)
    if (outcome.passed) throw new ImprovementError('sourceMismatch')
    const parsedSummary = parseJsonResult(run.report.summary)
    const actual: Record<string, unknown> = parsedSummary.ok && parsedSummary.value && typeof parsedSummary.value === 'object' && !Array.isArray(parsedSummary.value)
      ? parsedSummary.value as Record<string, unknown>
      : {}
    const schemaFailure = outcome.errors.some(error => /schema|bounded/.test(error))
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      if (schemaFailure || outcome.errors.some(error => error.includes(field))) {
        if (!Object.hasOwn(actual, field) || actual[field] === null) fields[field].missing++
        else fields[field].incorrect++
      }
    }
  }
  return { instanceId: identity!.id, instanceDigest: identity!.instanceDigest, assignmentDigest: digest(evidence.sort((a, b) => a.runId.localeCompare(b.runId))), fields }
}

export function createSkillEvaluations(pool: Pool, dependencies: EvaluationDependencies) {
  const ctx: EvaluationContext = { pool, dependencies }
  return {
    freezeBenchmark: (userId: string, sourceRunId: string) => freezeBenchmarkImpl(ctx, userId, sourceRunId),
    beginEvaluation: (userId: string, instanceId: string, proposalId: string, candidateVersionId: string) =>
      beginEvaluationImpl(ctx, userId, instanceId, proposalId, candidateVersionId),
    authorizeEvaluation: async (tx: PoolClient, userId: string, run: CurrentSkillRun, evaluationId: string, artifact: SkillArtifactRef) => {
      const { evaluation, instance } = await loadEvalBinding(ctx, tx, userId, evaluationId)
      const { rows: [assignment] } = await tx.query('SELECT * FROM improvement_benchmark_runs WHERE "runId"=$1 AND "userId"=$2 AND "evaluationId"=$3', [run.id, userId, evaluationId])
      return !!assignment && run.issueId === instance.issueId && run.agentId === instance.agentId && run.deviceRepoId === instance.repoId &&
        assignment.instanceId === instance.id && assignment.arm === 'candidate' && assignment.versionId === evaluation.candidateVersionId &&
        artifact.versionId === evaluation.candidateVersionId && REPORT_BENCHMARK.evaluationCaseIds.includes(assignment.caseId)
    },
    benchmarkAssignment: (tx: PoolClient, userId: string, runId: string) => benchmarkAssignmentImpl(ctx, tx, userId, runId),
    validateExecution: async (tx: PoolClient, userId: string, runId: string, execution: unknown) => {
      const expected = await benchmarkAssignmentImpl(ctx, tx, userId, runId)
      if (!expected) {
        if (execution === undefined) return
        throw new ImprovementError('sourceRequired')
      }
      const actual = runExecution.parse(execution)
      // A provider mismatch settles as recorded evidence and cannot pass comparison.
      assertBenchmarkExecution({ ...actual, observedModel: expected.model }, expected)
    },
    dispatchNext: (userId: string, id: string, training = false) => dispatchNextImpl(ctx, userId, id, training),
    compare: (userId: string, evaluationId: string) => compareEvaluation(ctx, userId, evaluationId),
    passingEvaluation: async (tx: PoolClient, userId: string, proposalId: string, candidateVersionId: string, evaluationId: string) => {
      const { result } = await loadComparisonState(ctx, tx, userId, evaluationId)
      if (!result) throw new ImprovementError('sourceRequired')
      if (!result.passed || result.proposalId !== proposalId || result.candidateVersionId !== candidateVersionId)
        throw new ImprovementError('sourceMismatch')
      return { evaluationId: result.evaluationId, digest: digest(result), result }
    },
    trainingQuality: ((tx, userId, sources, frozen) => computeTrainingQuality(ctx, tx, userId, sources, frozen)) as FailureQualityProvider,
  }
}
