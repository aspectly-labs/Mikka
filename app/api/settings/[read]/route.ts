import { RouteResponse } from '@/lib/server-runtime/server'
import type { ApiSession } from '@/lib/api-auth'
import { isPatSession } from '@/lib/http-security'
import { defineRoute } from '@/lib/primitives/define-route'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import { selectedWorkspaceId } from '@/lib/workspace-selection'
import { WorkspaceError } from '@/lib/workspace-error'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { singleFlight } from '@/lib/single-flight'
import { getPasswordStatus, listSessions } from '@/app/actions/account'
import { getPreferences } from '@/app/actions/preferences'
import { getIssuePrefixState } from '@/app/actions/issue-prefix'
import { cacheReadAction } from '@/lib/cache-read-action'
import { listActivity, listSavedLogins } from '@/app/actions/settings-activity'
import { getWorkspaceDeletionImpact, getWorkspaceGeneral, getWorkspaceTransferTargets } from '@/app/actions/workspace-settings'
import { getAppPolicy } from '@/app/actions/app-policy'
import { getCreditShare, getPaymentDesignation, getSharePolicy } from '@/app/actions/personal-policy'
import { getE2BKeyCapability, listSecrets } from '@/app/actions/workspace-secrets'
import { getUsage } from '@/app/actions/usage'
import { cardVerificationStatus, getBilling, getCreditBilling } from '@/app/actions/billing'
import { listAuditLog } from '@/app/actions/audit-log'
import { getModelOrder } from '@/app/actions/model-order'
import { listBots, listWorkspaceBots } from '@/app/actions/bots'
import { getApiKeys } from '@/app/actions/model-api-keys'
import { listEnvironments } from '@/app/actions/environments'
import { getThreadTitleSettings } from '@/app/actions/thread-title-settings'
import { getIssueStates } from '@/app/actions/issue-states'
import { auditScopeQuery } from '@/lib/audit/cursor'

/** Each action applies its own session, workspace and administrator checks. */
const READS = {
  password: () => getPasswordStatus(),
  sessions: () => listSessions(),
  preferences: () => getPreferences(),
  'issue-prefix': () => getIssuePrefixState(),
  'saved-logins': () => listSavedLogins(),
  activity: (_, query) => listActivity({ filter: (query.get('filter') ?? undefined) as NonNullable<Parameters<typeof listActivity>[0]>['filter'], cursor: query.get('cursor') }),
  'workspace-general': workspaceId => getWorkspaceGeneral(workspaceId),
  'transfer-targets': workspaceId => getWorkspaceTransferTargets(workspaceId),
  'deletion-impact': workspaceId => getWorkspaceDeletionImpact(workspaceId),
  'app-policy': workspaceId => getAppPolicy(workspaceId),
  'share-policy': workspaceId => getSharePolicy(workspaceId),
  // 团队工作区专属 (#838, 决定 2310): 个人工作区视图里这两项不出现，函数返回成员视角的空值。
  'payment-designation': workspaceId => getPaymentDesignation(workspaceId),
  'credit-share': workspaceId => getCreditShare(workspaceId),
  secrets: workspaceId => listSecrets(workspaceId),
  // The E2B row needs canEdit as well as the key's state.
  'e2b-key': workspaceId => getE2BKeyCapability(workspaceId),
  usage: (workspaceId, query) => getUsage(query.get('month') ?? undefined, workspaceId),
  billing: workspaceId => getBilling(workspaceId),
  'credit-billing': workspaceId => getCreditBilling(workspaceId),
  'card-verification': workspaceId => cardVerificationStatus(workspaceId),
  // listWorkspaceAudit validates the filter and cursor.
  // 模型与订阅: the allowed models in order and 运行位置 (decision 2026-11-02-1400).
  'model-order': workspaceId => getModelOrder(workspaceId),
  bots: workspaceId => listBots(workspaceId),
  'workspace-bots': workspaceId => listWorkspaceBots(workspaceId),
  'api-keys': workspaceId => getApiKeys(workspaceId),
  environments: workspaceId => listEnvironments(workspaceId),
  // The workspace's task states (decision 2026-11-19-2115): the settings page, the board and every status picker.
  'issue-states': workspaceId => getIssueStates(workspaceId),
  // Capy's "Thread titles": the workspace's and the reader's own naming settings.
  'thread-titles': workspaceId => getThreadTitleSettings(workspaceId),
  audit: (workspaceId, query) => listAuditLog({ ...auditScopeQuery(query), cursor: query.get('cursor') } as Parameters<typeof listAuditLog>[0], workspaceId),
} satisfies Record<string, (workspaceId: string | undefined, query: URLSearchParams) => Promise<unknown>>

/**
 * Each request is authorized on its own: its session and, for a workspace read,
 * its membership and role in that workspace (a removed member resolves elsewhere
 * or is refused). Identical concurrent reads with the same authorization share
 * one read, which still runs its own checks. Any failure here reads unshared.
 */
async function shareKey(read: string, query: URLSearchParams, session: ApiSession, workspaceId: string | undefined) {
  // The same account's devices mark different sessions as current. This read
  // has request/session-specific output, not just an account/workspace input.
  // Workspace-scoped PATs never join an owner's in-flight human session read.
  if (read === 'sessions' || isPatSession(session)) return null
  try {
    const { user } = session
    const normalizedQuery = query.toString()
    if (ACCOUNT_READS.has(read)) return ['/api/settings', read, user.id, normalizedQuery]
    const { loadWorkspaceContext } = await import('@/lib/workspace-access')
    const context = await loadWorkspaceContext(workspaceId, user)
    return ['/api/settings', read, user.id, context.workspace.id, context.role, normalizedQuery]
  } catch (error) {
    if (!(error instanceof WorkspaceError)) {
      console.warn('[settings] Failed to derive single-flight share key; reading unshared', {
        read,
        ...safeErrorSummary(error),
      })
    }
    return null
  }
}

/** Reads of the signed-in account alone, with no workspace input. */
const ACCOUNT_READS = new Set<string>(['password', 'preferences', 'issue-prefix', 'saved-logins', 'activity'])

export const GET = defineRoute<'session', 'pat-scoped', { read: string }>(
  {
    route: '/api/settings/[read]',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ request, params }) =>
      !Object.hasOwn(READS, params.read) || ACCOUNT_READS.has(params.read) || params.read === 'sessions'
        ? undefined
        : new URL(request.url).searchParams.get('workspace'),
  },
  async ({ request, params, session, tokenWorkspaceId, requestedWorkspaceId, assertWorkspaceAllowed }) => {
    const { read } = params
    if (!Object.hasOwn(READS, read)) return RouteResponse.json({ error: 'notFound' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })
    const query = new URL(request.url).searchParams
    let workspaceId: string | undefined
    // Actions re-auth with Better Auth, which ignores mkp_ and falls through to
    // the Cookie. Without ?workspace=, they would load the cookie home instead of
    // the PAT pin. Forward the already-fenced tenant so a PAT+Cookie request
    // cannot read another workspace of the same account.
    if (!ACCOUNT_READS.has(read) && read !== 'sessions') {
      if (tokenWorkspaceId) {
        const pinned = requestedWorkspaceId ?? selectedWorkspaceId(tokenWorkspaceId)
        if (!pinned) throw new WorkspaceError('workspaceAccessDenied')
        assertWorkspaceAllowed(pinned)
        workspaceId = pinned
      } else if (query.get('workspace')) {
        workspaceId = requestedWorkspaceId ?? undefined
      }
      if (workspaceId) query.set('workspace', workspaceId)
      else query.delete('workspace')
    }
    const body = await cacheReadAction(() => withDatabaseOperation(`/api/settings/${read}`, async () => {
      const run = (): Promise<unknown> => READS[read as keyof typeof READS](workspaceId, query)
      const key = await shareKey(read, query, session, workspaceId)
      return key ? singleFlight(key, run) : run()
    }))
    const code = body && typeof body === 'object' && 'error' in body ? body.error : undefined
    const status = code === 'authRequired' ? 401 : code === 'workspaceAccessDenied' || code === 'workspaceMembershipSuspended' ? 403 : 200
    return RouteResponse.json(body ?? null, { status, headers: { 'Cache-Control': 'private, no-store' } })
  },
)
