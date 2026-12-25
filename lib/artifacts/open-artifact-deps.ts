import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { RichArtifactType } from '@mikka/protocol/open-artifact'
import { db } from '@/lib/db'
import { agentRuns, artifactShares, artifacts } from '@/lib/db/schema'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { activeTaskWorkspaces, activeWorkspaceShareIssuer, withTaskWorkspace } from '@/lib/task-workspace'
import { readWorkspaceSharingDefaults } from '@/lib/settings/workspace-sharing'
import { coordinatorBot } from '@/lib/coordinator/coordinator-bot'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import type { CoordinatorEventInput } from '@/lib/coordinator-events'

export const safeBridgeErrorCode = (error: unknown, fallback: string) =>
  typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : fallback

export interface IndexedOpenArtifactRow {
  id: string
  userId: string
  workspaceId: string | null
  title: string
  engine: string
  externalId: string | null
  artifactType: RichArtifactType | null
  runId: string | null
  issueId: string | null
  latestVersion: number
}

export interface LiveArtifactShareRow {
  id: string
  createdBy: string
  visibility: 'private' | 'workspace' | 'link'
}

export interface OpenArtifactBridgeDeps {
  getSession: (headers: Headers) => Promise<{
    user: {
      id: string
      email?: string | null
      name?: string | null
      image?: string | null
      [tokenWorkspace]?: string
      [enterprisePrincipal]?: EnterprisePrincipal
    }
    tokenWorkspaceId?: string
    tokenId?: string
  } | null>
  findArtifactByExternalId: (externalId: string) => Promise<IndexedOpenArtifactRow | null>
  activeWorkspaceIdsForUser: (userId: string, workspaceId?: string) => Promise<string[]>
  isActiveShareIssuer: (issuerUserId: string, workspaceId: string) => Promise<boolean>
  findLiveShareByToken: (artifactId: string, tokenHash: string) => Promise<LiveArtifactShareRow | null>
  findLiveWorkspaceShare: (artifactId: string) => Promise<LiveArtifactShareRow | null>
  readWorkspaceShareDefault: (workspaceId: string) => Promise<'private' | 'workspace' | 'link'>
  resolveBotForWake: (artifact: IndexedOpenArtifactRow & { workspaceId: string }) => Promise<string>
  recordWakeEvent: (
    userId: string,
    workspaceId: string,
    event: CoordinatorEventInput,
  ) => Promise<string | undefined>
  isAccountWritable: (userId: string) => Promise<boolean>
}

export const defaultOpenArtifactBridgeDeps: OpenArtifactBridgeDeps = {
  getSession: async headers => {
    const { getApiSession } = await import('@/lib/api-auth')
    return getApiSession({ headers, query: { disableCookieCache: true, disableRefresh: true } })
  },
  findArtifactByExternalId: async externalId => {
    const [row] = await db
      .select({
        id: artifacts.id, userId: artifacts.userId, workspaceId: artifacts.workspaceId,
        title: artifacts.title, engine: artifacts.engine, externalId: artifacts.externalId,
        artifactType: artifacts.artifactType, runId: artifacts.runId, issueId: artifacts.issueId,
        latestVersion: artifacts.latestVersion,
      })
      .from(artifacts)
      .where(and(eq(artifacts.engine, 'open_artifact'), eq(artifacts.externalId, externalId)))
      .limit(1)
    return row ?? null
  },
  activeWorkspaceIdsForUser: async (userId, workspaceId) =>
    (await activeTaskWorkspaces(userId, workspaceId)).map(workspace => workspace.id),
  isActiveShareIssuer: (issuerUserId, workspaceId) => activeWorkspaceShareIssuer(issuerUserId, workspaceId),
  findLiveShareByToken: async (artifactId, tokenHash) => {
    const [share] = await db
      .select({ id: artifactShares.id, createdBy: artifactShares.createdBy, visibility: artifactShares.visibility })
      .from(artifactShares)
      .where(and(eq(artifactShares.artifactId, artifactId), eq(artifactShares.tokenHash, tokenHash), isNull(artifactShares.revokedAt)))
      .limit(1)
    return share ?? null
  },
  findLiveWorkspaceShare: async artifactId => {
    const [share] = await db
      .select({ id: artifactShares.id, createdBy: artifactShares.createdBy, visibility: artifactShares.visibility })
      .from(artifactShares)
      .where(and(eq(artifactShares.artifactId, artifactId), eq(artifactShares.visibility, 'workspace'), isNull(artifactShares.revokedAt)))
      .limit(1)
    return share ?? null
  },
  readWorkspaceShareDefault: async workspaceId => (await readWorkspaceSharingDefaults(workspaceId)).artifact.value,
  resolveBotForWake: async artifact => {
    if (artifact.runId) {
      const [run] = await db
        .select({ botId: agentRuns.botId })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, artifact.runId), eq(agentRuns.userId, artifact.userId)))
        .limit(1)
      if (run?.botId) return run.botId
    }
    return (await coordinatorBot(artifact.userId, artifact.workspaceId)).botId
  },
  recordWakeEvent: async (userId, workspaceId, event) =>
    withTaskWorkspace({ id: userId }, workspaceId, () => recordCoordinatorEvent(db, event)),
  isAccountWritable: async userId => {
    try {
      await db.execute(sql`select mikka_account_assert_writable(${userId})`)
      return true
    } catch (error) {
      console.warn('open_artifact_account_not_writable', {
        name: error instanceof Error ? error.name : 'Error',
        code: safeBridgeErrorCode(error, 'account_not_writable'),
      })
      return false
    }
  },
}
