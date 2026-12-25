import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db, pool, withDatabaseTransaction } from '@/lib/db'
import { bots } from '@/lib/db/schema'
import { updateOwnedBot } from '@/lib/bot-update'
import { ActionFailureError } from '@/lib/action-error'
import { ACCEPTED_BOT_SHAPES, BOT_NAME_MAX, isStoredBotColor } from '@/lib/bot-shapes'
import { BOT_DEFAULT_AGENTS, botAliasSchema, botRunsOnSchema } from '@/lib/bot-settings'
import { taskDestinationSchema } from '@/lib/task-destination'
import { MODEL_ROUTING_EFFORTS } from '@/lib/model-routing'
import { botRoute } from '@/lib/bot-route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

const patchSchema = z.object({
  name: z.string().trim().min(1).max(BOT_NAME_MAX).optional(),
  color: z.string().refine(isStoredBotColor).optional(),
  shape: z.enum(ACCEPTED_BOT_SHAPES).optional(),
  publicRole: z.string().trim().max(2000).optional(),
  alias: botAliasSchema.nullable().optional(),
  environmentId: z.uuid().nullable().optional(),
  crewTarget: taskDestinationSchema.nullable().optional(),
  defaultAgent: z.enum(BOT_DEFAULT_AGENTS).nullable().optional(),
  defaultProfileId: z.uuid().nullable().optional(),
  runsOn: botRunsOnSchema.nullable().optional(),
  effort: z.enum(MODEL_ROUTING_EFFORTS).nullable().optional(),
  visibility: z.enum(['shared', 'private']).optional(),
  subscribers: z.array(z.string().min(1).max(128)).max(200).optional(),
}).strict().refine(
  value => Object.values(value).some(field => field !== undefined),
  { message: 'At least one field must be provided' },
)

type BotPatchBody = z.infer<typeof patchSchema>

const botNotFoundOnWorkspaceError = () => routeJson({ error: 'botNotFound' }, 404)

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

function validWorkspaceIdQuery(request: Request): boolean {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length === 0) return true
  if (all.length > 1) return false
  return selectedWorkspaceId(all[0]) !== null
}

/** The owner's Bot: its look and Captain settings (GET), or a change to them (PATCH). */
function handle(request: Request, params: { botId: string }, parsedPatch?: BotPatchBody) {
  return botRoute(request, Promise.resolve(params), async ({ userId, workspaceId, botId }) => {
    const owner = { ownerId: userId, workspaceId }
    const store = await import('@/lib/bot-settings-store')
    const access = await import('@/lib/bot-access')
    const actor = { userId, workspaceId }
    if (request.method === 'PATCH') {
      if (!parsedPatch) throw new ActionFailureError('validationGeneric')
      const { effort, visibility, subscribers, ...fields } = parsedPatch
      if (!Object.keys(fields).length && effort === undefined && !visibility && !subscribers) throw new ActionFailureError('validationGeneric')
      // One change, one transaction: a refused part leaves the Bot as it was.
      await withTaskWorkspace(userId, workspaceId, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
        if (Object.keys(fields).length) await updateOwnedBot(owner, { botId, ...fields })
        if (effort !== undefined) await store.setBotModelEffort(owner, botId, effort)
        if (visibility) await access.setBotVisibility(actor, botId, visibility, tx)
        if (subscribers) await access.setBotSubscribers(actor, botId, subscribers)
      })))
    }
    const [bot] = await db.select({ id: bots.id, name: bots.name, color: bots.color, shape: bots.shape, publicRole: bots.publicRole }).from(bots)
      .where(and(eq(bots.id, botId), eq(bots.ownerId, userId), eq(bots.workspaceId, workspaceId))).limit(1)
    const settings = bot ? await store.readOwnedBotSettings(pool, owner, botId) : null
    if (!bot || !settings) throw new ActionFailureError('botNotFound')
    return { ...bot, ...settings, ...(await access.botAccess(actor, botId)) }
  })
}

export const GET = defineRoute<'session', 'pat-scoped', { botId: string }>(
  {
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    onWorkspaceError: botNotFoundOnWorkspaceError,
  },
  ({ request, params, requestId }) => {
    if (!validWorkspaceIdQuery(request)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return handle(request, params)
  },
)

export const PATCH = defineRoute<'session', 'pat-scoped', { botId: string }, unknown, BotPatchBody, 'optional'>(
  {
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    onWorkspaceError: botNotFoundOnWorkspaceError,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: patchSchema,
  },
  ({ request, params, requestId, body }) => {
    if (!validWorkspaceIdQuery(request)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return handle(request, params, body)
  },
)
