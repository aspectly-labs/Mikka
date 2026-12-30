import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { pool } from '@/lib/db'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { secretsKey } from '@/lib/secrets/crypto'
import { installPlatform, selectableSlackChannel, slackChannels, uninstallSlack } from '@/lib/slack/install-provider'
import {
  installationCredential,
  installationStatus,
  startInstall,
  unlinkMember,
  uninstallForWorkspace,
  updatePreferences,
} from '@/lib/slack/installation-store'
import { sameOriginMutationAllowed } from '@/lib/http-security'
import {
  DEFAULT_MAX_BODY_BYTES,
  defineRoute,
  type RouteContext,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { runtimeEnv } from '@/lib/env/server'

const ALLOWED_GET_QUERY_KEYS = new Set(['workspaceId', 'channels'])

const channelsQuerySchema = z.enum(['0', '1'])
const coordinates = { workspaceId: z.uuid(), viewerId: z.string().min(1).max(256) }
const slackMutationBodySchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('connect'), ...coordinates }).strict(),
  z.object({ operation: z.literal('unlink'), ...coordinates }).strict(),
  z.object({ operation: z.literal('uninstall'), ...coordinates }).strict(),
  z
    .object({
      operation: z.literal('configure'),
      ...coordinates,
      enabled: z.boolean(),
      watched: z.array(z.string().refine(selectableSlackChannel)).max(100),
    })
    .strict(),
])

type SlackMutationBody = z.infer<typeof slackMutationBodySchema>

function slackUnavailableResponse(
  code: 'slackUnavailable' | 'slackProviderUnavailable',
  requestId: string,
): Response {
  const contract = {
    ...toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }),
    requestId,
  }
  return routeJson(attachErrorContract({ error: code, requestId }, contract), 503)
}

async function slackSettings(
  { user, requestId, assertWorkspaceAllowed }: Pick<RouteContext<'session', 'pat-scoped'>, 'user' | 'requestId' | 'assertWorkspaceAllowed'>,
  input: SlackMutationBody | { operation: 'read'; workspaceId: string; includeChannels: boolean },
) {
  const workspace = input.workspaceId
  assertWorkspaceAllowed(workspace)
  const platform = installPlatform()
  const owner = user.id
  try {
    return await withTaskWorkspace(user, workspace, async (_, tx) => {
      if (!platform) {
        if (input.operation === 'read') {
          return routeJson({
            configured: false,
            installation: null,
            viewerId: owner,
            workspaceId: workspace,
            channels: [],
          })
        }
        return slackUnavailableResponse('slackUnavailable', requestId)
      }
      const name = platform.appId
      const [member] = await tx
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace),
            eq(workspaceMembers.userId, owner),
            eq(workspaceMembers.status, 'active'),
          ),
        )
        .limit(1)
      if (!member && input.operation !== 'read') {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
      }
      const admin = member?.role === 'admin'
      const existing = await installationStatus(pool, name, owner, workspace)

      if (input.operation === 'read') {
        const metadata =
          input.includeChannels && existing?.slackUserId && !existing.revoking
            ? await slackChannels(
                await installationCredential(pool, { app: name, owner, workspace }, { settings: true }),
                existing.slackUserId,
              )
            : []
        return routeJson({
          configured: true,
          viewerId: owner,
          workspaceId: workspace,
          installation: existing
            ? {
                teamName: existing.teamName,
                connected: existing.connected,
                enabled: existing.enabled,
                watched: existing.watched,
                canUninstall: existing.canUninstall || admin,
                revoking: existing.revoking,
              }
            : null,
          channels: metadata,
        })
      }
      if (input.operation === 'connect') {
        secretsKey()
        const handoff = await startInstall(pool, owner, workspace, 'handoff')
        return routeJson({ intent: handoff })
      }
      if (input.operation === 'unlink') {
        await unlinkMember(pool, name, owner, workspace)
        return routeJson({ ok: true })
      }
      if (input.operation === 'uninstall') {
        const ok = await uninstallForWorkspace(
          pool,
          name,
          owner,
          workspace,
          token => uninstallSlack(platform, token),
          runtimeEnv(),
          admin,
        )
        return ok ? routeJson({ ok: true }) : slackUnavailableResponse('slackProviderUnavailable', requestId)
      }
      const watched = [...new Set(input.watched)]
      const additions = watched.filter(id => !existing?.watched.includes(id))
      if (additions.length) {
        if (!existing?.slackUserId) {
          return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
        }
        const available = await slackChannels(
          await installationCredential(pool, { app: name, owner, workspace }, { settings: true }),
          existing.slackUserId,
        )
        const allowed = new Set(available.map(channel => channel.id))
        if (additions.some(id => !allowed.has(id))) {
          return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'watched' })
        }
      }
      await updatePreferences(pool, name, owner, workspace, input.enabled, watched)
      return routeJson({ ok: true })
    })
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (code === 'workspaceAccessDenied' || code === 'slackInstallNotAuthorized') {
      return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), { requestId })
    }
    return slackUnavailableResponse('slackUnavailable', requestId)
  }
}

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/integrations/slack',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
  },
  async ctx => {
    const { request, requestId } = ctx
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      if (!ALLOWED_GET_QUERY_KEYS.has(key)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key })
      }
    }
    const workspaceValues = searchParams.getAll('workspaceId')
    if (workspaceValues.length !== 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const parsedWorkspace = z.uuid().safeParse(workspaceValues[0])
    if (!parsedWorkspace.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const channelValues = searchParams.getAll('channels')
    if (channelValues.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'channels' })
    }
    let includeChannels = false
    if (channelValues.length === 1) {
      const parsedChannels = channelsQuerySchema.safeParse(channelValues[0])
      if (!parsedChannels.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'channels' })
      }
      includeChannels = parsedChannels.data === '1'
    }

    return slackSettings(ctx, { operation: 'read', workspaceId: parsedWorkspace.data, includeChannels })
  },
)

export const POST = defineRoute<'human-session-only', 'pat-scoped', Record<string, string>, unknown, SlackMutationBody>(
  {
    route: '/api/integrations/slack',
    auth: 'human-session-only',
    onAuthFailure: (reason, { requestId }) => reason === 'unauthenticated'
      ? routeJson({ error: 'authRequired' }, 401)
      : routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), { requestId }),
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: slackMutationBodySchema,
    onOriginFailure: () => routeJson({ error: 'originRejected' }, 403),
  },
  async ctx => {
    const { request, session, body, requestId } = ctx
    if (!sameOriginMutationAllowed(request)) {
      return routeJson({ error: 'originRejected' }, 403)
    }
    if (body.viewerId !== session.user.id) {
      return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), { requestId })
    }

    return slackSettings(ctx, body)
  },
)
