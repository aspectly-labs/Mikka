import { boundedJson } from '@mikka/protocol/bounded-json'
import { PaidResourceError } from '@/lib/abuse/policy'
import { AgentProfileError } from '@/lib/factory/agent-profile-definition'
import { agentProfileReferenceSchema } from '@/lib/factory/agent-profile-reference'
import { AgentProfileAdmissionError } from '@/lib/factory/profile-admission'
import { cloudComputerRunsEnabled } from '@/lib/cloud-computer-flag'
import { z } from 'zod'
import { getTranslations } from '@/lib/intl/i18n-server'
import { AGENT_NAMES, agentHasNoModel, MODEL_SETTINGS_HREF } from '@/lib/agent-no-model'
import { pool } from '@/lib/db'
import { pendingComputerDispatch } from '@/lib/tenant-data/computer-task'
import { readBotRuntimeAgent } from '@/lib/tenant-data/bot-ownership'
import { issueForUser } from '@/lib/issue-access'
import { tiptapToText } from '@/lib/tiptap-text'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { WorkspaceError } from '@/lib/workspace-error'
import { sameOriginMutationAllowed, workspaceErrorStatus } from '@/lib/http-security'
import { defineRoute } from '@/lib/primitives/define-route'
import { FactoryError } from '@/lib/factory/contract'
import { taskDestinationSchema } from '@/lib/task-destination'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { TaskProviderAdmissionUnavailable } from '@/lib/cloud-computer/task-provider-admission'
import { queueFactoryCloudRun } from '@/lib/factory/queue-cloud'
import type { TaskThreadRun } from '@/lib/thread-dispatch'

const inputSchema = z.strictObject({
  issueId: z.uuid(), harness: z.enum(['codex', 'claude_code']).optional(), profileId: agentProfileReferenceSchema.optional(),
  note: z.string().trim().max(10_000).optional(), needsSpec: z.boolean().optional(),
})
type Scope = { ownerId: string; workspaceId: string; botId: string }
const headers = { 'Cache-Control': 'private, no-store' }
class AgentNoModelError extends Error { constructor(public harness: 'claude_code' | 'codex') { super('agentNoModel') } }

export const POST = defineRoute<'session', 'none', { botId: string }>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
  },
  async ({ request, session, params }) => {
    if (!cloudComputerRunsEnabled()) return Response.json({ error: 'Cloud computer task unavailable' }, { status: 503, headers })
    if (!sameOriginMutationAllowed(request)) return Response.json({ error: 'Invalid origin' }, { status: 403, headers })
    const botId = params.botId
    if (!z.uuid().safeParse(botId).success) return Response.json({ error: 'Invalid request' }, { status: 400, headers })
    let raw: unknown
    try {
      raw = await boundedJson(request, 12_000)
    } catch {
      return Response.json({ error: 'Invalid request' }, { status: 400, headers })
    }
    const parsed = inputSchema.safeParse(raw)
    if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400, headers })
    const body = parsed.data
  try {
    if (!(await import('@/lib/factory/runtime')).factoryLifecycleEnabled()) throw new FactoryError('factoryLifecycleUnavailable')
    const [issue, context] = await Promise.all([issueForUser(session.user, body.issueId), loadWorkspaceContext(undefined, session.user)])
    if (!issue || issue.workspaceId !== context.workspace.id) return Response.json({ error: 'Task unavailable' }, { status: 404, headers })
    const scope = { ownerId: session.user.id, workspaceId: context.workspace.id, botId }
    // One task, one thread (lib/thread-dispatch.ts): a task with a thread gets this as that thread's work.
    const { dispatchToTask, latestTaskRun } = await import('@/lib/thread-dispatch')
    const previousThread = await latestTaskRun(pool, session.user.id, body.issueId)
    if (previousThread) checkComputerThread(previousThread, scope, body)
    const result = await dispatchToTask(session.user.id, body.issueId, {
      note: body.note,
      checkThread: async previous => {
        if (previous?.id !== previousThread?.id) throw new ComputerError(409, 'threadProfileMismatch')
        return undefined
      },
      start: async (previous, note) => {
        const worker = previous ? undefined : await initialComputerWorker(scope, body)
        const needsSpec = worker?.needsSpec ?? false
        const actor = { userId: session.user.id, workspaceId: context.workspace.id }
        let agentId: string
        let runModel: import('@/lib/computer/run-model').RunModel
        let harness: 'claude_code' | 'codex'
        if (previous) {
          if (!previous.runModel || (previous.harness !== 'claude_code' && previous.harness !== 'codex')) throw new ComputerError(409, 'threadModelUnavailable')
          runModel = previous.runModel
          harness = previous.harness
          const existing = await readBotRuntimeAgent(pool, actor, botId, harness)
          if (!existing || existing !== previous.agentId) throw new ComputerError(409, 'Bot computer task is unavailable')
          agentId = existing
        } else {
          if (!worker) throw new FactoryError('factoryTransition')
          const fallback = body.harness ?? worker.defaultAgent
          const asked = worker.asked ?? (fallback && { harness: fallback })
          if (!asked) throw new ComputerError(409, 'agentRequired')
          if (body.harness && body.harness !== asked.harness) throw new ComputerError(409, 'agentProfilePinConflict')
          const { resolveAgentProfileDispatch } = await import('@/lib/factory/agent-profile')
          const picked = await resolveAgentProfileDispatch(pool, scope, { issueId: issue.id, stage: worker.stage, note,
            profileId: worker.profileId, location: 'cloud', cloudPurpose: 'desktop',
            asked, requestedModel: worker.model })
          const target = picked.target
          if (target.kind === 'none' && agentHasNoModel(target.reason)) throw new AgentNoModelError(asked.harness)
          if (target.kind !== 'cloud' || target.entry.source.kind === 'local_cli') throw new ComputerError(409, 'agentProfileUnavailable')
          harness = target.harness
          const ready = await (await import('@/lib/computer/auto-runtime')).ensureBotCloudRuntime(pool, actor, botId, { harness })
          if (!ready) throw new ComputerError(409, 'Bot computer task is unavailable')
          agentId = ready.agentId
          const source = target.entry.source
          const { bindAgentToConnection } = await import('@/lib/model-dispatch')
          const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
          runModel = { model: target.model, agentProfile: picked.agentProfile,
            modelDispatch: workerModelDispatchFromTarget(target, { mode: picked.selectionMode ?? (body.harness ? 'picked' : 'preference'), location: 'cloud' }),
            ...(source.kind === 'api_key' ? { apiKeyId: source.keyId } : source.kind === 'credits' ? {} : { subscriptionBindingId: await bindAgentToConnection(pool, scope, agentId, harness, source.connectionId, target.model) }) }
        }
        const runtime = await (await import('@/lib/computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, actor, { botId, agentId, harness, ...runModel, ...(previous?.remoteUrl ? { repo: previous.remoteUrl } : {}) })
        if (!runtime) throw new ComputerError(409, 'Bot computer task is unavailable')
        const deviceRepoId = previous?.remoteUrl ? (await (await import('@/lib/device-repositories')).ensureDeviceRepository(session.user.id, runtime.deviceId, previous.remoteUrl)).id : runtime.repoId
        const sourceEventId = previous && note ? await (await import('@/lib/factory/request-epoch')).recordOwnerFactoryContinuation(pool, session.user.id, previous.id, note) : undefined
        return queueFactoryCloudRun(pool, actor, { ownerRequested: session.user.id === issue.userId, issueId: body.issueId, note, botId, sourceEventId, needsSpec, agentId: runtime.agentId, deviceRepoId, ...(previous?.botId === null ? {withoutBot:true} : {}), title: issue.title, body: tiptapToText(issue.content), ...(previous?.readOnly ? { readOnly: true } : {}), ...(previous ? { idempotencyKey: `thread:${previous.id}:${sourceEventId ?? crypto.randomUUID()}` } : {}), ...runModel, ...(previous ? { threadRunId: previous.id } : {}) })
      },
    })
    if ('runId' in result && result.thread === 'working') return Response.json(result, { status: 409, headers })
    if ('runId' in result) {
      const started = await (await import('@/lib/run-leases')).startThreadMachine({ userId: session.user.id, workspaceId: context.workspace.id }, result.runId)
      if (started?.state === 'unavailable' && started.reason === 'billing_refused') {
        return Response.json({ error: started.code, runId: result.runId },
          { status: started.code === 'points_exhausted' ? 402 : 409, headers })
      }
      if (started?.state === 'unavailable' && started.reason === 'provider_unavailable') {
        const { taskProviderUnavailableMessage } = await import('@/lib/cloud-computer/task-provider-admission')
        return Response.json({ error: taskProviderUnavailableMessage(started.provider), code: 'task_provider_unavailable',
          provider: started.provider, runId: result.runId, retryable: true }, { status: 503, headers })
      }
      if (started?.state === 'unavailable' && started.reason === 'archive_unavailable') {
        return Response.json({ error: new TaskWorkspaceArchiveUnavailable().message, code: TaskWorkspaceArchiveUnavailable.code,
          runId: result.runId, retryable: true }, { status: 503, headers })
      }
      if (started?.state === 'unavailable' && started.reason === 'startup_failed') {
        return Response.json({ error: 'Cloud computer task unavailable', code: 'task_startup_failed', runId: result.runId }, { status: 503, headers })
      }
    }
    return Response.json(result, { status: 202, headers })
  } catch (error) {
    return computerRunErrorResponse(error)
  }
})

/** Validate the existing thread before even recording a continuation event. */
function checkComputerThread(previous: TaskThreadRun, scope: Scope, body: z.infer<typeof inputSchema>) {
  if (previous.cloud?.botId !== scope.botId || previous.cloud.workspaceId !== scope.workspaceId ||
    (body.harness && body.harness !== previous.harness) ||
    (body.profileId && body.profileId !== previous.runModel?.agentProfile?.profileId))
    throw new ComputerError(409, 'threadProfileMismatch')
}

/** A fresh computer request cannot take over a pending Bot dispatch, a
 * schedule, or a gated Factory attempt by omitting its source event. */
async function initialComputerWorker(scope: Scope, body: z.infer<typeof inputSchema>) {
  const pending = await pendingComputerDispatch(pool, scope, body.issueId)
  if (!pending || pending.active) throw new FactoryError('factoryTransition')
  const source = pending.payload
  const destination = taskDestinationSchema.safeParse(source?.taskDestination).data
  if (source && (pending.botId !== scope.botId || (Object.hasOwn(source, 'taskDestination')
    && (destination?.kind !== 'cloud' || destination.provider)))) throw new ComputerError(409, 'taskDestinationMismatch')
  if (source && (!pending.ready || Object.hasOwn(source, 'taskCommand') || Object.hasOwn(source, 'schedule'))) throw new FactoryError('factorySourceMismatch')
  const profileId = agentProfileReferenceSchema.safeParse(source?.profileId).data
  if (source && Object.hasOwn(source, 'profileId') && !profileId) throw new ComputerError(409, 'agentProfilePinConflict')
  const { initialTaskWorker } = await import('@/lib/coordinator/task-worker')
  const worker = await initialTaskWorker(pool, scope, { ...body, profileId })
  if (body.profileId && worker.profileId !== body.profileId) throw new ComputerError(409, 'agentProfilePinConflict')
  return worker
}

async function computerRunErrorResponse(error: unknown): Promise<Response> {
  if (error instanceof AgentNoModelError) {
    const t = await getTranslations('Errors')
    return Response.json({ error: 'agentNoModel', message: t('agentNoModel', { agent: AGENT_NAMES[error.harness] }), href: MODEL_SETTINGS_HREF }, { status: 409, headers })
  }
  if (error instanceof AgentProfileError) return Response.json({ error: error.code }, { status: error.status, headers })
  if (error instanceof AgentProfileAdmissionError) return Response.json({ error: error.message }, { status: 409, headers })
  if (error instanceof FactoryError) return Response.json({ error: error.code }, { status: 409, headers })
  if (error instanceof PaidResourceError) return Response.json({ error: error.code },
    { status: error.code === 'points_exhausted' ? 402 : 409, headers })
  if (error instanceof TaskProviderAdmissionUnavailable) return Response.json({ error: error.message,
    code: 'task_provider_unavailable', provider: error.provider, retryable: true }, { status: error.status, headers })
  if (error instanceof ComputerError) return Response.json({ error: error.message }, { status: error.status, headers })
  if (error instanceof WorkspaceError) return Response.json({ error: error.code }, { status: workspaceErrorStatus(error), headers })
  return Response.json({ error: 'Cloud computer task unavailable' }, { status: 503, headers })
}
