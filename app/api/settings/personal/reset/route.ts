import type { z } from 'zod'
import { resetPersonalSettings } from '@/app/actions/settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { settingsResponse } from '@/lib/settings/http'
import { SETTINGS_REGISTRY, settingsResetInput, type SettingDefinition } from '@/lib/settings/registry'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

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

export const POST = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, PersonalResetBody, 'optional'>(
  {
    route: '/api/settings/personal/reset',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: personalResetBodySchema,
  },
  async ({ request, requestId, body }) => {
    const query = parseWorkspaceIdQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return settingsResponse(() => resetPersonalSettings(body, query.workspaceId))
  },
)
