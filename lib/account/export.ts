import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, gt, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db, pool } from '@/lib/db'
import { accountDataExports } from '@/lib/db/schema'
import { readBoundedPostgres, readBoundedWorkspace } from '@/lib/workspace-read-budget'
import type { TenantScope } from '@/lib/tenant-scope'
import {
  scopedAccountExportArtifacts, scopedAccountExportBotMessages, scopedAccountExportBots, scopedAccountExportTasks,
  scopedAccountExportThreadMessages, scopedAccountExportThreads, startExportAuthorization,
} from '@/lib/tenant-data/export-readers'
import { ACCOUNT_EXPORT_PAGE_SIZE, streamExportFiles } from './export-files'

/** How long an emailed download link works. */
export const EXPORT_LINK_TTL_MS = 24 * 60 * 60 * 1000
/** One export request per person per hour: each one sends an email and later reads all their data. */
export const EXPORT_COOLDOWN_MS = 60 * 60 * 1000
const TOKEN_PREFIX = 'mkx_'
const TOKEN_SHAPE = /^mkx_[A-Za-z0-9_-]{43}$/
const DOWNLOAD_LEASE_MS = 60_000
const DOWNLOAD_RENEW_WITHIN_MS = 30_000

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const exportLock = (userId: string) => sql`select pg_advisory_xact_lock(hashtextextended(${`account-export:${userId}`}, 0))`

export type ExportReservation =
  | { ok: true; id: string; token: string; expiresAt: Date }
  | { ok: false; retryAfterMinutes: number }

/**
 * Reserves an export link unless the person asked for one within the last
 * hour. The check and the insert run in one transaction under a per-person
 * lock, so two clicks cannot both pass. Only the token's hash is stored.
 */
export async function reserveExport(userId: string, now = new Date()): Promise<ExportReservation> {
  return db.transaction(async tx => {
    await tx.execute(exportLock(userId))
    const [latest] = await tx.select({ createdAt: accountDataExports.createdAt }).from(accountDataExports)
      .where(eq(accountDataExports.userId, userId)).orderBy(desc(accountDataExports.createdAt)).limit(1)
    const waited = latest ? now.getTime() - latest.createdAt.getTime() : Infinity
    if (waited < EXPORT_COOLDOWN_MS) return { ok: false as const, retryAfterMinutes: Math.max(1, Math.ceil((EXPORT_COOLDOWN_MS - waited) / 60_000)) }
    const id = crypto.randomUUID()
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const expiresAt = new Date(now.getTime() + EXPORT_LINK_TTL_MS)
    await tx.insert(accountDataExports).values({ id, userId, tokenHash: sha256(token), createdAt: now, expiresAt })
    return { ok: true as const, id, token, expiresAt }
  })
}

/** Gives the reservation back when its email could not be sent, so the person can ask again at once. */
export async function releaseExport(userId: string, id: string): Promise<void> {
  await db.delete(accountDataExports).where(and(eq(accountDataExports.id, id), eq(accountDataExports.userId, userId)))
}

function liveExport(userId: string, token: string, now: Date) {
  return and(eq(accountDataExports.tokenHash, sha256(token)), eq(accountDataExports.userId, userId), gt(accountDataExports.expiresAt, now))
}

/** Recheck the grant while streaming without recording another download. */
export async function isExportCurrent(userId: string, token: string, now = new Date()): Promise<boolean> {
  if (!TOKEN_SHAPE.test(token)) return false
  const [row] = await db.select({ id: accountDataExports.id }).from(accountDataExports).where(liveExport(userId, token, now))
  return Boolean(row)
}

type ExportTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

function withExportLock<T>(userId: string, update: (tx: ExportTransaction, now: Date) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(exportLock(userId))
    // The transaction may have waited for another downloader. Read the
    // database clock only after acquiring the shared account lock.
    const { rows: [row] } = await tx.execute<{ nowMs: number }>(sql`SELECT (extract(epoch from clock_timestamp()) * 1000)::float8 AS "nowMs"`)
    return update(tx, new Date(Math.ceil(row!.nowMs)))
  })
}

const downloadExpiry = (now: Date) => sql`least(${accountDataExports.expiresAt}, ${new Date(now.getTime() + DOWNLOAD_LEASE_MS).toISOString()}::timestamptz)`

interface ExportTransfer {
  assertFresh(): void
  renewIfDue(): Promise<void>
  release(): void
}

type ExportClaim = { status: 'invalid' } | { status: 'busy' } | { status: 'claimed'; transfer: ExportTransfer }

function logExportCleanupError(event: 'account_export_download_release_failed' | 'account_export_stream_drain_failed', error: unknown) {
  const cause = error instanceof Error ? error.cause ?? error : error
  const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
  console.warn(event, { name: cause instanceof Error ? cause.name : 'UnknownError', code })
}

function exportTransfer(userId: string, grantId: string, downloadId: string, deadline: number): ExportTransfer {
  let released = false
  const owner = and(eq(accountDataExports.userId, userId), eq(accountDataExports.id, grantId), eq(accountDataExports.activeDownloadId, downloadId))
  function assertFresh() {
    if (released || performance.now() >= deadline) throw new Error('Account export download lease expired')
  }

  return {
    assertFresh,
    async renewIfDue() {
      assertFresh()
      const started = performance.now()
      if (deadline - started > DOWNLOAD_RENEW_WITHIN_MS) return
      const remaining = await withExportLock(userId, async (tx, now) => {
        const [row] = await tx.update(accountDataExports).set({ activeDownloadExpiresAt: downloadExpiry(now) })
          .where(and(owner, gt(accountDataExports.activeDownloadExpiresAt, now), gt(accountDataExports.expiresAt, now)))
          .returning({ expiresAt: accountDataExports.activeDownloadExpiresAt })
        return row?.expiresAt ? row.expiresAt.getTime() - now.getTime() : 0
      })
      // An old in-flight pull cannot emit after its original local fence,
      // even if a renewal reached PostgreSQL before the response arrived.
      assertFresh()
      deadline = started + remaining
      assertFresh()
    },
    release() {
      if (released) return
      released = true
      // HTTP close does not wait on cleanup. Expiry also covers database
      // failure or a process crash before the cleanup write.
      void db.update(accountDataExports).set({ activeDownloadId: null, activeDownloadExpiresAt: null })
        .where(owner).catch((error: unknown) => {
          logExportCleanupError('account_export_download_release_failed', error)
        })
    },
  }
}

/** Admit one transfer across all this account's live links. A grant may be
 * retried after the active transfer closes, until the original grant expires. */
export async function claimExport(userId: string, token: string): Promise<ExportClaim> {
  if (!TOKEN_SHAPE.test(token)) return { status: 'invalid' }
  const started = performance.now()
  return withExportLock(userId, async (tx, now): Promise<ExportClaim> => {
    const [grant] = await tx.select({ id: accountDataExports.id }).from(accountDataExports).where(liveExport(userId, token, now))
    if (!grant) return { status: 'invalid' }
    const [busy] = await tx.select({ id: accountDataExports.id }).from(accountDataExports)
      .where(and(eq(accountDataExports.userId, userId), gt(accountDataExports.activeDownloadExpiresAt, now))).limit(1)
    if (busy) return { status: 'busy' }
    const downloadId = crypto.randomUUID()
    const [row] = await tx.update(accountDataExports).set({
      downloadedAt: now, activeDownloadId: downloadId, activeDownloadExpiresAt: downloadExpiry(now),
    }).where(and(eq(accountDataExports.id, grant.id), liveExport(userId, token, now)))
      .returning({ expiresAt: accountDataExports.activeDownloadExpiresAt })
    if (!row?.expiresAt) return { status: 'invalid' }
    // Anchor to local monotonic time before the transaction. Lock, network
    // and commit latency can only shorten this process's output fence.
    return { status: 'claimed', transfer: exportTransfer(userId, grant.id, downloadId, started + row.expiresAt.getTime() - now.getTime()) }
  })
}

type Row = Record<string, unknown>
const encoder = new TextEncoder()

type Cursor = readonly unknown[]

/**
 * Stable keyset pagination. The cursor never goes backwards, so rows inserted
 * or deleted while the export runs cannot duplicate or reorder output: a row
 * created mid-export may appear when its key passes the cursor, a deleted row
 * simply never does. Each page re-reads the tenant set.
 */
async function* pages<T extends Row>(
  query: (cursor: Cursor | null) => Promise<T[]>,
  cursorOf: (row: T) => Cursor,
  signal: AbortSignal,
  checkpoint?: () => Promise<void>,
): AsyncGenerator<T> {
  let cursor: Cursor | null = null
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
function keysetText(spec: {
  select: string; from: string; where: string; order: [string, string] | [string]
}, cursor: Cursor | null, firstCursorParam: number): { text: string; cursorValues: unknown[] } {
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

/**
 * Everything the person keeps in Mikka, as plain data, streamed section by
 * section. Each query names its columns: no password hashes, OAuth or session
 * tokens, API keys, secret names or digests, saved-login secrets, or push
 * tokens are ever selected.
 *
 * Account data (profile, preferences, personal connections) exports as before.
 * Tenant resources — threads, tasks, bots, artifacts and their files — enter
 * only when the row's immutable tenant is one the account may read right now,
 * exactly like the ordinary artifact/thread readers: authorship is never a
 * substitute for membership. Rows without a trustworthy tenant binding are
 * quarantined out rather than guessed into a tenant.
 */
export function streamAccountExport(scope: TenantScope, now: Date, options: {
  assertCurrent: () => Promise<void>; signal: AbortSignal; database?: Pool; transfer?: ExportTransfer
}): ReadableStream<Uint8Array> {
  const userId = scope.userId
  const database = options.database ?? pool
  const abort = new AbortController()
  const signal = AbortSignal.any([options.signal, abort.signal])
  let metadataCleanupUnconfirmed = false
  const markMetadataCleanupUnconfirmed = () => { metadataCleanupUnconfirmed = true }
  const encode = (text: string) => encoder.encode(text)

  async function* generate() {
    await options.assertCurrent()
    const readRows = async <T extends Row = Row>(text: string, values: unknown[]): Promise<T[]> =>
      (await readBoundedPostgres(database, { deadline: Date.now() + 10_000, signal },
        client => client.query<T>(text, values),
        markMetadataCleanupUnconfirmed)).rows
    const readSnapshot = <T>(read: (client: Parameters<Parameters<typeof readBoundedPostgres>[2]>[0]) => Promise<T>): Promise<T> =>
      readBoundedPostgres(database, { deadline: Date.now() + 10_000, signal }, read, markMetadataCleanupUnconfirmed, { isolation: 'repeatable read' })
    const authorization = await startExportAuthorization(scope, database, options.assertCurrent, { read: readRows, readSnapshot })
    const checkpoint = async () => { await authorization.checkpoint(); signal.throwIfAborted() }
    await checkpoint()
    const rows = (text: string, values: unknown[]) => readRows<Row>(text, values)

    // Serialize one array section: rows one at a time, never the whole history.
    async function* section(name: string, source: AsyncGenerator<Row>, omit: string[] = []) {
      yield encode(`,"${name}":[`)
      let first = true
      for await (const row of source) {
        if (!first) yield encode(',')
        first = false
        yield encode(JSON.stringify(omit.length ? Object.fromEntries(Object.entries(row).filter(([key]) => !omit.includes(key))) : row))
      }
      yield encode(']')
    }
    // Account-data sections: the same bounded pagination; the tenant list is unused.
    const owned = (spec: { select: string; from: string; where: string; order: [string, string] | [string] }, cursorOf: (row: Row) => Cursor) =>
      pages<Row>(async cursor => {
        const query = keysetText(spec, cursor, 2)
        return rows(query.text, [userId, ...query.cursorValues])
      }, cursorOf, signal, checkpoint)

    yield encode('{"format":"mikka-account-export","version":1,"exportedAt":')
    yield encode(JSON.stringify(now.toISOString()))
    yield encode(',"profile":')
    const [profile] = await rows('select id, name, email, "emailVerified", image, "createdAt" from "user" where id = $1', [userId])
    yield encode(JSON.stringify(profile ?? null))

    yield* section('signInMethods', owned({
      select: '"providerId" as provider, "createdAt", id', from: 'account', where: '"userId"=$1', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]), ['id'])

    const [preferences] = await rows('select "pushDecide", "pushReview", "pushFinished", "pushBriefing", "organizationInvitationEmails", "pushWhen", "memoryEnabled", "updatedAt" from user_preferences where "userId" = $1', [userId])
    yield encode(`,"preferences":${JSON.stringify(preferences ?? null)}`)
    const [timeZone] = await rows('select "timeZone", "updatedAt" from user_time_zones where "userId" = $1', [userId])
    yield encode(`,"timeZone":${JSON.stringify(timeZone ?? null)}`)

    yield* section('workspaces', (async function* () {
      let cursor: Cursor | null = null
      for (;;) {
        signal.throwIfAborted()
        const values: unknown[] = [userId]
        let text = 'select w.name, m.role, m.status, m."createdAt" as "joinedAt", m."workspaceId" from mikka_workspace_members m join mikka_workspaces w on w.id = m."workspaceId" where m."userId"=$1'
        if (cursor) { text += ' and (m."createdAt",m."workspaceId") > (($2),($3))'; values.push(...cursor) }
        text += ` order by m."createdAt", m."workspaceId" limit ${ACCOUNT_EXPORT_PAGE_SIZE}`
        // Workspace membership rows live in the workspace database, never the app one.
        const page = (await readBoundedWorkspace({ deadline: Date.now() + 10_000, signal },
          client => client.query<Row>(text, values),
          markMetadataCleanupUnconfirmed)).rows
        for (const row of page) yield row
        if (page.length < ACCOUNT_EXPORT_PAGE_SIZE) return
        cursor = [page[page.length - 1]!.joinedAt, page[page.length - 1]!.workspaceId]
      }
    })(), ['workspaceId'])

    yield* section('bots', scopedAccountExportBots(scope, database, authorization))

    yield* section('agents', owned({
      select: 'id, name, harness, description, instructions, "createdAt"', from: 'agents', where: '"userId"=$1', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]))

    // Threads with their messages nested, exactly like the v1 shape: one thread
    // at a time, its own messages keyset-paginated inside it.
    yield encode(',"threads":[')
    {
      let firstThread = true
      const threads = scopedAccountExportThreads(scope, database, authorization)
      for await (const tenantThread of threads) {
        if (!firstThread) yield encode(',')
        firstThread = false
        const { workspaceId: threadTenant, ...thread } = tenantThread
        yield encode(`${JSON.stringify(thread).slice(0, -1)},"messages":[`)
        let firstMessage = true
        const messages = scopedAccountExportThreadMessages(scope, database, authorization, { id: tenantThread.id as string, workspaceId: threadTenant as string })
        for await (const message of messages) {
          if (!firstMessage) yield encode(',')
          firstMessage = false
          yield encode(JSON.stringify({ text: message.text, createdAt: message.createdAt }))
        }
        yield encode(']}')
      }
      yield encode(']')
    }

    yield* section('botMessages', scopedAccountExportBotMessages(scope, database, authorization))

    yield* section('tasks', scopedAccountExportTasks(scope, database, authorization))

    yield* section('memory', owned({
      select: 'kind, subject, repository, value, confidence, state, "userEdited", "firstSeenAt", "lastSeenAt", "expiresAt", id', from: 'user_facts',
      where: '"userId"=$1 and state <> \'deleted\'', order: ['"firstSeenAt"', 'id'],
    }, row => [row.firstSeenAt, row.id]), ['id'])

    yield* section('artifacts', scopedAccountExportArtifacts(scope, database, authorization))

    yield* section('savedLogins', owned({
      select: 'origin, alt_origins as "altOrigins", username, auth_kind as "authKind", created_at as "createdAt", last_used_at as "lastUsedAt", id', from: 'credentials',
      where: 'user_id=$1 and revoked_at is null', order: ['created_at', 'id'],
    }, row => [row.createdAt, row.id]), ['id'])

    // The connections object, streamed entry by entry in the v1 key order.
    yield encode(',"connections":{"integrations":[')
    {
      let first = true
      const integrations = owned({
        select: 'toolkit, email, "isDefault", "updatedAt", "accountId"', from: 'composio_accounts', where: '"userId"=$1', order: ['toolkit', '"accountId"'],
      }, row => [row.toolkit, row.accountId])
      for await (const row of integrations) {
        if (!first) yield encode(',')
        first = false
        const { accountId: _omit, ...projection } = row
        yield encode(JSON.stringify(projection))
      }
    }
    yield encode(']')
    const linear = await rows('select "organizationName", "createdAt", "revokedAt" from linear_connections where "userId" = $1', [userId])
    yield encode(`,"linear":${JSON.stringify(linear)}`)
    const telegram = await rows('select "telegramUserName", "linkedAt" from telegram_links where "userId" = $1', [userId])
    yield encode(`,"telegram":${JSON.stringify(telegram)}`)
    yield encode(',"repositories":[')
    {
      let first = true
      const repositories = owned({
        select: '"remoteKey", "verifiedAt"', from: 'github_repository_installations', where: '"userId"=$1', order: ['"remoteKey"'],
      }, row => [row.remoteKey])
      for await (const row of repositories) {
        if (!first) yield encode(',')
        first = false
        yield encode(JSON.stringify(row))
      }
    }
    yield encode(']')
    yield encode(',"devices":[')
    {
      let first = true
      const devices = owned({
        select: 'name, kind, platform, hostname, "lastSeenAt", "createdAt", id', from: 'devices', where: '"ownerId"=$1', order: ['"createdAt"', 'id'],
      }, row => [row.createdAt, row.id])
      for await (const row of devices) {
        if (!first) yield encode(',')
        first = false
        const { id: _omit, ...projection } = row
        yield encode(JSON.stringify(projection))
      }
    }
    yield encode(']')
    yield encode(',"subscriptions":[')
    {
      let first = true
      const subscriptions = owned({
        select: 'provider, "accountLabel", state, "createdAt", id', from: 'byos_connections', where: '"ownerId"=$1 and "removedAt" is null', order: ['"createdAt"', 'id'],
      }, row => [row.createdAt, row.id])
      for await (const row of subscriptions) {
        if (!first) yield encode(',')
        first = false
        const { id: _omit, ...projection } = row
        yield encode(JSON.stringify(projection))
      }
    }
    yield encode(']}')

    // Files: metadata and bytes carry their tenant reference, and every
    // checkpoint re-reads both the grant and the tenant before more bytes move.
    yield encode(',"files":[')
    const manifest = yield* streamExportFiles(scope, database, { authorization, signal })
    await checkpoint()
    yield encode(`],"fileManifest":${JSON.stringify(manifest)}}`)
  }

  const iterator = generate()
  let streamController: ReadableStreamDefaultController<Uint8Array>
  let draining: Promise<void> | undefined
  function finish() {
    options.signal.removeEventListener('abort', onRequestAbort)
    // On uncertain physical cleanup the existing lease expiry remains the fence.
    if (!metadataCleanupUnconfirmed) options.transfer?.release()
  }
  function drain() {
    abort.abort()
    return draining ??= iterator.return(undefined)
      .then(() => {}, error => logExportCleanupError('account_export_stream_drain_failed', error))
      .finally(finish)
  }
  function onRequestAbort() {
    streamController.error(options.signal.reason)
    // Close the response promptly, but keep admission while a pending pull
    // drains. A stuck process still loses the expired lease without polling.
    void drain()
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (!options.transfer) return
      options.signal.addEventListener('abort', onRequestAbort, { once: true })
      if (options.signal.aborted) onRequestAbort()
    },
    async pull(controller) {
      try {
        signal.throwIfAborted()
        await options.transfer?.renewIfDue()
        signal.throwIfAborted()
        options.transfer?.assertFresh()
        const next = await iterator.next()
        signal.throwIfAborted()
        options.transfer?.assertFresh()
        if (next.done) {
          finish()
          controller.close()
        } else controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
        void drain()
      }
    },
    cancel: drain,
  }, options.transfer ? { highWaterMark: 0 } : undefined)
}
