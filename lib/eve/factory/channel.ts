import 'server-only'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../../db/schema'
import { pgStatement } from '../../tenant-data/pg-statement'
import { POST, type RouteHandlerArgs } from 'eve/channels'
import { writeTransaction } from '../../operations/write-transaction'
import { authorizeBlueprintWorker } from '../../factory/blueprint-authority'
import { resolveWorkerForStage } from '../../factory/worker-contract'
import { internalEveRequestScope } from '../auth'
import { eveFactoryRoleResultSchema } from './evidence'
import {
  EVE_FACTORY_MAX_SESSION_OPENS, eveFactoryRefusal, isEveFactoryDefinition,
  readEveFactoryPlan, readEveFactoryRoute, type EveFactoryDispatchRole,
} from './contract'
import { assertEveFactoryRoleCapability, resolveEveFactoryProvider } from './providers'
import { eveFactoryConversationAddress, eveFactoryScopeAuth } from './session'

const requestBody = z.strictObject({ runId: z.uuid() })

/** #3082: Eve-service entry that opens a Factory role session. Every authority
 * check is re-derived from persisted Factory/run rows; request bytes carry only runId. */
export function eveFactoryAttemptsRoute() {
  return POST('/eve/v1/mikka/factory-attempts', async (request: Request, args: RouteHandlerArgs) => {
    const scope = internalEveRequestScope(request)
    if (!scope) return Response.json({ ok: false, error: 'authRequired' }, { status: 401 })
    const parsed = requestBody.safeParse(await request.json().catch(() => ({})))
    if (!parsed.success) return Response.json({ ok: false, error: 'validationGeneric' }, { status: 400 })
    const { runId } = parsed.data
    const { pool } = await import('../../db')
    try {
      const payload = await writeTransaction(pool, async tx => {
        const grant = await authorizeBlueprintWorker(tx, { userId: scope.ownerId, workspaceId: scope.workspaceId, runId })
        if (!grant) eveFactoryRefusal('eveFactoryRouteMismatch')
        const worker = resolveWorkerForStage(grant.stage)
        const { rows: [row] } = await tx.query<{
          runId: string; ownerId: string; issueId: string; botId: string | null; status: string; prompt: string
          agentDefinition: Record<string, unknown> | null; attemptId: string; taskId: string; stage: string
          attemptStatus: string; taskStatus: string; candidateId: string | null; output: Record<string, unknown>
        }>(...pgStatement(sql`SELECT r.id AS "runId",r."userId" AS "ownerId",r."issueId",r."botId",r.status,r.prompt,r."agentDefinition",
            a.id AS "attemptId",a."taskId",a.status AS "attemptStatus",a.output,
            t.stage,t.status AS "taskStatus",t."candidateId"
           FROM ${agentRuns} r JOIN factory_attempts a ON a."runId"=r.id
           JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
           JOIN computer_run_bindings b ON b."runId"=r.id AND b."botId"=${scope.botId}::uuid AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId"
           WHERE r.id=${runId} AND r."userId"=${scope.ownerId} AND r."workspaceId"=${scope.workspaceId} FOR UPDATE OF a,r`))
        const plan = readEveFactoryPlan(row?.output), route = readEveFactoryRoute(row?.output)
        if (!row || !plan || !route || !row.agentDefinition || !isEveFactoryDefinition(row.agentDefinition)
          || row.taskId !== grant.taskId || row.attemptId !== grant.attemptId || row.stage !== grant.stage
          || plan.workerId !== grant.workerId || worker?.id !== grant.workerId || worker.capabilityRole !== plan.role
          || row.agentDefinition.role !== plan.role
          || row.taskStatus !== 'running' || row.attemptStatus !== 'running' || row.status !== 'queued') {
          eveFactoryRefusal('eveFactoryRouteMismatch')
        }
        if (plan.sessionOpens >= EVE_FACTORY_MAX_SESSION_OPENS) eveFactoryRefusal('eveFactoryRoleBudgetExceeded')
        assertEveFactoryRoleCapability(resolveEveFactoryProvider(plan.provider), plan.role as EveFactoryDispatchRole)
        // Idempotent reopen: a recorded pair is returned as-is; a session without delivery may be re-driven.
        if (plan.sessionId && plan.deliveryId) return { ok: true as const, sessionId: plan.sessionId, deliveryId: plan.deliveryId }
        const role = row.agentDefinition.role as EveFactoryDispatchRole
        const readOnly = row.agentDefinition.readOnly === true || role !== 'implementer'
        const source = args.from(eveFactoryConversationAddress({
          ownerId: row.ownerId, workspaceId: scope.workspaceId, taskId: row.taskId, attemptId: row.attemptId,
        }))
        const sessionAuth = eveFactoryScopeAuth(row.ownerId, scope, {
          ...plan, runId: row.runId, taskId: row.taskId, attemptId: row.attemptId, readOnly,
        })
        const { session } = await source.create({ auth: sessionAuth })
        const delivery = plan.sessionId === session.id ? null : await session.send(row.prompt, {
          auth: sessionAuth, turnPolicy: 'queue',
          outputSchema: z.toJSONSchema(eveFactoryRoleResultSchema) as never,
          idempotencyKey: `eve-factory:${row.attemptId}:${plan.sessionOpens + 1}`,
        })
        const deliveryId = delivery ? delivery.deliveryId : plan.deliveryId
        await tx.query(
          `UPDATE factory_attempts SET output = output || $3::jsonb, "sessionId"=$4 WHERE id=$1 AND "taskId"=$2`,
          [row.attemptId, row.taskId, JSON.stringify({
            eveFactory: { ...plan, sessionId: session.id, deliveryId, sessionOpens: plan.sessionOpens + 1 },
          }), session.id],
        )
        await tx.query(...pgStatement(sql`UPDATE ${agentRuns}
          SET "sessionId"=${session.id},"startedAt"=COALESCE("startedAt",clock_timestamp()),"updatedAt"=now()
          WHERE id=${runId} AND "userId"=${row.ownerId} AND "workspaceId"=${scope.workspaceId}`))
        return { ok: true as const, sessionId: session.id, deliveryId }
      })
      return Response.json(payload)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
        return Response.json({ ok: false, code: (error as { code: string }).code }, { status: 409 })
      }
      throw error
    }
  })
}
