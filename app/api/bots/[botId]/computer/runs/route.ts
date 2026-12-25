import { AgentProfileError } from '@/lib/factory/agent-profile-definition'
import { agentProfileReferenceSchema } from '@/lib/factory/agent-profile-reference'
import { AgentProfileAdmissionError } from '@/lib/factory/profile-admission'
import { cloudComputerRunsEnabled } from '@/lib/cloud-computer-flag'
import { z } from 'zod'
import { getTranslations } from '@/lib/intl/i18n-server'
import { AGENT_NAMES, agentHasNoModel, MODEL_SETTINGS_HREF } from '@/lib/agent-no-model'
import { pool } from '@/lib/db'
import { issueForUser } from '@/lib/issue-access'
import { tiptapToText } from '@/lib/tiptap-text'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { WorkspaceError } from '@/lib/workspace-error'
import { sameOriginMutationAllowed, workspaceErrorStatus } from '@/lib/http-security'
import { defineRoute } from '@/lib/primitives/define-route'
import { FactoryError } from '@/lib/factory/contract'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { TaskProviderAdmissionUnavailable } from '@/lib/cloud-computer/task-provider-admission'
import { latestThreadRunModel } from '@/lib/computer/run-model'
import { queueFactoryCloudRun } from '@/lib/factory/queue-cloud'

const inputSchema = z.object({ issueId: z.uuid(), harness: z.enum(['codex', 'claude_code']).optional(), profileId: agentProfileReferenceSchema.optional(), note: z.string().trim().max(10_000).optional(), needsSpec: z.boolean().optional(),
  // #3082: an explicit third-party provider selects the `cloud.eve_factory`
  // route; harness/profile are the native selection and stay mutually exclusive
  // with a provider choice.
  provider: z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9_.:/-]*$/i).optional(),
  model: z.string().trim().min(1).max(500).optional(), effort: z.string().trim().min(1).max(64).optional() }).strict()
  .refine(value => !(value.provider && (value.harness || value.profileId)), { message: 'provider or harness/profile, not both' })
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
  const raw = await request.text()
  if (raw.length > 12_000 || !z.uuid().safeParse(botId).success) return Response.json({ error: 'Invalid request' }, { status: 400, headers })
  let body: unknown
  try { body = JSON.parse(raw) } catch { return Response.json({ error: 'Invalid request' }, { status: 400, headers }) }
  const parsed = inputSchema.safeParse(body)
  if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400, headers })
  try {
    const [issue, context] = await Promise.all([issueForUser(session.user, parsed.data.issueId), loadWorkspaceContext(undefined, session.user)])
    if (!issue) return Response.json({ error: 'Task unavailable' }, { status: 404, headers })
    // One task, one thread (lib/thread-dispatch.ts): a task with a thread gets this as that thread's work.
    const { dispatchToTask, latestTaskRun } = await import('@/lib/thread-dispatch')
    const previousThread = await latestTaskRun(pool, session.user.id, parsed.data.issueId)
    const sourceEventId = previousThread && parsed.data.note ? await (await import('@/lib/factory/request-epoch')).recordOwnerFactoryContinuation(pool, session.user.id, previousThread.id, parsed.data.note) : undefined
    let eveDrive: (() => Promise<unknown>) | undefined
    const result = await dispatchToTask(session.user.id, parsed.data.issueId, {
      note: parsed.data.note, sourceEventId,
      // A new thread takes 优先使用的模型's first cloud entry for the Agent it names; the thread's next run keeps its own Agent and model.
      start: async (previous, note) => {
        if (parsed.data.provider) {
          // #3082: the explicit third-party route. Placement still reuses the
          // Bot's cloud runtime agent/device for the sponsored task machine;
          // the role model/provider is admitted by the adapter, never by the
          // Agent-Profile selection the native path uses.
          const { queueFactoryEveRun } = await import('@/lib/eve/factory/adapter')
          const { rows: [runtime] } = await pool.query('SELECT r."agentId",r."repoId",a."deviceId" FROM bot_cloud_runtimes r JOIN agents a ON a.id=r."agentId" WHERE r."botId"=$1 AND r."ownerId"=$2 AND r."workspaceId"=$3 ORDER BY r."createdAt" LIMIT 1', [botId, session.user.id, context.workspace.id])
          if (!runtime) throw new ComputerError(409, 'Bot computer task is unavailable')
          const deviceRepoId = previous?.remoteUrl ? (await (await import('@/lib/device-repositories')).ensureDeviceRepository(session.user.id, runtime.deviceId, previous.remoteUrl)).id : runtime.repoId
          const eve = await queueFactoryEveRun(pool, session.user.id, {
            ownerRequested: session.user.id === issue.userId, issueId: parsed.data.issueId, note, botId, sourceEventId,
            ...(parsed.data.needsSpec !== undefined ? { needsSpec: parsed.data.needsSpec } : {}),
            agentId: runtime.agentId, deviceRepoId,
            ...(previous ? { key: `thread:${previous.id}:${sourceEventId ?? crypto.randomUUID()}` } : {}),
            ...(previous ? { previousRunId: previous.id } : {}),
            provider: parsed.data.provider, ...(parsed.data.model ? { model: parsed.data.model } : {}), ...(parsed.data.effort ? { effort: parsed.data.effort } : {}),
          })
          eveDrive = eve.drive
          return { runId: eve.runId }
        }
        const scope = { ownerId: session.user.id, workspaceId: context.workspace.id, botId }
        const needsSpec = !previous && await (await import('@/lib/factory/task-dispatch')).factoryTaskNeedsSpec(pool, session.user.id, { issueId: issue.id, botId, needsSpec: parsed.data.needsSpec })
        let runModel: import('@/lib/computer/run-model').RunModel
        let harness: 'claude_code' | 'codex'
        if (previous) {
          if (!previous.cloud || previous.cloud.botId !== botId || (previous.harness !== 'claude_code' && previous.harness !== 'codex')) throw new ComputerError(409, 'threadModelUnavailable')
          const kept = await latestThreadRunModel(pool, session.user.id, parsed.data.issueId, previous.agentId)
          if (!kept || (parsed.data.harness && parsed.data.harness !== previous.harness) ||
            (parsed.data.profileId && parsed.data.profileId !== kept.agentProfile?.profileId)) throw new ComputerError(409, 'threadProfileMismatch')
          runModel = kept
          harness = previous.harness
        } else {
          // A new thread names its Agent; nothing picks one (decision 2026-11-17-1800).
          if (!parsed.data.harness) throw new ComputerError(409, 'agentRequired')
          const { resolveAgentProfileDispatch } = await import('@/lib/factory/agent-profile')
          const picked = await resolveAgentProfileDispatch(pool, scope, { issueId: issue.id, stage: needsSpec ? 'spec' : 'execute', note,
            profileId: parsed.data.profileId, location: 'cloud', cloudPurpose: 'desktop',
            asked: { harness: parsed.data.harness } })
          const target = picked.target
          if (target.kind === 'none' && agentHasNoModel(target.reason)) throw new AgentNoModelError(parsed.data.harness)
          if (target.kind !== 'cloud') throw new ComputerError(409, 'agentProfileUnavailable')
          harness = target.harness
          const ready = await (await import('@/lib/computer/auto-runtime')).ensureBotCloudRuntime(pool, { userId: session.user.id, workspaceId: context.workspace.id }, botId, { harness })
          if (!ready) throw new ComputerError(409, 'Bot computer task is unavailable')
          const source = target.entry.source
          const { bindAgentToConnection } = await import('@/lib/model-dispatch')
          const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
          runModel = { model: target.model, agentProfile: picked.agentProfile,
            modelDispatch: workerModelDispatchFromTarget(target, { mode: picked.selectionMode ?? (parsed.data.harness ? 'picked' : 'preference'), location: 'cloud', profileEffort: picked.agentProfile?.effort }),
            ...(source.kind === 'api_key' ? { apiKeyId: source.keyId } : source.kind === 'credits' ? {} : { subscriptionBindingId: await bindAgentToConnection(pool, scope, ready.agentId, harness, source.connectionId, target.model) }) }
        }
        const runtime = (await pool.query('SELECT r."agentId",r."repoId",a."deviceId" FROM bot_cloud_runtimes r JOIN agents a ON a.id=r."agentId" WHERE r."botId"=$1 AND r."ownerId"=$2 AND r."workspaceId"=$3 AND r.harness=$4', [botId, session.user.id, context.workspace.id, harness])).rows[0]
        if (!runtime) throw new ComputerError(409, 'Bot computer task is unavailable')
        const actor = { userId: session.user.id, workspaceId: context.workspace.id }
        await (await import('@/lib/computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, actor, { botId, agentId: runtime.agentId, harness, ...runModel, ...(previous?.remoteUrl ? { repo: previous.remoteUrl } : {}) })
        const deviceRepoId = previous?.remoteUrl ? (await (await import('@/lib/device-repositories')).ensureDeviceRepository(session.user.id, runtime.deviceId, previous.remoteUrl)).id : runtime.repoId
        return queueFactoryCloudRun(pool, actor, { ownerRequested: session.user.id === issue.userId, issueId: parsed.data.issueId, note, botId, sourceEventId, needsSpec, agentId: runtime.agentId, deviceRepoId, ...(previous?.botId === null ? {withoutBot:true} : {}), title: issue.title, body: tiptapToText(issue.content), ...(previous?.readOnly ? { readOnly: true } : {}), ...(previous ? { idempotencyKey: `thread:${previous.id}:${sourceEventId ?? crypto.randomUUID()}` } : {}), ...runModel, ...(previous ? { threadRunId: previous.id } : {}) })
      },
    })
    // #3082: the Eve route's machine opens lazily with its first role turn;
    // only the native thread machine needs an explicit start here.
    if (eveDrive) await eveDrive()
    else if ('runId' in result && result.thread !== 'message') {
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
    if (error instanceof AgentNoModelError) {
      const t = await getTranslations('Errors')
      return Response.json({ error: 'agentNoModel', message: t('agentNoModel', { agent: AGENT_NAMES[error.harness] }), href: MODEL_SETTINGS_HREF }, { status: 409, headers })
    }
    if (error instanceof AgentProfileError) return Response.json({ error: error.code }, { status: error.status, headers })
    if (error instanceof AgentProfileAdmissionError) return Response.json({ error: error.message }, { status: 409, headers })
    if (error instanceof FactoryError) return Response.json({ error: error.code }, { status: 409, headers })
    if (error instanceof TaskProviderAdmissionUnavailable) return Response.json({ error: error.message,
      code: 'task_provider_unavailable', provider: error.provider, retryable: true }, { status: error.status, headers })
    if (error instanceof ComputerError) return Response.json({ error: error.message }, { status: error.status, headers })
    if (error instanceof WorkspaceError) return Response.json({ error: error.code }, { status: workspaceErrorStatus(error), headers })
    return Response.json({ error: 'Cloud computer task unavailable' }, { status: 503, headers })
  }
})
