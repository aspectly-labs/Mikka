import { getTranslations } from '@/lib/intl/i18n-server'
import { RouteRequest, RouteResponse } from '@/lib/server-runtime/server'
import { withBasePath } from '@/lib/base-path'
import { isValidWorkspaceSlug } from '@/lib/workspace-slug'

/**
 * Legacy `/w/[slug]` compatibility redirect -> `/[slug]`.
 * Workspaces now resolve directly at `<origin>/<slug>`, matching Linear and Plane.
 * Old bookmarks and shared links redirect permanently to the clean top-level address.
 */
export async function GET(request: RouteRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  if (!isValidWorkspaceSlug(slug)) {
    const i18nText = await getTranslations()
    return new RouteResponse(i18nText('FeatureCopy.c_5893c8c0'), { status: 404, headers: { 'Cache-Control': 'private, no-store' } })
  }
  const target = new URL(withBasePath(`/${slug}`), request.url)
  const response = RouteResponse.redirect(target, 308)
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}
