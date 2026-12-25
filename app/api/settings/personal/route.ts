import { z } from 'zod'
import { getSettings, patchPersonalSettings } from '@/app/actions/settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { settingsResponse } from '@/lib/settings/http'
import { parseSettingsPatch, settingsPatchInput } from '@/lib/settings/registry'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

const personalSettingsPatchSchema = settingsPatchInput.superRefine((raw, ctx) => {
  try {
    parseSettingsPatch('personal', raw)
  } catch (error) {
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) {
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
      }
      return
    }
    ctx.addIssue({ code: 'custom', path: ['values'], message: 'Invalid settings patch' })
  }
})

type PersonalSettingsPatchBody = z.infer<typeof personalSettingsPatchSchema>

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

function parseWorkspaceIdQuery(request: Request): { ok: true; workspaceId: string | undefined } | { ok: false } {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length === 0) return { ok: true, workspaceId: undefined }
  if (all.length > 1) return { ok: false }
  const normalized = selectedWorkspaceId(all[0])
  return normalized ? { ok: true, workspaceId: normalized } : { ok: false }
}

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/settings/personal',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
  },
  async ({ request, requestId }) => {
    const query = parseWorkspaceIdQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => getSettings(query.workspaceId))
  },
)

export const PATCH = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, PersonalSettingsPatchBody, 'optional'>(
  {
    route: '/api/settings/personal',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: personalSettingsPatchSchema,
  },
  async ({ request, requestId, body }) => {
    const query = parseWorkspaceIdQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => patchPersonalSettings(body, query.workspaceId))
  },
)
