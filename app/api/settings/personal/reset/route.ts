import type { z } from 'zod'
import { resetPersonalSettings } from '@/app/actions/settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { settingsResponse } from '@/lib/settings/http'
import { SETTINGS_REGISTRY, settingsResetInput, type SettingDefinition } from '@/lib/settings/registry'
import { workspaceIdQuery } from '@/lib/workspace-selection'

const PERSONAL_RESET_GROUPS = new Set(
  Object.values(SETTINGS_REGISTRY)
    .filter((field: SettingDefinition) => field.scope.includes('personal') && field.personalOverride && Boolean(field.writeAccess.personal))
    .map(field => field.group),
)

const personalResetBodySchema = settingsResetInput.refine(
  value => PERSONAL_RESET_GROUPS.has(value.group),
  { path: ['group'], message: 'Unknown personal settings group' },
)

type PersonalResetBody = z.infer<typeof personalResetBodySchema>

export const POST = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, PersonalResetBody, 'optional'>(
  {
    route: '/api/settings/personal/reset',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: workspaceIdQuery,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: personalResetBodySchema,
  },
  async ({ request, requestId, body }) => {
    const workspaceId = workspaceIdQuery({ request })
    if (workspaceId === null) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => resetPersonalSettings(body, workspaceId))
  },
)
