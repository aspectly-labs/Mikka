import { getTranslations } from '@/lib/intl/i18n-server'
import { routeJson } from '@/lib/primitives/define-route'
import type { WorkspaceError } from '@/lib/workspace-error'

export async function teamAuthRequired() {
  return routeJson({ error: (await getTranslations())('Errors.authRequired') }, 401)
}

export async function teamWorkspaceDenied(error: WorkspaceError) {
  const i18nText = await getTranslations()
  const key = `Errors.${error.code}` as never
  return routeJson({ error: i18nText.has(key) ? i18nText(key) : error.message }, 403)
}
