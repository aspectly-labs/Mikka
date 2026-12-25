import 'server-only'
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { jsonbSafeInt } from '../primitives/jsonb-predicates'
import { db, pool } from '@/lib/db'
import { agentRuns, agents, artifactShares, artifactVersions, artifacts, bots, issueMembers, issues, type ArtifactKind } from '@/lib/db/schema'
import { runAgentName, runBotArtifactAuthors } from '@/lib/run-bot-name'
import type { ArtifactDetail, ArtifactListItem, ArtifactMedia, ArtifactSummary } from './types'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import { getArtifactObject } from './storage'
import { artifactAccess, artifactReadAccess, type ArtifactReader } from './access'
import { taskReaderScope } from '@/lib/task-workspace'
import { openArtifactEmbedUrl } from './open-artifact-config'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIST_LIMIT = 200

/** The Factory task whose acceptance report this artifact is (#1276), so a card can show the PR's state; null for any other artifact. */
export const acceptanceTask = sql<string | null>`(SELECT f."taskId" FROM factory_acceptance_artifacts f WHERE f."artifactId"=${artifacts.id} LIMIT 1)`

const listColumns = {
  id: artifacts.id, kind: artifacts.kind, engine: artifacts.engine, externalId: artifacts.externalId,
  artifactType: artifacts.artifactType, title: artifacts.title, latestVersion: artifacts.latestVersion,
  acceptanceTaskId: acceptanceTask, runId: artifacts.runId, issueId: artifacts.issueId,
  botId: agentRuns.botId, updatedAt: artifacts.updatedAt, authorName: artifactVersions.authorName,
}
/** The run that made it, for its bot (a run is the person's own, as the artifact is). */
const madeBy = and(eq(agentRuns.id, artifacts.runId), eq(agentRuns.userId, artifacts.userId))
const latestVersion = and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.latestVersion))
/** The issue number as stored in its document; null when it has none. */
const issueNumber = jsonbSafeInt(sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')`, 'number')

/** Titles and latest versions of the person's artifacts among `ids`, for cards in the chat. */
export async function artifactSummaries(reader: ArtifactReader, ids: readonly string[]): Promise<Record<string, ArtifactSummary>> {
  if (!ids.length) return {}
  const rows = await db.select({
    id: artifacts.id, kind: artifacts.kind, engine: artifacts.engine, externalId: artifacts.externalId,
    artifactType: artifacts.artifactType, title: artifacts.title, latestVersion: artifacts.latestVersion, acceptanceTaskId: acceptanceTask,
  })
    .from(artifacts).where(and(await artifactAccess(reader), inArray(artifacts.id, [...new Set(ids)])))
  return Object.fromEntries(rows.map(row => [row.id, { ...row, embedUrl: openArtifactEmbedUrl(row.engine, row.externalId, { artifactType: row.artifactType }) }]))
}

export async function detail(where: ReturnType<typeof and>, options: { shareToken?: string } = {}): Promise<ArtifactDetail | null> {
  const [row] = await db.select({
    id: artifacts.id, userId: artifacts.userId, workspaceId: artifacts.workspaceId,
    kind: artifacts.kind, engine: artifacts.engine, externalId: artifacts.externalId, artifactType: artifacts.artifactType,
    title: artifacts.title, latestVersion: artifacts.latestVersion, runId: artifacts.runId, issueId: artifacts.issueId,
  })
    .from(artifacts).where(where).limit(1)
  if (!row) return null
  const versions = await db.select({ version: artifactVersions.version, authorName: artifactVersions.authorName, createdAt: artifactVersions.createdAt })
    .from(artifactVersions).where(eq(artifactVersions.artifactId, row.id)).orderBy(asc(artifactVersions.version))
  // A version the run handed over is the run's Agent's (R-78), also when an older row stored the dispatching Bot's name.
  const agent = row.runId ? (await runAgents([row.runId])).get(row.runId) : undefined
  // Named bots keep their own bloub; human editors have no bot match and keep authorColor/authorShape/authorHarness null.
  const names = [...new Set(versions.map(version => version.authorName.toLowerCase()))]
  const named = names.length ? await db.select({ name: bots.name, color: bots.color, shape: bots.shape }).from(bots)
    .where(and(eq(bots.ownerId, row.userId), row.workspaceId ? eq(bots.workspaceId, row.workspaceId) : sql`false`, inArray(sql`lower(${bots.name})`, names))) : []
  const look = (name: string) => named.find(bot => bot.name.toLowerCase() === name.toLowerCase()) ?? null
  const { userId: _owner, workspaceId: _workspace, ...summary } = row
  return {
    ...summary,
    embedUrl: openArtifactEmbedUrl(row.engine, row.externalId, { artifactType: row.artifactType, shareToken: options.shareToken }),
    versions: versions.map(version => {
      if (agent?.wrote(version.authorName)) return { ...version, authorName: agent.name, createdAt: version.createdAt.toISOString(), authorColor: null, authorShape: null, authorHarness: agent.harness }
      const bot = look(version.authorName)
      return { ...version, createdAt: version.createdAt.toISOString(), authorColor: bot?.color ?? null, authorShape: bot?.shape ?? null, authorHarness: null }
    }),
  }
}

/** One of the person's artifacts with every version, oldest first. */
export async function readArtifact(reader: ArtifactReader, artifactId: string): Promise<ArtifactDetail | null> {
  const { userId } = taskReaderScope(reader)
  const found = await detail(and(eq(artifacts.id, artifactId), await artifactAccess(reader)))
  if (!found) return null
  const [live] = await db.select({ id: artifactShares.id }).from(artifactShares)
    .where(and(eq(artifactShares.artifactId, artifactId), isNull(artifactShares.revokedAt))).limit(1)
  // The bot whose run made it, so its window sits beside that bot's chat (as on the Artifact page); only the person's own run counts.
  const [run] = found.runId ? await db.select({ botId: agentRuns.botId }).from(agentRuns)
    .where(and(eq(agentRuns.id, found.runId), eq(agentRuns.userId, userId))).limit(1) : []
  return { ...found, botId: run?.botId ?? null, shared: Boolean(live), ...await acceptanceReport(artifactId) }
}

/** A PR report's task id (「ALEX-84」) for its window title; null for any other artifact or a task the person no longer sees. */
export async function reportIssueKey(reader: ArtifactReader, found: ArtifactDetail): Promise<string | null> {
  if (!found.acceptanceTaskId || !found.issueId) return null
  const [keyed] = await withIssueKeys(reader, [{ id: found.id, kind: found.kind, title: found.title, latestVersion: found.latestVersion,
    runId: found.runId, issueId: found.issueId, botId: null, authorName: null, updatedAt: new Date() }])
  return keyed?.issueKey ?? null
}

/**
 * A Factory acceptance report's recordings (#1276): the capture ids its
 * Markdown links to as videos, so the reader plays them in place. The index
 * row belongs to the artifact the caller already read as its owner; captures
 * are still served only through the owner-checked capture route.
 */
async function acceptanceReport(artifactId: string): Promise<Pick<ArtifactDetail, 'media' | 'acceptanceTaskId'>> {
  const { rows: [row] } = await pool.query<{ taskId: string; media: unknown }>('SELECT "taskId",media FROM factory_acceptance_artifacts WHERE "artifactId"=$1 LIMIT 1', [artifactId])
  const media = (Array.isArray(row?.media) ? row.media : []).flatMap((item): ArtifactMedia[] => {
    const entry = item as { captureId?: unknown; kind?: unknown; title?: unknown }
    return typeof entry.captureId === 'string' && UUID.test(entry.captureId) && (entry.kind === 'video' || entry.kind === 'image')
      ? [{ captureId: entry.captureId, kind: entry.kind, title: typeof entry.title === 'string' ? entry.title.slice(0, 200) : '' }] : []
  }).slice(0, 40)
  return { media, acceptanceTaskId: row?.taskId ?? null }
}

/** Rows with their task key: only for tasks the person can still see. */
async function withIssueKeys(reader: ArtifactReader, rows: (Omit<ArtifactListItem, 'issueKey' | 'updatedAt'> & { updatedAt: Date })[], access?: Awaited<ReturnType<typeof artifactReadAccess>>): Promise<ArtifactListItem[]> {
  const { userId } = taskReaderScope(reader)
  const issueIds = [...new Set(rows.flatMap(row => row.issueId ? [row.issueId] : []))]
  const current = issueIds.length ? access ?? await artifactReadAccess(reader) : null
  // Reuse this operation's fresh reader gate and the authorized rows' issued
  // identifiers; Team grouping and names cannot change a task's identity.
  const tasks = current ? await db.selectDistinct({ id: issues.id, ownerId: issues.userId, scope: issues.scope, number: issueNumber,
    issuedIdentifier: issues.issuedIdentifier })
    .from(issues).leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
    .where(and(inArray(issues.id, issueIds), current.taskPredicate)) : []
  const identifiers = await taskIdentifiers(tasks, db)
  const numbers = new Map(tasks.map(task => [task.id, task.number]))
  return rows.map(({ updatedAt, ...row }) => {
    const number = row.issueId ? numbers.get(row.issueId) ?? null : null
    const issueKey = row.issueId && numbers.has(row.issueId) ? identifiers.get(row.issueId) ?? (number === null ? null : `#${number}`) : null
    return { ...row, embedUrl: openArtifactEmbedUrl(row.engine, row.externalId, { artifactType: row.artifactType }), issueKey, updatedAt: updatedAt.toISOString() }
  })
}

/** Each run's Agent: its name and harness, and whether a stored author name is that run's (the Agent, or the Bot that dispatched it). */
async function runAgents(runIds: string[]) {
  const rows = runIds.length ? await db.select({ id: agentRuns.id, harness: agents.harness, name: runAgentName, botAuthors: runBotArtifactAuthors })
    .from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).where(inArray(agentRuns.id, [...new Set(runIds)])) : []
  return new Map(rows.map(row => [row.id, {
    name: row.name,
    harness: row.harness,
    wrote: (author: string | null) => !!author && [row.name, ...row.botAuthors].some(name => name.toLowerCase() === author.toLowerCase()),
  }]))
}

/** A run's artifacts in a list name the run's Agent as their latest author. */
async function withAgentAuthors<T extends { runId: string | null; authorName: string | null }>(rows: T[]): Promise<T[]> {
  const agentMap = await runAgents(rows.flatMap(row => row.runId ? [row.runId] : []))
  return rows.map(row => {
    const agent = row.runId ? agentMap.get(row.runId) : undefined
    return agent?.wrote(row.authorName) ? { ...row, authorName: agent.name } : row
  })
}

async function queryArtifactList(reader: ArtifactReader, extra?: (access: Awaited<ReturnType<typeof artifactReadAccess>>) => SQL | undefined): Promise<ArtifactListItem[]> {
  const access = await artifactReadAccess(reader)
  const filter = extra?.(access)
  const rows = await db.select(listColumns).from(artifacts).leftJoin(artifactVersions, latestVersion).leftJoin(agentRuns, madeBy)
    .where(filter ? and(access.artifactPredicate, filter) : access.artifactPredicate)
    .orderBy(desc(artifacts.updatedAt)).limit(LIST_LIMIT)
  return withIssueKeys(reader, await withAgentAuthors(rows), access)
}

/** The person's artifacts, last changed first, each with its latest author and the task it was made for. */
export async function listArtifacts(reader: ArtifactReader): Promise<ArtifactListItem[]> {
  return queryArtifactList(reader)
}

/** What one of the person's runs handed over, last changed first. */
export async function listRunArtifacts(reader: ArtifactReader, runId: string): Promise<ArtifactListItem[]> {
  return queryArtifactList(reader, () => eq(artifacts.runId, runId))
}

export async function listTaskArtifacts(reader: ArtifactReader, issueId: string): Promise<ArtifactListItem[]> {
  return queryArtifactList(reader, access => and(
    sql`coalesce(${artifacts.issueId}, ${agentRuns.issueId}) = ${issueId}::uuid`,
    sql`exists (select 1 from ${issues} where ${issues.id} = ${issueId}::uuid and ${issues.workspaceId} = ${artifacts.workspaceId} and ${access.taskPredicate})`,
  ))
}

/** The file of one version, or null when the artifact or version is not there. */
export async function versionContent(artifactId: string, version: number): Promise<string | null> {
  const [row] = await db.select({ storageKey: artifactVersions.storageKey, inlineContent: artifactVersions.inlineContent })
    .from(artifactVersions).where(and(eq(artifactVersions.artifactId, artifactId), eq(artifactVersions.version, version))).limit(1)
  if (!row) return null
  return row.inlineContent ?? await getArtifactObject(row.storageKey)
}

/** The person's artifact file at `version`. */
export async function readArtifactContent(reader: ArtifactReader, artifactId: string, version: number): Promise<{ kind: ArtifactKind; title: string; content: string } | null> {
  const [row] = await db.select({ kind: artifacts.kind, title: artifacts.title,
    storageKey: artifactVersions.storageKey, inlineContent: artifactVersions.inlineContent }).from(artifacts)
    .innerJoin(artifactVersions, and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, version)))
    .where(and(eq(artifacts.id, artifactId), await artifactAccess(reader))).limit(1)
  if (!row) return null
  return { kind: row.kind, title: row.title, content: row.inlineContent ?? await getArtifactObject(row.storageKey) }
}
