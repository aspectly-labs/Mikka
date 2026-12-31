import 'server-only'
import { db, pool } from '@/lib/db'
import { candidateProducer } from './tenant-data/foreman-work'
import { isReadOnlyForHuman } from './issue-threads'
import { readHumanControlTarget } from './tenant-data/thread-bindings'
import type { OwnedThread } from './thread-lifecycle-owner'
import { agents, agentRuns } from './db/schema'
import { sql } from 'drizzle-orm'
import { pgStatement } from './tenant-data/pg-statement'
import { credentialStates, modelAccountLabels, orderCandidates, personalRunDefaults } from '@/lib/model-order'
import { providerSourceKey } from '@/lib/model-provider-health'
import { entryKey, sameModelSource, sourceId } from '@/lib/model-order-plan'
import { threadModelChoice, type ThreadModelMenu } from '@/lib/thread-model-choice'
import { withTaskWorkspace } from '@/lib/task-workspace'
import type { IssueReader } from '@/lib/issue-visibility'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'

/** Exact provider offers for the current execution harness. A menu is never
 * execution authority. The queue rechecks the offer and the Factory attempt. */
export async function threadModelMenu(reader: IssueReader, workspaceId: string, issueId: string | null, anchor: string | OwnedThread): Promise<ThreadModelMenu | null> {
  const ownerId = typeof reader === 'string' ? reader : reader.id
  return withTaskWorkspace(reader, workspaceId, () => readMenu(ownerId, workspaceId, issueId, anchor))
}

async function readMenu(ownerId: string, workspaceId: string, issueId: string | null, anchor: string | OwnedThread): Promise<ThreadModelMenu | null> {
  const runId = typeof anchor === 'string' ? anchor : anchor.latestRunId
  const repair = issueId && typeof anchor !== 'string'
    ? candidateProducer(anchor.threadId, runId)
    : sql`SELECT NULL::uuid AS "runId"`
  // A standalone task also records intervening Foreman answers and failures.
  // Address only its latest finished Worker, including a stopped one.
  const eligible = issueId === null ? sql`r."issueId" IS NULL AND r."finishedAt" IS NOT NULL
    AND r.kind='implement' AND r."threadRelation" IS NULL AND r."parentRunId" IS NULL
    AND r."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
    AND EXISTS (SELECT 1 FROM factory_attempts f JOIN factory_tasks t ON t.id=f."taskId"
      WHERE f."runId"=r.id AND f.stage='execute' AND t."userId"=r."userId"
        AND t."workspaceId"=r."workspaceId" AND t."threadId"=r.thread_id AND t."botId"=r."botId"
        AND t."issueId" IS NULL AND t.status<>'revoked'
        AND NOT EXISTS (SELECT 1 FROM factory_attempts newer
          WHERE newer."taskId"=t.id AND newer.position>f.position AND newer."runId" IS NOT NULL))`
    : sql`r."issueId"=${issueId}
      AND (r.id IN (SELECT "runId" FROM repair) OR NOT EXISTS (SELECT 1 FROM factory_attempts f JOIN factory_tasks t ON t.id=f."taskId"
        WHERE f."runId"=r.id AND (t."attemptId" IS DISTINCT FROM f.id OR f.stage<>'execute' OR t.stage<>'execute'
          OR t.status IN ('cancelled','revoked'))))`
  const { rows: [run] } = await pool.query(...pgStatement(sql`WITH repair AS (${repair}) SELECT r.id, r.status, r."deviceId", r."agentId", r."agentDefinition"->>'harness' AS harness,
    r."agentDefinition"->>'model' AS model, r."agentDefinition"#>'{modelDispatch,entry,source}' AS source,
    r."agentDefinition"#>>'{agentProfile,effort}' AS "fixedEffort",
    r."agentDefinition"#>>'{modelDispatch,pro}'='true' AS pro,
    coalesce(r."agentDefinition"#>>'{modelDispatch,effort}', r."agentDefinition"#>>'{agentProfile,effort}',
      r."agentDefinition"#>>'{modelDispatch,routing,effort}') AS effort
    FROM ${agentRuns} r JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."userId"
    WHERE r.id=coalesce((SELECT "runId" FROM repair),${runId}::uuid) AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND ${eligible}
      AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
      AND r."agentDefinition"#>>'{agentProfile,targetEntry,harness}'=r."agentDefinition"->>'harness'
      AND r."deviceRepoId" IS NOT NULL AND (r."deviceId" IS NOT NULL OR EXISTS (SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=r."userId"))
      AND (r."agentDefinition"#>>'{agentProfile,definition,model,mode}' IS DISTINCT FROM 'fixed'
        OR r."agentDefinition"#>>'{agentProfile,contentOnly}'='true')
      AND coalesce(r."questionContinuation"->>'requireSessionResume','false')<>'true'
      AND NOT EXISTS (SELECT 1 FROM factory_questions q WHERE q."originRunId"=r.id AND q."userId"=r."userId")`))
  if (!run?.model || !['codex', 'claude_code'].includes(run.harness) || UNFINISHED_RUN_STATUSES.some(status => status === run.status)) return null
  if (typeof anchor !== 'string') {
    const target = await readHumanControlTarget(db, ownerId, run.id, anchor.rootRunId, issueId)
    if (!target || isReadOnlyForHuman(target)) return null
  }
  const scope = { ownerId, workspaceId }
  const candidates = await orderCandidates(pool, scope, { includeSubscriptionCapabilities: true })
  const entries = candidates.filter(candidate => candidate.harness === run.harness)
    .map(candidate => ({ ...candidate, id: entryKey(candidate) }))
  const [states, labels, { effort }] = await Promise.all([
    credentialStates(pool, scope, entries, candidates, undefined, { probe: false, display: true }),
    modelAccountLabels(pool, scope), personalRunDefaults(pool, scope),
  ])
  const source = threadModelChoice.shape.source.safeParse(run.source).data ?? null
  const options: ThreadModelMenu['options'] = []
  if (run.deviceId) {
    const { readLocalCliModels } = await import('./local-cli-models')
    for (const offer of await readLocalCliModels(pool, ownerId, run.harness, run.agentId, run.deviceId)) {
      if (run.fixedEffort && !offer.efforts.includes(run.fixedEffort)) continue
      options.push({ ...offer, source: { kind: 'local_cli' }, provider: 'local_cli', label: 'Local CLI',
        efforts: run.fixedEffort ? [run.fixedEffort] : offer.efforts, defaultEffort: run.fixedEffort ?? offer.defaultEffort })
    }
  }
  for (const candidate of entries) {
    const credential = states.get(candidate.id)!.credential
    if (!credential.usable && credential.reason !== 'checking') continue
    const { model, provider, capabilities, source: route } = candidate
    const pro = run.pro && source && sameModelSource(source, route) && model === run.model
    const supported = capabilities?.efforts ?? []
    if (run.fixedEffort && !pro && !supported.includes(run.fixedEffort)) continue
    const efforts = pro ? [] : run.fixedEffort ? [run.fixedEffort] : supported
    const preferred = effort !== 'medium' && efforts.includes(effort) ? effort : capabilities?.defaultEffort
    options.push({
      model, provider, source: route, label: labels.get(providerSourceKey(route)) ?? '…' + sourceId(route).slice(-6), efforts,
      defaultEffort: pro ? null : run.fixedEffort ?? preferred ?? null,
    })
  }
  return { options, current: { model: run.model, source, effort: run.pro ? null : run.effort } }
}
