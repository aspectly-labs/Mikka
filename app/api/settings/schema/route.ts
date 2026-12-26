import { getSettingsSchema } from '@/app/actions/settings'
import { settingsResponse } from '@/lib/settings/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session', 'none'>(
  {
    route: '/api/settings/schema',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  () => settingsResponse(getSettingsSchema),
)
