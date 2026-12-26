import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db, pool, withDatabaseTransaction } from '@/lib/db'
import type { CreatedArtifactShare } from '@mikka/protocol/artifact-share'
import type { ShareVisibility } from '@mikka/protocol/settings'
import { executionIdentityForRun, type ExecutionIdentity } from '@/lib/execution-identity'
import { artifactShares, artifactVersions, artifacts, type ArtifactKind } from '@/lib/db/schema'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { artifactSubmittedEvent } from '@/lib/coordinator-events'
import { ARTIFACT_CONTENT_TYPES, ARTIFACT_EXTENSIONS, ARTIFACT_MAX_BYTES, cleanTitle, utf8Bytes } from '@/lib/artifacts/limits'
import { stripDiffMarkers } from '@/lib/artifacts/diff'
import type { ArtifactDetail } from '@/lib/artifacts/types'
import { artifactStorage, getArtifactObject, putArtifactObject } from '@/lib/artifacts/storage'
import { artifactChanged } from '@/lib/live/artifacts'
import { taskActivityChanged } from '@/lib/factory/activity-live'
import { artifactAccess, artifactWorkspace, submissionWorkspace, type ArtifactReader } from './access'
import { activeTaskWorkspaces, activeWorkspaceShareIssuer, taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { readWorkspaceSharingDefaults } from '@/lib/settings/workspace-sharing'
import { artifactShareVisibilityInput } from './share-input'
import {
  acceptanceTask, artifactSummaries, detail, listArtifacts, listRunArtifacts,
  listTaskArtifacts, readArtifact, readArtifactContent, reportIssueKey, versionContent,
} from './store-reads'

// Artifacts in Neon (who, which version, share links) with their files in R2.
// Every read is scoped to the owner, or to a live share token.

export type { ArtifactDetail, ArtifactListItem, ArtifactSummary, ArtifactVersionInfo } from '@/lib/artifacts/types'
export { artifactSummaries, listArtifacts, listRunArtifacts, listTaskArtifacts, readArtifact, readArtifactContent, reportIssueKey }

/** Who is handing an artifact over: the run's agent, or an agent signed in with OAuth. */
export interface ArtifactSubmitter {
  userId: string
  /** Verified host/session context for submissions without a run or task. */
  workspaceId?: string
  /** Verifier-supplied provenance, never accepted from the artifact body. */
  [enterprisePrincipal]?: EnterprisePrincipal
  /** The bot whose run made it, so the card shows in that bot's chat; null for the Coordinator. */
  botId?: string | null
  runId: string | null
  issueId: string | null
  authorName: string
}

export type SubmitResult =
  | { artifactId: string; version: number; title: string; kind: ArtifactKind }
  | { error: 'too_large' | 'empty' | 'not_found' | 'kind_mismatch'; message: string }

/** The signed-in workspace user saving an edited version of their own artifact. */
export interface ArtifactEditor {
  id: string
  authorName: string
  [tokenWorkspace]?: string
  [enterprisePrincipal]?: EnterprisePrincipal
}

export interface SaveArtifactVersionInput {
  title?: string
  content: string
  expectedVersion?: number
}

export type SaveArtifactVersionResult =
  | {
      artifactId: string
      version: number
      title: string
      kind: ArtifactKind
      authorName: string
      authorHarness: null
      createdAt: string
    }
  | {
      error: 'empty' | 'too_large' | 'not_found' | 'not_editable' | 'version_conflict'
      message: string
      currentVersion?: number
    }

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type ArtifactTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function writeArtifactVersion(
  tx: ArtifactTx,
  input: {
    userId: string
    artifactId: string
    version: number
    kind: ArtifactKind
    content: string
    hash: string
    size: number
    storage: 'r2' | 'inline'
    authorName: string
    executionIdentity: ExecutionIdentity | null
    createdAt?: Date
  },
) {
  const storageKey = `${input.userId}/${input.artifactId}/v${input.version}-${input.hash.slice(0, 12)}.${ARTIFACT_EXTENSIONS[input.kind]}`
  // The file goes up before the row commits, so a row never points at a missing object.
  if (input.storage === 'r2') await putArtifactObject(storageKey, input.content, ARTIFACT_CONTENT_TYPES[input.kind])
  await tx.insert(artifactVersions).values({
    id: crypto.randomUUID(),
    artifactId: input.artifactId,
    version: input.version,
    storageKey,
    inlineContent: input.storage === 'inline' ? input.content : null,
    sha256: input.hash,
    size: input.size,
    authorName: input.authorName,
    executionIdentity: input.executionIdentity,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  })
}

/**
 * Stores a new artifact, or a new version of `artifactId`, and tells the
 * person's Coordinator so the card shows in the chat.
 */
export async function submitArtifact(submitter: ArtifactSubmitter, input: { title: string; kind: ArtifactKind; content: string; artifactId?: string }): Promise<SubmitResult> {
  const content = stripDiffMarkers(input.content)
  const title = cleanTitle(input.title)
  if (!content.trim() || !title) return { error: 'empty', message: 'Title and content must not be empty.' }
  const size = utf8Bytes(content)
  if (size > ARTIFACT_MAX_BYTES[input.kind]) return { error: 'too_large', message: `At most ${ARTIFACT_MAX_BYTES[input.kind]} bytes for ${input.kind}.` }
  // Revalidate even if a caller obtained its submitter before a share was withdrawn.
  const identity = submitter.runId ? await executionIdentityForRun(pool, submitter.runId, submitter.userId) : null
  if (identity && identity.outputOwner !== submitter.userId) throw new Error('executionIdentityUnavailable')
  const storage = artifactStorage()
  const hash = sha256(content)

  const workspaceId = await submissionWorkspace(submitter)
  return withTaskWorkspace({ id: submitter.userId, [enterprisePrincipal]: submitter[enterprisePrincipal] }, workspaceId, () => db.transaction(async tx => {
    await tx.execute(sql`select mikka_account_assert_writable(${submitter.userId})`)
    let artifactId = input.artifactId
    let version = 1
    if (artifactId) {
      const [existing] = await tx.select({ kind: artifacts.kind, engine: artifacts.engine, latestVersion: artifacts.latestVersion }).from(artifacts)
        .where(and(eq(artifacts.id, artifactId), eq(artifacts.userId, submitter.userId), eq(artifacts.workspaceId, workspaceId))).for('update')
      if (!existing) return { error: 'not_found' as const, message: 'No artifact with that id for this person.' }
      if (existing.engine !== 'native') return { error: 'kind_mismatch' as const, message: 'That artifact is managed by Open Artifact and cannot be updated as a native artifact.' }
      if (existing.kind !== input.kind) return { error: 'kind_mismatch' as const, message: `That artifact is ${existing.kind}; send the same kind or start a new artifact.` }
      version = existing.latestVersion + 1
      await tx.update(artifacts).set({ title, latestVersion: version, updatedAt: new Date() }).where(eq(artifacts.id, artifactId))
    } else {
      artifactId = crypto.randomUUID()
      await tx.insert(artifacts).values({ id: artifactId, userId: submitter.userId, workspaceId, kind: input.kind, engine: 'native', artifactType: input.kind, title, runId: submitter.runId, issueId: submitter.issueId })
    }
    await writeArtifactVersion(tx, {
      userId: submitter.userId, artifactId, version, kind: input.kind, content, hash, size, storage,
      authorName: submitter.authorName, executionIdentity: identity,
    })
    const submitted = { artifactId, version, title, kind: input.kind }
    // Version provenance must commit with its bytes and latest pointer. A
    // response interruption must not leave a visible version without its run.
    await recordCoordinatorEvent(tx, artifactSubmittedEvent(submitter, submitted))
    await artifactChanged(tx, submitter.userId, artifactId)
    if (submitter.runId) taskActivityChanged(tx, submitter.runId)
    return submitted
  }))
}

/**
 * Saves an inline human edit as a new immutable version (`latestVersion + 1`)
 * on an owned native Markdown artifact. Older versions remain untouched so
 * Markdown diffs across agent and human edits keep working.
 */
export async function saveArtifactVersion(
  editor: ArtifactEditor,
  artifactId: string,
  input: SaveArtifactVersionInput,
): Promise<SaveArtifactVersionResult> {
  if (!UUID.test(artifactId)) return { error: 'not_found', message: 'No artifact with that id for this person.' }
  const content = stripDiffMarkers(input.content)
  const requestedTitle = input.title === undefined ? undefined : cleanTitle(input.title)
  if (!content.trim() || (input.title !== undefined && !requestedTitle)) {
    return { error: 'empty', message: 'Title and content must not be empty.' }
  }
  if (input.expectedVersion !== undefined && (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    return { error: 'version_conflict', message: 'Expected version must be a positive integer.' }
  }
  const size = utf8Bytes(content)
  const workspaceId = await artifactWorkspace(editor, artifactId)
  if (!workspaceId) return { error: 'not_found', message: 'No artifact with that id for this person.' }
  const { userId } = taskReaderScope(editor)
  const authorName = cleanTitle(editor.authorName) || 'User'

  return withTaskWorkspace(editor, workspaceId, () => db.transaction(async tx => {
    await tx.execute(sql`select mikka_account_assert_writable(${userId})`)
    const [existing] = await tx.select({
      kind: artifacts.kind,
      engine: artifacts.engine,
      title: artifacts.title,
      latestVersion: artifacts.latestVersion,
      acceptanceTaskId: acceptanceTask,
    })
      .from(artifacts)
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.userId, userId), eq(artifacts.workspaceId, workspaceId)))
      .for('update', { of: artifacts })
    if (!existing) return { error: 'not_found' as const, message: 'No artifact with that id for this person.' }
    if (existing.engine !== 'native' || existing.kind !== 'markdown' || existing.acceptanceTaskId !== null) {
      return { error: 'not_editable' as const, message: 'This artifact cannot be edited directly.' }
    }
    if (size > ARTIFACT_MAX_BYTES[existing.kind]) {
      return { error: 'too_large' as const, message: `At most ${ARTIFACT_MAX_BYTES[existing.kind]} bytes for ${existing.kind}.` }
    }
    if (input.expectedVersion !== undefined && existing.latestVersion !== input.expectedVersion) {
      return {
        error: 'version_conflict' as const,
        message: `Artifact is now at version ${existing.latestVersion}.`,
        currentVersion: existing.latestVersion,
      }
    }
    const version = existing.latestVersion + 1
    const title = requestedTitle ?? existing.title
    const now = new Date()
    await writeArtifactVersion(tx, {
      userId, artifactId, version, kind: existing.kind, content, hash: sha256(content), size,
      storage: artifactStorage(), authorName, executionIdentity: null, createdAt: now,
    })
    await tx.update(artifacts)
      .set({ title, latestVersion: version, updatedAt: now })
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.userId, userId), eq(artifacts.workspaceId, workspaceId)))
    await artifactChanged(tx, userId, artifactId)
    return {
      artifactId,
      version,
      title,
      kind: existing.kind,
      authorName,
      authorHarness: null,
      createdAt: now.toISOString(),
    }
  }))
}

// --- Share links ----------------------------------------------------------

const SHARE_PREFIX = 'mks_'

/** A new link freezes the explicit choice or current workspace default. */
export async function createShare(reader: ArtifactReader, artifactId: string, visibility?: ShareVisibility): Promise<CreatedArtifactShare | null> {
  const explicit = artifactShareVisibilityInput.optional().parse(visibility)
  const workspaceId = await artifactWorkspace(reader, artifactId)
  if (!workspaceId) return null
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
    // Hold the admitted artifact through the insert, including concurrent deletion.
    const [artifact] = await tx.select({ id: artifacts.id }).from(artifacts)
      .where(and(eq(artifacts.id, artifactId), eq(artifacts.userId, userId), eq(artifacts.workspaceId, workspaceId))).for('share')
    if (!artifact) return null
    const inherited = (await readWorkspaceSharingDefaults(workspaceId)).artifact
    const selected = explicit ?? inherited.value
    const token = `${SHARE_PREFIX}${randomBytes(24).toString('base64url')}`
    await tx.insert(artifactShares).values({ id: crypto.randomUUID(), artifactId, tokenHash: sha256(token), createdBy: userId, visibility: selected })
    await artifactChanged(tx, userId, artifactId)
    return { token, scope: { visibility: selected, workspaceId }, source: explicit ? 'explicit' : inherited.source === 'workspace' ? 'workspace' : 'default' } satisfies CreatedArtifactShare
  })))
}

/** Ends every live link to the artifact. */
export async function revokeShares(reader: ArtifactReader, artifactId: string): Promise<number> {
  const workspaceId = await artifactWorkspace(reader, artifactId)
  if (!workspaceId) return 0
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async () => {
    const revoked = await db.update(artifactShares).set({ revokedAt: new Date() })
      .where(and(eq(artifactShares.artifactId, artifactId), isNull(artifactShares.revokedAt), sql`exists (select 1 from ${artifacts} where ${artifacts.id} = ${artifactShares.artifactId} and ${artifacts.userId} = ${userId})`))
      .returning({ id: artifactShares.id })
    if (revoked.length) await artifactChanged(db, userId, artifactId)
    return revoked.length
  })
}

type ShareViewer = ArtifactReader | null | (() => Promise<ArtifactReader | null>)

async function sharedArtifactAccess(token: string, viewer?: ShareViewer) {
  if (!token.startsWith(SHARE_PREFIX) || !/^[A-Za-z0-9_-]{1,124}$/.test(token.slice(SHARE_PREFIX.length))) return null
  const [share] = await db.select({ artifactId: artifactShares.artifactId, createdBy: artifactShares.createdBy,
    visibility: artifactShares.visibility, workspaceId: artifacts.workspaceId }).from(artifactShares)
    .innerJoin(artifacts, eq(artifacts.id, artifactShares.artifactId))
    .where(and(eq(artifactShares.tokenHash, sha256(token)), isNull(artifactShares.revokedAt))).limit(1)
  if (!share?.workspaceId) return null
  if (share.visibility !== 'link') {
    const reader = typeof viewer === 'function' ? await viewer() : viewer
    if (!reader || share.visibility === 'private' && taskReaderScope(reader).userId !== share.createdBy) return null
    if (!(await activeTaskWorkspaces(reader, share.workspaceId)).length) return null
    if (share.visibility === 'workspace') {
      if (!await activeWorkspaceShareIssuer(share.createdBy, share.workspaceId)) return null
      return and(eq(artifacts.id, share.artifactId), eq(artifacts.userId, share.createdBy), eq(artifacts.workspaceId, share.workspaceId))
    }
  }
  // A removed/suspended issuer cannot leave an anonymous back door into a tenant.
  return and(eq(artifacts.id, share.artifactId), await artifactAccess(share.createdBy))
}

/** Markdown is rendered inline. An HTML or Open Artifact share renders through its sandboxed/embedded frame. */
export async function sharedArtifact(token: string, viewer?: ShareViewer): Promise<(ArtifactDetail & { content: string | null }) | null> {
  const access = await sharedArtifactAccess(token, viewer)
  if (!access) return null
  const found = await detail(access, { shareToken: token })
  if (!found) return null
  if (found.engine === 'open_artifact') return { ...found, content: null }
  if (found.kind === 'html') return found.versions.some(row => row.version === found.latestVersion) ? { ...found, content: null } : null
  const content = await versionContent(found.id, found.latestVersion)
  return content === null ? null : { ...found, content }
}

/** The sandboxed frame needs the latest HTML body without author/version history. */
export async function sharedArtifactFrame(token: string, viewer?: ShareViewer): Promise<string | null> {
  const access = await sharedArtifactAccess(token, viewer)
  if (!access) return null
  const [row] = await db.select({ storageKey: artifactVersions.storageKey, inlineContent: artifactVersions.inlineContent })
    .from(artifacts).innerJoin(artifactVersions, and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.latestVersion)))
    .where(and(access, eq(artifacts.kind, 'html'))).limit(1)
  return row ? row.inlineContent ?? await getArtifactObject(row.storageKey) : null
}
