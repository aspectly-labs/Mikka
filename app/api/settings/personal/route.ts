import { z } from 'zod'
import { getSettings, patchPersonalSettings } from '@/app/actions/settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { settingsResponse } from '@/lib/settings/http'
import { parseSettingsPatch, settingsPatchInput } from '@/lib/settings/registry'
import { workspaceIdQuery } from '@/lib/workspace-selection'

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

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/settings/personal',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: workspaceIdQuery,
  },
  async ({ request, requestId }) => {
    const workspaceId = workspaceIdQuery({ request })
    if (workspaceId === null) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => getSettings(workspaceId))
  },
)

export const PATCH = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, PersonalSettingsPatchBody, 'optional'>(
  {
    route: '/api/settings/personal',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: workspaceIdQuery,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: personalSettingsPatchSchema,
  },
  async ({ request, requestId, body }) => {
    const workspaceId = workspaceIdQuery({ request })
    if (workspaceId === null) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => patchPersonalSettings(body, workspaceId))
  },
)
