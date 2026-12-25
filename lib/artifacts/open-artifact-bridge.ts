import 'server-only'
import { createHash } from 'node:crypto'
import {
  isValidOpenArtifactExternalId,
  type OpenArtifactBridgeRequest,
  type OpenArtifactIdentity,
  type OpenArtifactRole,
  type OpenArtifactWakeClassification,
  type OpenArtifactWakeRequest,
  type OpenArtifactWakeResponse,
  type OpenArtifactWakeSender,
} from '@mikka/protocol/open-artifact'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'
import type { CoordinatorEventInput } from '@/lib/coordinator-events'
import {
  defaultOpenArtifactBridgeDeps,
  safeBridgeErrorCode,
  type IndexedOpenArtifactRow,
  type LiveArtifactShareRow,
  type OpenArtifactBridgeDeps,
} from './open-artifact-deps'
import {
  OPEN_ARTIFACT_BRIDGE_MAX_BODY_BYTES,
  signOpenArtifactBridgePayload,
  verifyOpenArtifactBridgeHttpRequest,
  verifyOpenArtifactBridgeSignature,
  type VerifiedOpenArtifactBridgeRequest,
} from './open-artifact-signature'
import { artifactChanged } from '@/lib/live/artifacts'
import {
  runOpenArtifactCatalogSync,
  shouldApplyOpenArtifactDeletedSync,
} from './open-artifact-sync'

export {
  OPEN_ARTIFACT_BRIDGE_MAX_BODY_BYTES,
  shouldApplyOpenArtifactDeletedSync,
  signOpenArtifactBridgePayload,
  verifyOpenArtifactBridgeHttpRequest,
  verifyOpenArtifactBridgeSignature,
  type IndexedOpenArtifactRow,
  type LiveArtifactShareRow,
  type OpenArtifactBridgeDeps,
  type VerifiedOpenArtifactBridgeRequest,
}

export function syncOpenArtifactCatalog(input: Extract<OpenArtifactBridgeRequest, { action: 'sync' }>) {
  return runOpenArtifactCatalogSync(input, artifactChanged)
}

export const OPEN_ARTIFACT_WAKE_TEXT_MAX = 4000

const SHARE_PREFIX = 'mks_'
const PAT_BEARER_PATTERN = /^Bearer\s+mkp_/i
const CREATE_GUARD_ACTIONS = new Set(['create', 'artifact.create'])
const SHARE_GUARD_ACTIONS = new Set(['share', 'share.create', 'share.update', 'artifact.share'])
const OWNER_MUTATION_GUARD_ACTIONS = new Set(['update', 'edit', 'delete', 'artifact.update', 'artifact.delete'])
const COMMENT_GUARD_ACTIONS = new Set(['comment', 'request', 'artifact.comment'])

const SHARE_VISIBILITY_ALIASES: Readonly<Record<string, 'private' | 'workspace' | 'link'>> = {
  private: 'private', owner: 'private', none: 'private',
  workspace: 'workspace', team: 'workspace', org: 'workspace', organization: 'workspace',
  link: 'link', public: 'link', anyone: 'link', anyone_with_link: 'link',
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

// --- Pure Policy & Fencing Helpers -------------------------------------------

/**
 * Strictly fences Open Artifact wake senders so collaborator or system events
 * can NEVER impersonate an owner prompt/turn.
 *
 * Only `from.kind === 'owner'` with a verified non-empty `from.subject` matching
 * the artifact's Neon PG `ownerUserId` classifies as `'owner_turn'`.
 */
export function classifyOpenArtifactWake(
  ownerUserId: string,
  from: OpenArtifactWakeSender,
): OpenArtifactWakeClassification {
  if (
    from.kind === 'owner'
    && typeof from.subject === 'string'
    && from.subject.length > 0
    && from.subject === ownerUserId
  ) {
    return 'owner_turn'
  }
  return 'fenced_notice'
}

export function sanitizeArtifactWakeText(raw: string): string {
  return raw
    .replace(/<\/?artifact_comment\b[^>]*>/gi, '[removed tag]')
    .trim()
    .slice(0, OPEN_ARTIFACT_WAKE_TEXT_MAX)
}

/**
 * Enforces workspace artifact sharing defaults fail-closed.
 * When workspace policy is `private`, external/workspace links are denied;
 * when workspace policy is `workspace`, anonymous public/link shares are denied.
 */
export function evaluateShareGuardPolicy(
  workspaceDefault: 'private' | 'workspace' | 'link',
  requestedVisibility: unknown,
): { allow: true } | { allow: false; deny: string } {
  const requested = requestedVisibility === undefined
    ? workspaceDefault
    : typeof requestedVisibility === 'string'
      ? SHARE_VISIBILITY_ALIASES[requestedVisibility.trim().toLowerCase()] ?? null
      : null
  if (!requested) return { allow: false, deny: 'Unsupported share visibility.' }
  if (workspaceDefault === 'private' && requested !== 'private') {
    return { allow: false, deny: 'Workspace policy restricts artifact sharing to private.' }
  }
  if (workspaceDefault === 'workspace' && requested === 'link') {
    return { allow: false, deny: 'Workspace policy restricts artifact sharing to workspace members.' }
  }
  return { allow: true }
}

// --- Bridge Actions ----------------------------------------------------------

export type AuthenticateBridgeResult =
  | { ok: true; identity: OpenArtifactIdentity }
  | { ok: false }

export async function authenticateOpenArtifact(
  input: Extract<OpenArtifactBridgeRequest, { action: 'authenticate' }>,
  deps: Partial<OpenArtifactBridgeDeps> = {},
): Promise<AuthenticateBridgeResult> {
  const cookie = input.cookieHeader?.trim()
  const authorization = input.authorizationHeader?.trim()
  // Personal Access Tokens are pinned to a single workspace; never admit them
  // into the browser-session Open Artifact host where the pin would be dropped.
  if (authorization && PAT_BEARER_PATTERN.test(authorization)) return { ok: false }
  if (!cookie && !authorization) return { ok: false }

  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  if (authorization) headers.set('authorization', authorization)

  const getSession = deps.getSession ?? defaultOpenArtifactBridgeDeps.getSession
  try {
    const session = await getSession(headers)
    if (!session?.user?.id) return { ok: false }
    if (
      session.tokenId
      || session.tokenWorkspaceId
      || session.user[tokenWorkspace]
      || (session.user[enterprisePrincipal] && session.user[enterprisePrincipal].kind !== 'session')
    ) {
      return { ok: false }
    }
    return {
      ok: true,
      identity: {
        subject: session.user.id,
        ...(session.user.email ? { email: session.user.email } : {}),
        ...(session.user.name ? { name: session.user.name } : {}),
        ...(session.user.image ? { avatar: session.user.image } : {}),
      },
    }
  } catch (error) {
    console.warn('open_artifact_bridge_auth_failed', {
      name: error instanceof Error ? error.name : 'Error',
      code: safeBridgeErrorCode(error, 'auth_failed'),
    })
    return { ok: false }
  }
}

export interface AuthorizeBridgeResult {
  ok: true
  role: OpenArtifactRole | null
  artifactId?: string
  workspaceId?: string
}

function normalizeAuthenticatedSubject(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() || null
  if (!trimmed || trimmed === 'anonymous' || trimmed === 'guest' || trimmed.startsWith('guest:')) return null
  return trimmed
}

const grant = (row: { id: string; workspaceId: string }, role: OpenArtifactRole): AuthorizeBridgeResult =>
  ({ ok: true, role, artifactId: row.id, workspaceId: row.workspaceId })

export async function authorizeOpenArtifact(
  input: Extract<OpenArtifactBridgeRequest, { action: 'authorize' }>,
  deps: Partial<OpenArtifactBridgeDeps> = {},
): Promise<AuthorizeBridgeResult> {
  if (!isValidOpenArtifactExternalId(input.externalId)) return { ok: true, role: null }
  const d = { ...defaultOpenArtifactBridgeDeps, ...deps }

  const row = await d.findArtifactByExternalId(input.externalId)
  if (!row || !row.workspaceId) return { ok: true, role: null }
  const bound = { id: row.id, workspaceId: row.workspaceId }

  const subject = normalizeAuthenticatedSubject(input.subject)
  const shareToken = input.shareToken?.trim() || null

  if (subject) {
    const memberOfWorkspace = (await d.activeWorkspaceIdsForUser(subject, row.workspaceId)).includes(row.workspaceId)
    if (memberOfWorkspace && subject === row.userId) return grant(bound, 'owner')

    if (shareToken?.startsWith(SHARE_PREFIX)) {
      const share = await d.findLiveShareByToken(row.id, sha256Hex(shareToken))
      if (!share) return { ok: true, role: null }
      if (share.visibility === 'private') {
        return memberOfWorkspace && subject === share.createdBy ? grant(bound, 'owner') : { ok: true, role: null }
      }
      if (share.visibility === 'workspace') {
        return memberOfWorkspace && await d.isActiveShareIssuer(share.createdBy, row.workspaceId)
          ? grant(bound, 'commenter')
          : { ok: true, role: null }
      }
      if (share.visibility === 'link') {
        return await d.isActiveShareIssuer(share.createdBy, row.workspaceId)
          ? grant(bound, 'viewer')
          : { ok: true, role: null }
      }
      return { ok: true, role: null }
    }

    if (memberOfWorkspace) {
      const wsShare = await d.findLiveWorkspaceShare(row.id)
      if (wsShare && await d.isActiveShareIssuer(wsShare.createdBy, row.workspaceId)) {
        return grant(bound, 'commenter')
      }
    }
    return { ok: true, role: null }
  }

  // Anonymous request: only a valid non-revoked `link` share with an active issuer grants viewer access.
  if (shareToken?.startsWith(SHARE_PREFIX)) {
    const share = await d.findLiveShareByToken(row.id, sha256Hex(shareToken))
    if (share?.visibility === 'link' && await d.isActiveShareIssuer(share.createdBy, row.workspaceId)) {
      return grant(bound, 'viewer')
    }
  }
  return { ok: true, role: null }
}

export type GuardBridgeResult =
  | { ok: true; allow: true }
  | { ok: true; allow: false; deny: string }

async function requireOwnedArtifactInWorkspace(
  d: OpenArtifactBridgeDeps,
  subject: string,
  externalId: string | null | undefined,
  messages: { missingId: string; notOwner: string },
): Promise<{ ok: true; workspaceId: string } | { ok: false; deny: string }> {
  if (!externalId || !isValidOpenArtifactExternalId(externalId)) return { ok: false, deny: messages.missingId }
  const row = await d.findArtifactByExternalId(externalId)
  if (!row || !row.workspaceId || row.userId !== subject) return { ok: false, deny: messages.notOwner }
  if (!(await d.activeWorkspaceIdsForUser(subject, row.workspaceId)).includes(row.workspaceId)) {
    return { ok: false, deny: 'Workspace access denied.' }
  }
  return { ok: true, workspaceId: row.workspaceId }
}

export async function guardOpenArtifact(
  input: Extract<OpenArtifactBridgeRequest, { action: 'guard' }>,
  deps: Partial<OpenArtifactBridgeDeps> = {},
): Promise<GuardBridgeResult> {
  const subject = normalizeAuthenticatedSubject(input.subject)
  if (!subject) return { ok: true, allow: false, deny: 'Authentication is required.' }
  const d = { ...defaultOpenArtifactBridgeDeps, ...deps }
  const action = input.guardAction.trim().toLowerCase()

  if (CREATE_GUARD_ACTIONS.has(action)) {
    const requestedWorkspaceId =
      typeof input.detail?.workspaceId === 'string' && input.detail.workspaceId.trim()
        ? input.detail.workspaceId.trim()
        : undefined
    if (!(await d.activeWorkspaceIdsForUser(subject, requestedWorkspaceId)).length) {
      return { ok: true, allow: false, deny: 'No active workspace membership.' }
    }
    if (!await d.isAccountWritable(subject)) return { ok: true, allow: false, deny: 'Account is not writable.' }
    return { ok: true, allow: true }
  }

  if (SHARE_GUARD_ACTIONS.has(action)) {
    const owned = await requireOwnedArtifactInWorkspace(d, subject, input.externalId, {
      missingId: 'Valid externalId is required to share an artifact.',
      notOwner: 'Only the artifact owner may share this artifact.',
    })
    if (!owned.ok) return { ok: true, allow: false, deny: owned.deny }
    const workspaceDefault = await d.readWorkspaceShareDefault(owned.workspaceId)
    const requestedVisibility = input.detail?.visibility ?? input.detail?.scope ?? input.detail?.access
    const policy = evaluateShareGuardPolicy(workspaceDefault, requestedVisibility)
    return policy.allow ? { ok: true, allow: true } : { ok: true, allow: false, deny: policy.deny }
  }

  if (OWNER_MUTATION_GUARD_ACTIONS.has(action)) {
    const owned = await requireOwnedArtifactInWorkspace(d, subject, input.externalId, {
      missingId: 'Valid externalId is required.',
      notOwner: 'Only the artifact owner may modify this artifact.',
    })
    return owned.ok ? { ok: true, allow: true } : { ok: true, allow: false, deny: owned.deny }
  }

  if (COMMENT_GUARD_ACTIONS.has(action)) {
    if (!input.externalId || !isValidOpenArtifactExternalId(input.externalId)) {
      return { ok: true, allow: false, deny: 'Valid externalId is required.' }
    }
    const authz = await authorizeOpenArtifact({ action: 'authorize', subject, externalId: input.externalId }, d)
    if (authz.role === 'owner' || authz.role === 'editor' || authz.role === 'commenter') return { ok: true, allow: true }
    return { ok: true, allow: false, deny: 'Comment access denied.' }
  }

  return { ok: true, allow: false, deny: 'Unsupported guard action.' }
}

// --- Wake Delivery with Strict Collaborator Fencing --------------------------

export type DeliverOpenArtifactWakeResult =
  | OpenArtifactWakeResponse
  | { ok: false; status: 400 | 403 | 404; error: string }

export async function deliverOpenArtifactWake(
  input: OpenArtifactWakeRequest,
  deps: Partial<OpenArtifactBridgeDeps> = {},
): Promise<DeliverOpenArtifactWakeResult> {
  if (!isValidOpenArtifactExternalId(input.externalId)) {
    return { ok: false, status: 400, error: 'invalidExternalId' }
  }
  const d = { ...defaultOpenArtifactBridgeDeps, ...deps }

  const row = await d.findArtifactByExternalId(input.externalId)
  if (!row || !row.workspaceId || (input.artifactId && input.artifactId !== row.id)) {
    return { ok: false, status: 404, error: 'artifactNotFound' }
  }
  if (!(await d.activeWorkspaceIdsForUser(row.userId, row.workspaceId)).includes(row.workspaceId)) {
    return { ok: false, status: 403, error: 'workspaceAccessDenied' }
  }

  const classification = classifyOpenArtifactWake(row.userId, input.from)
  const sanitizedText = sanitizeArtifactWakeText(input.text)
  if (!sanitizedText) return { ok: false, status: 400, error: 'emptyWakeText' }

  const workspaceId = row.workspaceId
  const botId = await d.resolveBotForWake({ ...row, workspaceId })
  const dedupeKey = `open_artifact_wake:${row.id}:${input.dedupeKey ?? crypto.randomUUID()}`
  const commonPayload = {
    artifactId: row.id,
    externalId: row.externalId,
    artifactTitle: row.title,
    reason: input.reason,
    text: sanitizedText,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.threads?.length ? { threads: input.threads } : {}),
    ...(input.requests?.length ? { requests: input.requests } : {}),
  }

  const event: CoordinatorEventInput = classification === 'owner_turn'
    ? {
        userId: row.userId, botId, kind: 'user_message', dedupeKey, issueId: row.issueId, runId: null,
        payload: { ...commonPayload, source: 'open_artifact_wake', classification: 'owner_turn' },
      }
    : {
        userId: row.userId, botId, kind: 'run_report', dedupeKey, issueId: row.issueId, runId: row.runId,
        payload: {
          ...commonPayload,
          source: 'open_artifact_fenced_notice',
          classification: 'fenced_notice',
          actorKind: input.from.kind,
          actorName: input.from.name?.trim() || 'Collaborator',
          actorRole: input.from.role ?? null,
        },
      }

  const eventId = await d.recordWakeEvent(row.userId, workspaceId, event)
  return { ok: true, delivered: true, classification, artifactId: row.id, eventId: eventId ?? null }
}
