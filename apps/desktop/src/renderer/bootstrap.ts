import type { OnboardingComputer } from '@/lib/onboarding-steps'
import { withBasePath } from '@/lib/base-path'
import type { DesktopBootstrap as WireBootstrap } from '@/lib/desktop-rpc/wire'
import type { DesktopSession } from './host'
import { callAction, DesktopTransportError } from './rpc'
import type { DesktopPublicConfiguration } from './client-configuration'
import { markStartup } from '../startup'

export type AuthConfiguration = { googleEnabled: boolean; githubEnabled: boolean; emailEnabled: boolean } & Partial<DesktopPublicConfiguration>
export type DesktopBootstrap = AuthConfiguration & {
  user: DesktopSession['user'] | null
  session: DesktopSession['session'] | null
  onboarding?: { computer: OnboardingComputer }
  cacheWorkspace: WireBootstrap['cacheWorkspace']
  liveHomeWorkspaceId: WireBootstrap['liveHomeWorkspaceId']
  workspaceError?: string | true
}
export type BootstrapScope = 'authentication' | 'workspace'
export type AuthenticationBootstrap = Pick<DesktopBootstrap, 'user' | 'session' | 'googleEnabled' | 'githubEnabled' | 'emailEnabled'>

/** A system-browser PKCE page needs identity and login methods, never a
 * workspace authorization or an owner-evaluated feature snapshot. */
export async function readAuthentication(isCurrent?: () => boolean): Promise<AuthenticationBootstrap> {
  const [identity, configuration] = await Promise.all([
    callAction<DesktopSession | null>('desktop.session', [], isCurrent).catch(error => {
      if (error instanceof DesktopTransportError && error.code === 'desktop_session_expired') return null
      throw error
    }),
    readPublicConfiguration(),
  ])
  return { user: identity?.user ?? null, session: identity?.session ?? null,
    googleEnabled: configuration.googleEnabled, githubEnabled: configuration.githubEnabled, emailEnabled: configuration.emailEnabled }
}

async function readPublicConfiguration(): Promise<AuthConfiguration> {
  const response = await fetch(withBasePath('/api/desktop/config'), { cache: 'no-store', credentials: 'omit' })
  if (response.status === 401 && (await response.json().catch(() => null))?.error === 'web_auth_session_expired') {
    // The Web directory pins this browser to its revoked installation. The
    // sign-in screen offers that server's reconnect control without local providers.
    return { googleEnabled: false, githubEnabled: false, emailEnabled: false }
  }
  if (!response.ok) throw new DesktopTransportError('desktop_backend_unreachable', { status: response.status })
  return response.json() as Promise<AuthConfiguration>
}

/** One authenticated bootstrap replaces the server page's initial read. An
 * unsigned window only asks for public sign-in choices, never a bearer token. */
export async function readBootstrap(workspaceId?: string | null, isCurrent?: () => boolean): Promise<DesktopBootstrap> {
  markStartup('renderer.bootstrap.start')
  try { return await fetchBootstrap(workspaceId, isCurrent) }
  finally { markStartup('renderer.bootstrap.end') }
}

async function fetchBootstrap(workspaceId?: string | null, isCurrent?: () => boolean): Promise<DesktopBootstrap> {
  const requested = workspaceId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)
    ? workspaceId.toLowerCase()
    : undefined
  try {
    let value = await callAction<WireBootstrap>('desktop.bootstrap', requested ? [requested] : [], isCurrent)
    let workspaceError: string | true | undefined
    if (requested && value.requestedWorkspaceSelected === false) {
      // Back/Forward and pasted links use the same authenticated selection as the menu.
      // Never expose the previous workspace while the switch or its new bootstrap is pending.
      const result = await callAction<{ ok: true } | { ok: false; error: string }>('workspace.switchWorkspace', [requested], isCurrent)
      if (result.ok) value = await callAction<WireBootstrap>('desktop.bootstrap', [requested], isCurrent)
      else workspaceError = result.error
    }
    if (requested && value.requestedWorkspaceSelected !== undefined &&
      (!value.requestedWorkspaceSelected || value.cacheWorkspace?.workspaceId !== requested)) workspaceError ||= true
    const liveHomeWorkspaceId = typeof value.liveHomeWorkspaceId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.liveHomeWorkspaceId)
      && value.liveHomeWorkspaceId !== '00000000-0000-0000-0000-000000000000' ? value.liveHomeWorkspaceId : null
    return {
      user: value.user, session: value.session,
      ...(workspaceError ? { workspaceError } : {}),
      cacheWorkspace: workspaceError || (workspaceId && !requested) ? null : value.cacheWorkspace,
      liveHomeWorkspaceId: workspaceError || (workspaceId && !requested) ? null : liveHomeWorkspaceId,
      googleEnabled: value.googleEnabled, githubEnabled: value.githubEnabled, emailEnabled: value.emailEnabled,
      features: value.features, daemonPackageName: value.daemonPackageName,
      ...(value.onboarding ? { onboarding: { computer: value.computer } } : {}),
    }
  }
  catch (error) {
    if (!(error instanceof DesktopTransportError) || error.code !== 'desktop_session_expired') throw error
    const configuration = await readPublicConfiguration()
    return { ...configuration, user: null, session: null, cacheWorkspace: null, liveHomeWorkspaceId: null }
  }
}
