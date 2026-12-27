import 'server-only'
import { chatAttachmentStorageEtag } from '@/lib/chat-attachments/storage-version'
import type { Pool, PoolClient } from 'pg'
import { artifactFileName } from '@/lib/artifacts/limits'
import { tenantScopeWorkspaceIds, type TenantScope } from '@/lib/tenant-scope'
import { ACCOUNT_EXPORT_PAGE_SIZE } from '@/lib/account/export-page'
import type { ExportFile } from '@/lib/account/export-files'

type Row = Record<string, unknown>
type QueryExecutor = Pool | PoolClient
type Cursor = readonly unknown[]
type ResourceKind = 'task' | 'thread' | 'bot' | 'chat' | 'artifact'

const REVOKED = 'Account export resource access revoked'
const WORKSPACE_REVOKED = 'Account export workspace access revoked'

type AccessEvent = {
  action: string
  detail: {
    visibility?: string
    previousVisibility?: string
    ownerId?: string | null
    previousOwnerId?: string | null
    parentKind?: string | null
    previousParentKind?: string | null
    parentId?: string | null
    previousParentId?: string | null
  } | null
}

/**
 * The export-start tenant and authorization epoch. It is deliberately small:
 * tenant ids and one counter per tenant, never a copy of the account's rows.
 * Membership and Enterprise admission still come from their owning live reader;
 * resource authority still comes only from mikka_resource_acl_allowed. The
 * epoch answers a different question: whether a restrictive access write
 * committed after this export's start snapshot.
 */
export interface ExportAuthorization {
  readonly tenants: readonly string[]
  checkpoint(): Promise<void>
  readonly read?: <T extends Row = Row>(text: string, values: unknown[]) => Promise<T[]>
}

async function queryRows<T extends Row>(
  database: Pool,
  authorization: Pick<ExportAuthorization, 'read'> | undefined,
  text: string,
  values: unknown[],
): Promise<T[]> {
  if (authorization?.read) return authorization.read<T>(text, values)
  return (await database.query<T>(text, values)).rows
}

function restrictiveAccessEvent(event: AccessEvent): boolean {
  if (event.action === 'delete' || event.action === 'grant_delete' || event.action === 'grant_update') return true
  if (event.action !== 'update') return false
  const detail = event.detail ?? {}
  if (detail.previousVisibility !== detail.visibility) return detail.visibility !== 'shared'
  if (detail.previousOwnerId !== detail.ownerId) return true
  if (detail.previousParentKind !== detail.parentKind || detail.previousParentId !== detail.parentId) return true
  return false
}

async function readEpochs(
  database: QueryExecutor,
  tenants: readonly string[],
  read?: ExportAuthorization['read'],
): Promise<Map<string, number>> {
  const epochs = new Map<string, number>()
  if (!tenants.length) return epochs
  const text = 'SELECT "workspaceId"::text AS "workspaceId", epoch::text AS epoch FROM resource_access_workspace_epochs WHERE "workspaceId"=ANY($1::uuid[])'
  const rows = read
    ? await read<{ workspaceId: string; epoch: string }>(text, [tenants])
    : (await database.query<{ workspaceId: string; epoch: string }>(text, [tenants])).rows
  for (const row of rows) epochs.set(row.workspaceId, Number(row.epoch))
  return epochs
}

async function readNextGrantExpiry(database: QueryExecutor, scope: TenantScope, tenants: readonly string[], startedAt: Date): Promise<Date | null> {
  if (!tenants.length) return null
  const { rows: [row] } = await database.query<{ expiresAt: Date | null }>(
    `SELECT min(g."expiresAt") AS "expiresAt" FROM resource_access_grants g
      JOIN resource_access_policies p ON p.kind=g."resourceKind" AND p.id=g."resourceId"
      WHERE p."workspaceId"=ANY($1::uuid[]) AND g."subjectKind"='account' AND g."subjectId"=$2 AND g."expiresAt" IS NOT NULL AND g."expiresAt">$3`,
    [tenants, scope.userId, startedAt],
  )
  return row?.expiresAt ?? null
}

export async function startExportAuthorization(
  scope: TenantScope,
  database: Pool,
  assertCurrent: () => Promise<void>,
  options?: {
    read?: ExportAuthorization['read']
    readSnapshot?: <T>(read: (client: PoolClient) => Promise<T>) => Promise<T>
  },
): Promise<ExportAuthorization> {
  const read = options?.read
  await assertCurrent()
  const tenants = Object.freeze(await tenantScopeWorkspaceIds(scope))
  // Tenant membership is resolved from the workspace authority first. The app
  // database facts that define the export-start boundary (epoch and grant
  // expiry) then come from one repeatable-read snapshot, so a revocation cannot
  // be observed between independent pool statements.
  const loadSnapshot = async (client: PoolClient) => {
    const { rows: [clock] } = await client.query<{ startedAt: Date }>('SELECT transaction_timestamp() AS "startedAt"')
    const startedAt = clock?.startedAt ?? new Date()
    const snapshotEpochs = await readEpochs(client, tenants)
    const snapshotNextGrantExpiry = await readNextGrantExpiry(client, scope, tenants, startedAt)
    return { epochs: snapshotEpochs, nextGrantExpiry: snapshotNextGrantExpiry }
  }
  let epochs: Map<string, number>
  let nextGrantExpiry: Date | null
  if (options?.readSnapshot) {
    ;({ epochs, nextGrantExpiry } = await options.readSnapshot(loadSnapshot))
  } else {
    const client = await database.connect()
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      ;({ epochs, nextGrantExpiry } = await loadSnapshot(client))
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async function checkpoint(): Promise<void> {
    await assertCurrent()
    const live = await tenantScopeWorkspaceIds(scope)
    if (tenants.some(tenant => !live.includes(tenant))) throw new Error(WORKSPACE_REVOKED)
    if (nextGrantExpiry && Date.now() >= nextGrantExpiry.getTime()) throw new Error('Account export resource access expired')
    if (!tenants.length) return
    const current = await readEpochs(database, tenants, read)
    for (const tenant of tenants) {
      const before = epochs.get(tenant) ?? 0
      const after = current.get(tenant) ?? 0
      if (after === before) continue
      const rows = await queryRows<AccessEvent>(
        database,
        options,
        `SELECT action,detail FROM resource_access_events WHERE "workspaceId"=$1 AND "workspaceEpoch" IS NOT NULL
          AND "workspaceEpoch">$2 AND "workspaceEpoch"<=$3 ORDER BY "workspaceEpoch","createdAt"`,
        [tenant, before, after],
      )
      // Group-membership revocation intentionally advances the epoch without a
      // resource ACL event. Unknown epoch writes are restrictive by contract.
      if (!rows.length || rows.some(restrictiveAccessEvent)) throw new Error(REVOKED)
      epochs.set(tenant, after)
    }
  }

  return Object.freeze({ tenants, checkpoint, ...(read ? { read } : {}) })
}

type KeysetSpec = { select: string; from: string; where: string; order: [string, string] | [string] }
export type OwnedPaginator = (spec: KeysetSpec, cursorOf: (row: Row) => Cursor) => AsyncGenerator<Row>

/** $1 is the account. Only tenant reads also bind the authorized workspace ids at $2. */
function keysetText(spec: KeysetSpec, cursor: Cursor | null, firstCursorParam: 2 | 3) {
  let text = `SELECT ${spec.select} FROM ${spec.from} WHERE ${spec.where}`
  if (cursor) {
    const [first, second] = spec.order
    text += second
      ? ` AND (${first},${second}) > (($${firstCursorParam}),($${firstCursorParam + 1}))`
      : ` AND ${first} > ($${firstCursorParam})`
  }
  text += ` ORDER BY ${spec.order.join(',')} LIMIT ${ACCOUNT_EXPORT_PAGE_SIZE}`
  return text
}

/** Account-owned rows need the same export checkpoints, but no tenant parameter. */
export function createOwnedPaginator(
  userId: string,
  read: (text: string, values: unknown[]) => Promise<Row[]>,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
): OwnedPaginator {
  return async function* (spec, cursorOf) {
    let cursor: Cursor | null = null
    for (;;) {
      signal.throwIfAborted()
      await checkpoint()
      const rows = await read(keysetText(spec, cursor, 2), [userId, ...(cursor ?? [])])
      await checkpoint()
      yield* rows
      if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return
      cursor = cursorOf(rows[rows.length - 1]!)
    }
  }
}

/** Tenant pages recheck the export-start snapshot and ACL epochs around every read. */
async function* scopedRows<T extends Row, R = T>(
  scope: TenantScope, database: Pool, authorization: ExportAuthorization, spec: KeysetSpec,
  cursorOf: (row: T) => Cursor, project?: (row: T) => R,
): AsyncGenerator<R> {
  let cursor: Cursor | null = null
  for (;;) {
    await authorization.checkpoint()
    const rows = await queryRows<T>(database, authorization, keysetText(spec, cursor, 3), [scope.userId, authorization.tenants, ...(cursor ?? [])])
    await authorization.checkpoint()
    for (const row of rows) yield project ? project(row) : row as unknown as R
    if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return
    cursor = cursorOf(rows[rows.length - 1]!)
  }
}

export async function* scopedAccountExportBots(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<Row> {
  yield* scopedRows<Row>(scope, database, authorization, {
    select: 'b.id, b."workspaceId", b.name, b.color, b.shape, b."createdAt"',
    from: 'bots b',
    where: `b."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,b."workspaceId",'bot',b.id,'canReadContent')`,
    order: ['b."createdAt"', 'b.id'],
  }, row => [row.createdAt, row.id])
}

export async function* scopedAccountExportThreads(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<Row> {
  yield* scopedRows<Row>(scope, database, authorization, {
    select: 'r.id, r."workspaceId", r."botId", r."issueId", r.kind, r.status, r.prompt, r."lastReply", r."createdAt", r."finishedAt"',
    from: 'agent_runs r',
    where: `r."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,r."workspaceId",'thread',r.id,'canReadContent')`,
    order: ['r."createdAt"', 'r.id'],
  }, row => [row.createdAt, row.id])
}

async function assertResourceReadable(database: Pool, authorization: ExportAuthorization, userId: string, reference: { workspaceId: string; kind: ResourceKind; id: string }): Promise<void> {
  await authorization.checkpoint()
  const [row] = await queryRows<{ allowed: boolean }>(
    database,
    authorization,
    `SELECT mikka_resource_acl_allowed('account',$1,$2::uuid,$3,$4::uuid,'canReadContent') AS allowed`,
    [userId, reference.workspaceId, reference.kind, reference.id],
  )
  if (!row?.allowed) throw new Error(REVOKED)
  await authorization.checkpoint()
}

export async function* scopedAccountExportThreadMessages(scope: TenantScope, database: Pool, authorization: ExportAuthorization, thread: { id: string; workspaceId: string }): AsyncGenerator<Row> {
  await assertResourceReadable(database, authorization, scope.userId, { workspaceId: thread.workspaceId, kind: 'thread', id: thread.id })
  let cursor: Cursor | null = null
  for (;;) {
    await authorization.checkpoint()
    const values: unknown[] = [thread.id]
    let text = 'SELECT m.text, m."createdAt", m.id FROM run_messages m WHERE m."runId"=$1'
    if (cursor) { text += ' AND (m."createdAt",m.id) > (($2),($3))'; values.push(...cursor) }
    text += ` ORDER BY m."createdAt", m.id LIMIT ${ACCOUNT_EXPORT_PAGE_SIZE}`
    const rows = await queryRows<Row>(database, authorization, text, values)
    await assertResourceReadable(database, authorization, scope.userId, { workspaceId: thread.workspaceId, kind: 'thread', id: thread.id })
    for (const row of rows) yield row
    if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return
    cursor = [rows[rows.length - 1]!.createdAt, rows[rows.length - 1]!.id]
  }
}

async function bindLegacyCoordinatorHistory(scope: TenantScope, database: Pool, authorization: ExportAuthorization): Promise<void> {
  const legacy = await queryRows<Row>(database, authorization, 'SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND "botId" IS NULL LIMIT 1', [scope.userId])
  if (!legacy.length) return
  const { coordinatorBot } = await import('@/lib/coordinator/coordinator-bot')
  await coordinatorBot(scope.userId, null)
  const remaining = await queryRows<Row>(database, authorization, 'SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND "botId" IS NULL LIMIT 1', [scope.userId])
  if (remaining.length) throw new Error('Account export Coordinator history migration is unavailable')
}

export async function* scopedAccountExportBotMessages(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<Row> {
  await authorization.checkpoint()
  await bindLegacyCoordinatorHistory(scope, database, authorization)
  yield* scopedRows<Row>(scope, database, authorization, {
    select: 'm."botId", m.position, m.message, m."createdAt"',
    from: 'coordinator_messages m JOIN bots b ON b.id=m."botId"',
    where: `m."userId"=$1 AND b."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,b."workspaceId",'chat',mikka_chat_resource_id(m."userId",m."botId"),'canReadContent')`,
    order: ['m."botId"', 'm.position'],
  }, row => [row.botId, row.position])
  const lateLegacy = await queryRows<Row>(database, authorization, 'SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND "botId" IS NULL LIMIT 1', [scope.userId])
  if (lateLegacy.length) throw new Error('Account export Coordinator history changed during migration')
}

export async function* scopedAccountExportTasks(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<Row> {
  yield* scopedRows<Row>(scope, database, authorization, {
    select: 'i.id, i.title, i.content, i.status, i.priority, i.scope, i."createdAt", i."updatedAt"',
    from: 'issues i',
    where: `i."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,i."workspaceId",'task',i.id,'canReadContent')`,
    order: ['i."createdAt"', 'i.id'],
  }, row => [row.createdAt, row.id])
}

export async function* scopedAccountExportArtifacts(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<Row> {
  yield* scopedRows<Row>(scope, database, authorization, {
    select: 'a.id, a.title, a.kind, a."latestVersion", a."createdAt", a."updatedAt"',
    from: 'artifacts a',
    where: `a."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,a."workspaceId",'artifact',a.id,'canReadContent')`,
    order: ['a."createdAt"', 'a.id'],
  }, row => [row.createdAt, row.id])
}

function attachmentAuthorization(alias: string, userParam: string): string {
  return `mikka_chat_attachment_visible(${alias}.id,${userParam})
    AND ((${alias}."resourceKind" IN ('chat','thread')
      AND mikka_resource_acl_allowed('account',${userParam},${alias}."workspaceId",${alias}."resourceKind",${alias}."resourceId",'canReadContent'))
      OR (${alias}."resourceKind"='group' AND EXISTS(
        SELECT 1 FROM conversation_members cm WHERE cm."conversationId"=${alias}."resourceId"
          AND cm."memberType"='user' AND cm."memberId"=${userParam} AND cm."leftAt" IS NULL)))`
}

/** Canonical file metadata rows. Byte rechecks use the same predicates below. */
export async function* scopedAccountExportFileRows(scope: TenantScope, database: Pool, authorization: ExportAuthorization): AsyncGenerator<ExportFile> {
  yield* scopedRows<Row & { id: string; artifactId: string; kind: 'html' | 'markdown'; title: string; version: number; size: number; sha256: string; tenant: string }, ExportFile>(scope, database, authorization, {
    select: 'v.id,v."artifactId",a.kind,a.title,v.version,v.size,v.sha256,a."workspaceId" AS tenant',
    from: 'artifact_versions v JOIN artifacts a ON a.id=v."artifactId"',
    where: `a."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,a."workspaceId",'artifact',a.id,'canReadContent')`,
    order: ['v."artifactId"', 'v.version'],
  }, row => [row.artifactId, row.version], row => ({ kind: 'artifact', id: row.id, artifactId: row.artifactId, version: row.version, workspaceId: row.tenant,
    resourceKind: 'artifact', resourceId: row.artifactId,
    name: artifactFileName(row.title, row.kind, row.version), contentType: row.kind === 'html' ? 'text/html' : 'text/markdown', size: row.size, sha256: row.sha256 }))

  yield* scopedRows<Row & { id: string; runId: string; status: string; contentType: string; size: number | null; sha256: string | null; tenant: string }, ExportFile>(scope, database, authorization, {
    select: 'c.id,c."runId",c.status,c."contentType",c.size,c.sha256,c."createdAt",r."workspaceId" AS tenant',
    from: 'run_captures c JOIN agent_runs r ON r.id=c."runId"',
    where: `r."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,r."workspaceId",'thread',r.id,'canReadContent')`,
    order: ['c."createdAt"', 'c.id'],
  }, row => [row.createdAt, row.id], row => ({ kind: 'capture', id: row.id, runId: row.runId, workspaceId: row.tenant,
    resourceKind: 'thread', resourceId: row.runId, name: `capture-${row.id}`, contentType: row.contentType,
    size: row.size, sha256: row.sha256, ...(row.status === 'ready' ? {} : { unavailable: `capture_${row.status}` }) }))

  yield* scopedRows<Row & { id: string; size: number; sha256: string; baseCommit: string; files: number; takenAt: Date; updatedAt: Date; unavailableReason: string | null; tenant: string }, ExportFile>(scope, database, authorization, {
    select: 'c."runId" AS id,octet_length(c.patch)::int AS size,encode(sha256(c.patch),\'hex\') AS sha256,c."baseCommit",c.files,c."takenAt",c."updatedAt",c."unavailableReason",r."workspaceId" AS tenant',
    from: 'run_checkpoints c JOIN agent_runs r ON r.id=c."runId"',
    where: `r."workspaceId"=ANY($2::uuid[])
      AND mikka_resource_acl_allowed('account',$1,r."workspaceId",'thread',r.id,'canReadContent')`,
    order: ['c."runId"'],
  }, row => [row.id], row => ({ kind: 'checkpoint', id: row.id, runId: row.id, workspaceId: row.tenant,
    resourceKind: 'thread', resourceId: row.id, name: `run-${row.id}.patch.gz`, contentType: 'application/gzip',
    baseCommit: row.baseCommit, files: row.files, takenAt: row.takenAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    size: row.size, sha256: row.sha256, ...(row.unavailableReason ? { unavailable: `checkpoint_${row.unavailableReason}` } : {}) }))

  yield* scopedRows<Row & { id: string; name: string; size: number; sha256: string | null; storageKey: string | null; expiredAt: Date | null; mediaType: string; tenant: string; resourceKind: 'chat' | 'thread' | 'group'; resourceId: string }, ExportFile>(scope, database, authorization, {
    select: 'f.id,f.name,f.size,f.sha256,f."storageKey",f."expiredAt",f."mediaType",f."workspaceId" AS tenant,f."createdAt",f."resourceKind",f."resourceId"',
    from: 'chat_attachments f',
    where: `f.state='ready' AND f."removedAt" IS NULL AND f."workspaceId"=ANY($2::uuid[]) AND ${attachmentAuthorization('f', '$1')}`,
    order: ['f."createdAt"', 'f.id'],
  }, row => [row.createdAt, row.id], row => ({ kind: 'attachment', id: row.id, workspaceId: row.tenant,
    resourceKind: row.resourceKind, resourceId: row.resourceId, name: row.name, contentType: row.mediaType, size: row.size, sha256: row.sha256, storageEtag: chatAttachmentStorageEtag(row.storageKey),
    ...(row.expiredAt ? { unavailable: 'attachment_expired' } : {}) }))
}

/**
 * Live byte-authority state for one enumerated file. Ownership alone is never
 * sufficient or required: the predicate is exactly the resource/custody rule
 * used for enumeration, evaluated again after object I/O boundaries.
 */
export async function readAccountExportFileState(
  scope: TenantScope,
  database: Pool,
  file: ExportFile,
  content: boolean,
  includeUnavailable = false,
  authorization?: ExportAuthorization,
): Promise<Row | undefined> {
  if (!file.workspaceId) return undefined
  if (file.kind === 'attachment') {
    const projection = content ? ',"storageKey","inlineData" AS "inlineContent"' : ''
    const [row] = await queryRows<Row>(database, authorization, `SELECT f.id${projection} FROM chat_attachments f
      WHERE f.id=$1 AND f."workspaceId"=$2 AND f.state='ready' AND f."removedAt" IS NULL AND ${attachmentAuthorization('f', '$3')}`,
      [file.id, file.workspaceId, scope.userId])
    return row
  }
  if (file.kind === 'artifact') {
    const projection = content ? ',v."storageKey",v."inlineContent"' : ''
    const [row] = await queryRows<Row>(database, authorization, `SELECT v.id${projection} FROM artifact_versions v JOIN artifacts a ON a.id=v."artifactId"
      WHERE v.id=$1 AND a."workspaceId"=$2
        AND mikka_resource_acl_allowed('account',$3,a."workspaceId",'artifact',a.id,'canReadContent')`, [file.id, file.workspaceId, scope.userId])
    return row
  }
  if (file.kind === 'capture') {
    const projection = content ? ',c."storageKey",c."inlineContent"' : ''
    const [row] = await queryRows<Row>(database, authorization, `SELECT c.id${projection} FROM run_captures c JOIN agent_runs r ON r.id=c."runId"
      WHERE c.id=$1 AND r."workspaceId"=$2 ${includeUnavailable ? '' : "AND c.status='ready'"}
        AND mikka_resource_acl_allowed('account',$3,r."workspaceId",'thread',r.id,'canReadContent')`, [file.id, file.workspaceId, scope.userId])
    return row
  }
  const projection = content ? ',c.patch' : ''
  const [row] = await queryRows<Row>(database, authorization, `SELECT c."runId"${projection} FROM run_checkpoints c JOIN agent_runs r ON r.id=c."runId"
    WHERE c."runId"=$1 AND r."workspaceId"=$2 ${includeUnavailable ? '' : 'AND c."unavailableReason" IS NULL'}
      AND mikka_resource_acl_allowed('account',$3,r."workspaceId",'thread',r.id,'canReadContent')`, [file.id, file.workspaceId, scope.userId])
  return row
}
