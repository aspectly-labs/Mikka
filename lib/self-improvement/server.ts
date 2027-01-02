import 'server-only'
import { createHash } from 'node:crypto'
import type { PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { runRuntime } from '@mikka/protocol/run'
import { runPolicyDigestInput, type RunPolicy } from '@mikka/protocol/agent-policy'
import { invokeDecision } from '../coordinator/decide'
import { getArtifactObjectBytes } from '../artifacts/storage'
import { createConfiguredSkillEvaluator } from './registered-evaluation'
import { pool } from '@/lib/db'
import { issueForUser } from '@/lib/issue-access'
import { queueFactoryRun } from '@/lib/agent-runs'
import { prelockCliRunPolicy, lockCliTaskScope } from '@/lib/agent-tool-approval/policy-store'
import { createImprovementStore } from './store'
import { createSkillAssignments } from './assignments'
import { factoryStore, dispatchFactoryRun } from '../factory/server'
import { createSkillRegistry } from './registry'
import { createImprovementFactoryBridge } from './factory-bridge'
import { createSkillEvaluations } from './evaluations'
import { digest, ImprovementError } from './contract'
import { REPORT_BENCHMARK } from './report-benchmark'
import { TeamSkillStore } from './team-skills'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(tx: PoolClient, statement: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return tx.query<T>(text, params)
}
const authorize: Parameters<typeof createSkillAssignments>[1] = async (userId, issueId, tx) =>
  Boolean(await issueForUser(userId, issueId, false, drizzle(tx)))
// Same read-only check role as Factory verification, frozen for both arms.
const benchmarkPolicy:RunPolicy = {
  readOnly:true, networkAllow:[], permissions:{install_dependency:'deny',write_outside_repo:'deny',git_push:'deny',network:'allow'},
}
const evaluateSkillEffect = createConfiguredSkillEvaluator(invokeDecision)
const skillEffectEvaluator: typeof evaluateSkillEffect = async (userId, comparison) => {
  const tx = await pool.connect()
  let taskScope: Awaited<ReturnType<typeof lockCliTaskScope>>
  try { taskScope = await lockCliTaskScope(tx, userId, comparison.issueId) }
  finally { tx.release() }
  const [{ hostedBillingScope }, { executionWorkspace }] = await Promise.all([import('../abuse/context'), import('../execution-settings')])
  const workspaceId = taskScope.workspaceId ?? await executionWorkspace(userId, null)
  return hostedBillingScope.run({ workspaceId, ownerId: userId }, () => evaluateSkillEffect(userId, comparison))
}
export const skillRegistry = createSkillRegistry(pool, authorize)
export const teamSkillStore = new TeamSkillStore(pool)
export const skillAssignments:ReturnType<typeof createSkillAssignments> = createSkillAssignments(pool, authorize,
  (...args)=>skillEvaluations.authorizeEvaluation(...args))
export const skillEvaluations:ReturnType<typeof createSkillEvaluations> = createSkillEvaluations(pool, {
  authorize,
  withQueueWorkspace: async (userId, id, training, work) => {
    const { rows: [hint] } = await pool.query<{ issueId: string }>(training
      ? 'SELECT "issueId" FROM improvement_benchmark_instances WHERE id=$1 AND "userId"=$2'
      : `SELECT i."issueId" FROM improvement_skill_evaluations e JOIN improvement_benchmark_instances i ON i.id=e."instanceId" AND i."userId"=e."userId" WHERE e.id=$1 AND e."userId"=$2`, [id, userId])
    if (!hint) throw new ImprovementError('notFound')
    const { withFactoryBackgroundWorkspace } = await import('../factory/background-workspace')
    return withFactoryBackgroundWorkspace(pool, userId, { kind: 'issue', id: hint.issueId }, work)
  },
  assess: skillEffectEvaluator,
  readObject: async (key, size) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(await getArtifactObjectBytes(key, size)),
  queue:(tx,userId,input,sourceRunId)=>queueFactoryRun(tx,userId,input,null,undefined,sourceRunId),
  lockQueuePolicy:async(tx,userId,sourceRunId)=>{await prelockCliRunPolicy(tx,sourceRunId,userId)},
  lockQueueOrigin:(tx,userId,issueId,sourceRunId)=>skillAssignments.lockQuestion(userId,issueId,sourceRunId,tx),
  selectBaseline:(...args)=>skillAssignments.selectBaseline(...args),
  selectVersion:(...args)=>skillAssignments.selectVersion(...args),
  settings:async(tx,userId,source)=>{
    const {rows:[mount]}=await querySql<{runtime:unknown;sessionId:string|null;runSessionId:string|null;report:{runtime?:unknown}|null}>(tx,
      sql`SELECT m.*,r.report,r."sessionId" AS "runSessionId" FROM improvement_skill_mounts m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."userId" WHERE m."runId"=${source.id} AND m."userId"=${userId}`)
    const runtime=runRuntime.safeParse(mount?.runtime)
    if (!mount || !runtime.success || !runtime.data.observedModel || runtime.data.harness!==source.harness ||
      runtime.data.sourceCommit!==source.report.sourceCommit || mount.sessionId!==mount.runSessionId ||
      digest(mount.report?.runtime)!==digest(runtime.data)) throw new ImprovementError('sourceRequired')
    return {harness:runtime.data.harness,model:runtime.data.observedModel,
      policyDigest:createHash('sha256').update(runPolicyDigestInput(benchmarkPolicy)).digest('hex'),
      fixtureDigest:createHash('sha256').update(runtime.data.sourceCommit).digest('hex'),verifyCommand:REPORT_BENCHMARK.verifyCommand}
  },
})
export const improvementStore = createImprovementStore(pool, authorize, (...args)=>skillEvaluations.trainingQuality(...args))
export const improvementFactory = createImprovementFactoryBridge(pool, factoryStore, dispatchFactoryRun, skillAssignments,
  (...args)=>skillEvaluations.trainingQuality(...args))

/** Read after the actual claim CAS; current device, lease and frozen configuration remain required. */
export async function claimBenchmarkAssignment(userId:string,deviceId:string,runId:string,leaseExpiresAt:string) {
  const tx=await pool.connect()
  try {
    await tx.query('BEGIN')
    const frozen=await skillEvaluations.benchmarkAssignment(tx,userId,runId)
    if (!frozen) {await tx.query('COMMIT');return undefined}
    const {rows:[run]}=await querySql<{id:string}>(tx, sql`SELECT id FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} AND "deviceId"=${deviceId}
      AND status='preparing' AND "stopRequestedAt" IS NULL AND "leaseExpiresAt"=${leaseExpiresAt} AND "leaseExpiresAt">now() FOR SHARE`)
    if (!run || frozen.policyDigest!==createHash('sha256').update(runPolicyDigestInput(benchmarkPolicy)).digest('hex'))
      throw new ImprovementError('runUnavailable')
    const {harness,model,verifyCommand,sourceCommit,benchmarkDigest,caseId,fixtureDigest,policyDigest}=frozen
    await tx.query('COMMIT')
    return {harness,model,policy:benchmarkPolicy,verifyCommand,baseBranch:sourceCommit,
      benchmark:{sourceCommit,benchmarkDigest,caseId,fixtureDigest,policyDigest}}
  } catch(error) {await tx.query('ROLLBACK');throw error} finally {tx.release()}
}
