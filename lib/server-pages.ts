import { isSlackSettingsSection } from './slack/browser-return.ts'
import { selectedWorkspaceId } from './workspace-selection.ts'
import { extractWorkspaceSlug } from './workspace-slug.ts'

/** Authentication and app handoffs remain available on a server whose full
 * community UI is disabled. This is a presentation boundary, not permission
 * to bypass the existing API, session or workspace authorization. */
export type ServerPageKind = 'authentication' | 'github'

export function isInvitationPath(path: string): boolean {
  return /^\/(?:invite|organization-invite)\/[a-f0-9]{64}$/.test(path)
}

function serverPath(pathname: string) {
  return pathname.replace(/^\/mikka(?=\/|$)/, '').replace(/^\/(?:en|zh-CN)(?=\/|$)/, '') || '/'
}

export function serverPageKind(url: URL): ServerPageKind | null {
  const path = serverPath(url.pathname)
  if (['/sign-in', '/sign-up', '/forgot-password', '/reset-password', '/verify-email', '/device', '/oauth/consent', '/workspaces/new'].includes(path)
    || /^\/a\/[^/]+$/.test(path) || /^\/threads\/shared\/[^/]+$/.test(path)) return 'authentication'
  const kind = siteLinkKind(url)
  return kind === 'workspace' ? null : kind
}

/** These links require the issuing site's session for Workspace or integration actions. */
export function siteLinkKind(url: URL): ServerPageKind | 'workspace' | null {
  const path = serverPath(url.pathname)
  if (isInvitationPath(path) || /^\/w\/[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(path)
    || extractWorkspaceSlug(path) !== null) return 'authentication'
  const params = url.searchParams
  const section = params.get('section')
  const keys = [...params.keys()]
  if (new Set(keys).size !== keys.length) return null
  const workspace = params.has('workspace') && selectedWorkspaceId(params.get('workspace'))
  // External links belong to the sender's installation. In-app ?view= navigation
  // stays on the selected server and a resource URL cannot enable a disabled UI.
  if (path === '/' && (!params.has('workspace') || workspace)) {
    const target = keys.filter(key => key !== 'workspace')
    if (section === 'automations' && target.length === 2 && selectedWorkspaceId(params.get('automation'))) return 'workspace'
    if (target.length && target.every(key => ['issue', 'thread', 'artifact', 'bot'].includes(key) && selectedWorkspaceId(params.get(key)))) return 'workspace'
    if (workspace && (!params.has('bot') || selectedWorkspaceId(params.get('bot')))) {
      const size = target.length - Number(params.has('bot'))
      if (size === 1 && params.get('topup') === 'cancelled') return 'workspace'
      if (size === 2 && params.get('topup') === 'success' && params.get('session_id')) return 'workspace'
    }
  }
  if (path === '/settings' && section === 'billing' && workspace) {
    const topup = params.get('topup')
    if (keys.length === 3 && (params.get('billing_return') === '1' || topup === 'success' || topup === 'cancelled')) return 'authentication'
    if (keys.length === 4 && topup === 'success' && params.get('session_id')) return 'authentication'
    return null
  }
  const integration = path === '/settings' && isSlackSettingsSection(section)
  if (params.get('app') === 'slack') {
    const result = params.get('installation')
    if (integration && workspace
      && (result === null || ['connected', 'failed', 'cancelled'].includes(result))
      && keys.every(key => ['section', 'app', 'workspace', 'installation'].includes(key))) return 'authentication'
    if (path === '/' && section === 'plugins'
      && ((keys.length === 3 && result === 'failed')
        || (keys.length === 4 && result === 'connected' && selectedWorkspaceId(params.get('workspaceId'))))) return 'authentication'
    return null
  }
  if (params.get('app') !== 'github') return null
  const intent = params.get('intent'), result = params.get('github'), reason = params.get('reason')
  if (result !== null && result !== 'link-failed') return null
  if (integration && (!params.has('workspace') || workspace)
    && (reason === null || (result === 'link-failed' && reason === 'cancelled'))
    && keys.every(key => ['section', 'app', 'workspace', 'github', 'reason'].includes(key))) return 'github'
  if (path !== '/' || section !== 'plugins'
    || keys.some(key => !['section', 'app', 'intent', 'github', 'reason'].includes(key))) return null
  if (intent !== null && !/^ghi_[A-Za-z0-9_-]{43}$/.test(intent)) return null
  if (reason !== null && !['cancelled', 'account', 'expired', 'browser-account'].includes(reason)) return null
  return 'github'
}
