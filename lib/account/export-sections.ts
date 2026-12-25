import 'server-only'
import type { Pool } from 'pg'
import { readBoundedWorkspace } from '@/lib/workspace-read-budget'
import type { TenantScope } from '@/lib/tenant-scope'
import {
  scopedAccountExportThreadMessages,
  scopedAccountExportThreads,
  type ExportAuthorization,
} from '@/lib/tenant-data/export-readers'
import { ACCOUNT_EXPORT_PAGE_SIZE } from './export-files'

export type ExportRow = Record<string, unknown>
type ExportCursor = readonly unknown[]
type KeysetSpec = { select: string; from: string; where: string; order: [string, string] | [string] }

const encoder = new TextEncoder()
export const encodeExport = (text: string) => encoder.encode(text)

/**
 * Stable keyset pagination. The cursor never goes backwards, so rows inserted
 * or deleted while the export runs cannot duplicate or reorder output: a row
 * created mid-export may appear when its key passes the cursor, a deleted row
 * simply never does. Each page re-reads the tenant set.
 */
async function* exportPages<T extends ExportRow>(
  query: (cursor: ExportCursor | null) => Promise<T[]>,
  cursorOf: (row: T) => ExportCursor,
  signal: AbortSignal,
  checkpoint?: () => Promise<void>,
): AsyncGenerator<T> {
  let cursor: ExportCursor | null = null
  for (;;) {
    signal.throwIfAborted()
    await checkpoint?.()
    const rows = await query(cursor)
    await checkpoint?.()
    for (const row of rows) yield row
    if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return
    cursor = cursorOf(rows[rows.length - 1]!)
  }
}

/** Assemble one keyset page. $1 is the user, $2 the tenant ids, then cursor values. */
function keysetText(spec: KeysetSpec, cursor: ExportCursor | null, firstCursorParam: number): { text: string; cursorValues: unknown[] } {
  let text = `SELECT ${spec.select} FROM ${spec.from} WHERE ${spec.where}`
  const cursorValues: unknown[] = []
  if (cursor) {
    const [first, second] = spec.order
    text += second
      ? ` AND (${first},${second}) > (($${firstCursorParam}),($${firstCursorParam + 1}))`
      : ` AND ${first} > ($${firstCursorParam})`
    cursorValues.push(...cursor)
  }
  text += ` ORDER BY ${spec.order.join(',')} LIMIT ${ACCOUNT_EXPORT_PAGE_SIZE}`
  return { text, cursorValues }
}

export type OwnedPaginator = (spec: KeysetSpec, cursorOf: (row: ExportRow) => ExportCursor) => AsyncGenerator<ExportRow>

export function createOwnedPaginator(
  userId: string,
  rows: (text: string, values: unknown[]) => Promise<ExportRow[]>,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
): OwnedPaginator {
  return (spec, cursorOf) =>
    exportPages<ExportRow>(async cursor => {
      const query = keysetText(spec, cursor, 2)
      return rows(query.text, [userId, ...query.cursorValues])
    }, cursorOf, signal, checkpoint)
}

async function* streamArrayItems(source: AsyncGenerator<ExportRow>, omit: readonly string[] = []) {
  let first = true
  for await (const row of source) {
    if (!first) yield encodeExport(',')
    first = false
    yield encodeExport(JSON.stringify(omit.length ? Object.fromEntries(Object.entries(row).filter(([key]) => !omit.includes(key))) : row))
  }
}

/** Serialize one array section: rows one at a time, never the whole history. */
export async function* streamJsonSection(name: string, source: AsyncGenerator<ExportRow>, omit: readonly string[] = []) {
  yield encodeExport(`,"${name}":[`)
  yield* streamArrayItems(source, omit)
  yield encodeExport(']')
}

export async function* streamWorkspacesSection(
  userId: string,
  signal: AbortSignal,
  markMetadataCleanupUnconfirmed: () => void,
) {
  async function* workspacePages(): AsyncGenerator<ExportRow> {
    let cursor: ExportCursor | null = null
    for (;;) {
      signal.throwIfAborted()
      const values: unknown[] = [userId]
      let text = 'select w.name, m.role, m.status, m."createdAt" as "joinedAt", m."workspaceId" from mikka_workspace_members m join mikka_workspaces w on w.id = m."workspaceId" where m."userId"=$1'
      if (cursor) { text += ' and (m."createdAt",m."workspaceId") > (($2),($3))'; values.push(...cursor) }
      text += ` order by m."createdAt", m."workspaceId" limit ${ACCOUNT_EXPORT_PAGE_SIZE}`
      // Workspace membership rows live in the workspace database, never the app one.
      const page = (await readBoundedWorkspace({ deadline: Date.now() + 10_000, signal },
        client => client.query<ExportRow>(text, values),
        markMetadataCleanupUnconfirmed)).rows
      for (const row of page) yield row
      if (page.length < ACCOUNT_EXPORT_PAGE_SIZE) return
      cursor = [page[page.length - 1]!.joinedAt, page[page.length - 1]!.workspaceId]
    }
  }
  yield* streamJsonSection('workspaces', workspacePages(), ['workspaceId'])
}

export async function* streamThreadsSection(
  scope: TenantScope,
  database: Pool,
  authorization: ExportAuthorization,
) {
  // Threads with their messages nested, exactly like the v1 shape: one thread
  // at a time, its own messages keyset-paginated inside it.
  yield encodeExport(',"threads":[')
  let firstThread = true
  const threads = scopedAccountExportThreads(scope, database, authorization)
  for await (const tenantThread of threads) {
    if (!firstThread) yield encodeExport(',')
    firstThread = false
    const { workspaceId: threadTenant, ...thread } = tenantThread
    yield encodeExport(`${JSON.stringify(thread).slice(0, -1)},"messages":[`)
    let firstMessage = true
    const messages = scopedAccountExportThreadMessages(scope, database, authorization, { id: tenantThread.id as string, workspaceId: threadTenant as string })
    for await (const message of messages) {
      if (!firstMessage) yield encodeExport(',')
      firstMessage = false
      yield encodeExport(JSON.stringify({ text: message.text, createdAt: message.createdAt }))
    }
    yield encodeExport(']}')
  }
  yield encodeExport(']')
}

export async function* streamConnectionsSection(
  userId: string,
  rows: (text: string, values: unknown[]) => Promise<ExportRow[]>,
  owned: OwnedPaginator,
) {
  // The connections object, streamed entry by entry in the v1 key order.
  yield encodeExport(',"connections":{"integrations":[')
  yield* streamArrayItems(owned({
    select: 'toolkit, email, "isDefault", "updatedAt", "accountId"', from: 'composio_accounts', where: '"userId"=$1', order: ['toolkit', '"accountId"'],
  }, row => [row.toolkit, row.accountId]), ['accountId'])
  yield encodeExport(']')
  const linear = await rows('select "organizationName", "createdAt", "revokedAt" from linear_connections where "userId" = $1', [userId])
  yield encodeExport(`,"linear":${JSON.stringify(linear)}`)
  const telegram = await rows('select "telegramUserName", "linkedAt" from telegram_links where "userId" = $1', [userId])
  yield encodeExport(`,"telegram":${JSON.stringify(telegram)}`)
  yield* streamJsonSection('repositories', owned({
    select: '"remoteKey", "verifiedAt"', from: 'github_repository_installations', where: '"userId"=$1', order: ['"remoteKey"'],
  }, row => [row.remoteKey]))
  yield* streamJsonSection('devices', owned({
    select: 'name, kind, platform, hostname, "lastSeenAt", "createdAt", id', from: 'devices', where: '"ownerId"=$1', order: ['"createdAt"', 'id'],
  }, row => [row.createdAt, row.id]), ['id'])
  yield* streamJsonSection('subscriptions', owned({
    select: 'provider, "accountLabel", state, "createdAt", id', from: 'byos_connections', where: '"ownerId"=$1 and "removedAt" is null', order: ['"createdAt"', 'id'],
  }, row => [row.createdAt, row.id]), ['id'])
  yield encodeExport('}')
}
