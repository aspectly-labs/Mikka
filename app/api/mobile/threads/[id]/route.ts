import { asc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { threadModelProjection } from '@/lib/context-usage'
import { threadReadReceipts } from '@/lib/thread-reads'
import { db, pool } from '@/lib/db'
import { readHumanControlTarget } from '@/lib/tenant-data/thread-bindings'
import { agentRuns, runChunks } from '@/lib/db/schema'
import { visibleRuns, readRunMessages } from '@/lib/agent-runs'
import { readRunChain } from '@/lib/threads/read'
import { sendThreadMessage } from '@/lib/thread-continue'
import { ActionFailureError } from '@/lib/action-error'
import { chainChunks, runIsActive, runIsWorking, threadItems } from '@/lib/issue-run-conversation'
import { isReadOnlyForHuman } from '@/lib/issue-threads'
import { json } from '@/lib/mobile-api'
import { parseThreadPageParams, sliceThreadItemsPage } from '@/lib/mobile-thread-pagination'
import { mobileThread } from '@/lib/mobile-threads'
import { defineRoute } from '@/lib/primitives/define-route'
import { runOutsideToken } from '@/lib/tokens/scope'
import { threadQuotaView } from '@/lib/run-quota-view'
import { threadLiveReferences } from '@/lib/live/panels'
import { workspacePool } from '@/lib/workspace-db'
import { enrichMobileThreadItems, extractThreadStepContext } from '@/lib/coordinator/mobile-tool-projection'

/**
 * `GET /api/mobile/threads/:id`: one thread as a conversation: agent replies, folded steps, what the person said.
 * Optional `?limit=<1..100>&before=<historyBefore>` pages older thread items backwards while keeping legacy full reads unchanged when omitted.
 */
export const GET = defineRoute<'mobile-or-session', 'pat-scoped', { id: string }>(
  {
    route: '/api/mobile/threads/[id]',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
  },
  async ({ request, params, user }) => {
    const page = parseThreadPageParams(new URL(request.url).searchParams)
    if (!page) return json({ error: 'invalidWindow' }, 400)
    const id = z.uuid().safeParse(params.id)
    if (!id.success || await runOutsideToken(user, id.data)) return json({ error: 'runNotFound' }, 404)
    const [thread, [run]] = await Promise.all([mobileThread(user.id, id.data), visibleRuns(user.id, { runIds: [id.data], limit: 1 })])
    if (!thread || !run) return json({ error: 'runNotFound' }, 404)
    // A restricted teammate projection has no agentId. Group chat has no work thread.
    const work = run.agentId && run.kind !== 'group_chat'
    const chain = work ? await readRunChain(pool, user.id, run.id) : null
    if (work && !chain) return json({ error: 'runNotFound' }, 404)
    const attempts = chain?.attempts
    const runIds = attempts ? attempts.slice(attempts.findIndex(attempt => attempt.runId === run.id)).map(attempt => attempt.runId) : [run.id]
    const live = attempts ? attempts.at(-1)!.status : run.status
    const readReceipts = run.agentId ? await threadReadReceipts(user.id, runIds) : []
    const rawChunks = run.agentId
      ? await db.select({ runId: runChunks.runId, seq: runChunks.seq, chunk: runChunks.chunk, at: runChunks.createdAt }).from(runChunks)
          .innerJoin(agentRuns, eq(agentRuns.id, runChunks.runId))
          .where(inArray(runChunks.runId, runIds)).orderBy(asc(agentRuns.createdAt), asc(runChunks.seq))
      : []
    const chunks = chainChunks(rawChunks)
    const messages = run.agentId ? await readRunMessages(user.id, runIds, { limit: null }) : []
    const allItems = await threadItems(
      chunks,
      messages.map(message => ({
        id: message.id,
        text: message.text,
        author: user.name,
        mine: true,
        at: message.createdAt,
        ...(message.systemEvent ? { systemEvent: message.systemEvent } : {}),
      })),
    )
    const paged = sliceThreadItemsPage(allItems, page)
    const items = paged.items
    // A run paused on its subscription's quota: when it resets and whether a key can take over (the web's ThreadQuotaPausedCard).
    const liveRunId = chain?.latestRunId ?? run.id
    const [model, { paused }, runs, delivery, control] = await Promise.all([
      run.agentId ? pool.query<{ selectedModel: string | null; servedModel: string | null }>(
        `SELECT ${threadModelProjection} FROM agent_runs latest WHERE latest.id=$1 AND latest."userId"=$2`, [liveRunId, user.id]) : undefined,
      run.agentId && live === 'paused' ? threadQuotaView(user.id, [liveRunId], liveRunId) : { paused: null },
      // Where each run's thread and run keys arrive (the web's thread panel listens to the same).
      threadLiveReferences(pool, workspacePool, runIds, user.id),
      chain ? import('@/lib/thread-delivery-queue').then(({ threadDeliveryView }) => threadDeliveryView(pool, user.id, chain.rootRunId, liveRunId)) : undefined,
      run.agentId ? readHumanControlTarget(db, user.id, liveRunId, chain?.rootRunId ?? run.id, run.issueId) : undefined,
    ])
    const canReply = Boolean(chain && control && !isReadOnlyForHuman(control))
    const sourceRuns = [...new Set(rawChunks.map(row => row.runId))]
    const versionAnchors = !canReply || !run.issueId ? {} : Object.fromEntries(items.flatMap(item => {
      if (item.kind === 'person') {
        const source = messages.find(row => row.id === item.id && row.editable)
        return source?.sourceRunId ? [[item.id, { runId: source.sourceRunId, key: item.id, operation: 'edit' }]] : []
      }
      if (item.kind !== 'agent') return []
      // Every chunk id is scoped to its run (chainChunks): the anchor is the run and the id the run gave the text.
      const part = item.id.slice('text:'.length)
      const source = sourceRuns.find(id => part.startsWith(id + ':'))
      return source ? [[item.id, { runId: source, key: part.slice(source.length + 1), operation: 'rerun' }]] : []
    }))
    const active = runIsActive(live)
    const stepContext = run.agentId && items.some(item => item.kind === 'steps')
      ? extractThreadStepContext(chunks)
      : undefined
    return json({ liveRunId, composerModel: model?.rows[0] ?? null, readReceipts, versionAnchors, delivery, issueId: run.issueId, threadRelation: control?.threadRelation ?? null, canReply, confirmedSubmissionIds: messages.flatMap(message => message.submissionId ? [message.submissionId] : []), live: { runs }, thread, active, working: runIsWorking(live), paused, summary: run.report && typeof run.report.summary === 'string' ? run.report.summary : null, error: run.error, items: enrichMobileThreadItems(items, { active, contextByCallId: stepContext }), historyBefore: paged.historyBefore, hasMore: paged.hasMore, totalItems: paged.totalItems })
  },
)

/** `POST /api/mobile/threads/:id` with `{ text }`: a message to the thread; the daemon delivers it, or an ended thread runs again. */
export const POST = defineRoute<'mobile-or-session', 'pat-scoped', { id: string }>(
  {
    route: '/api/mobile/threads/[id]',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
  },
  async ({ request, params, user }) => {
    const body = z.object({
      text: z.string().trim().min(1).max(10_000),
      sendAsText: z.boolean().optional(),
    }).safeParse(await request.json().catch(() => null))
    if (!body.success) return json({ error: 'messageRequired' }, 400)
    const id = params.id
    if (!z.uuid().safeParse(id).success) return json({ error: 'messageRequired' }, 400)
    if (await runOutsideToken(user, id)) return json({ error: 'runNotFound' }, 404)
    const chain = await readRunChain(pool, user.id, id)
    const target = await readHumanControlTarget(db, user.id, chain?.latestRunId ?? id, chain?.rootRunId ?? id)
    if (target && isReadOnlyForHuman(target)) return json({ error: 'threadCannotContinue' }, 400)
    if (!chain || !target) return json({ error: 'runNotFound' }, 400)
    let textToSend = body.data.text
    const { prepareThreadSlashMessage } = await import('@/lib/thread-commands')
    const prepared = await prepareThreadSlashMessage(pool, user.id, id, body.data.text, { sendAsText: body.data.sendAsText })
    if (prepared.kind === 'blocked') {
      return json({ error: 'commandBlocked', blocked: prepared.blocked }, 400)
    }
    const control = prepared.control
    if (!control && prepared.runtime) {
      const runtimeSkills = prepared.runtime.commands.filter(c => c._meta.source === 'skill').map(c => c.name)
      if (runtimeSkills.length) {
        const { resolveSkillMentionsForHarness } = await import('@mikka/protocol/slash-commands')
        const resolved = resolveSkillMentionsForHarness(prepared.runtime.harness, textToSend, runtimeSkills)
        if (resolved.text.length <= 10_000) textToSend = resolved.text
      }
    }
    try {
      // A working thread gets it as a message; an ended one runs again in the same thread (R-81).
      await sendThreadMessage(user.id, id, textToSend, 'user', undefined, undefined, undefined, control)
    } catch (error) {
      if (error instanceof ActionFailureError) return json({ error: error.code }, 400)
      throw error
    }
    return json({ queued: true }, 202)
  },
)
