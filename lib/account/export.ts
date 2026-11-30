import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, gt, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db, pool } from '@/lib/db'
import { accountDataExports } from '@/lib/db/schema'
import { workspacePool } from '@/lib/workspace-db'
import { activeTaskWorkspaces } from '@/lib/task-workspace'
import { ACCOUNT_EXPORT_PAGE_SIZE, streamExportFiles } from './export-files'

/** How long an emailed download link works. */
export const EXPORT_LINK_TTL_MS = 24 * 60 * 60 * 1000
/** One export request per person per hour: each one sends an email and later reads all their data. */
export const EXPORT_COOLDOWN_MS = 60 * 60 * 1000
const TOKEN_PREFIX = 'mkx_'
const TOKEN_SHAPE = /^mkx_[A-Za-z0-9_-]{43}$/

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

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
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`account-export:${userId}`}, 0))`)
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

/**
 * Whether `token` is a live export link of this person's. A link only ever
 * opens for the account that asked for it, and not after it expires; the file
 * can be downloaded again until then (a browser may retry a download).
 */
export async function claimExport(userId: string, token: string, now = new Date()): Promise<boolean> {
  if (!TOKEN_SHAPE.test(token)) return false
  const [row] = await db.update(accountDataExports).set({ downloadedAt: now })
    .where(liveExport(userId, token, now))
    .returning({ id: accountDataExports.id })
  return Boolean(row)
}

type Row = Record<string, unknown>
const encoder = new TextEncoder()

/**
 * The workspaces this account may read tenant content in, re-read at every
 * page and file checkpoint. Membership, suspension and Enterprise gates are
 * evaluated live: a revocation mid-export removes the tenant's rows from the
 * next page on and stops its protected file bytes at the next checkpoint.
 */
export async function exportTenantIds(userId: string): Promise<string[]> {
  return (await activeTaskWorkspaces(userId)).map(workspace => workspace.id)
}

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
): AsyncGenerator<T> {
  let cursor: Cursor | null = null
  for (;;) {
    signal.throwIfAborted()
    const rows = await query(cursor)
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
export function streamAccountExport(userId: string, now: Date, options: {
  assertCurrent: () => Promise<void>; signal: AbortSignal; database?: Pool
}): ReadableStream<Uint8Array> {
  const database = options.database ?? pool
  const abort = new AbortController()
  const signal = AbortSignal.any([options.signal, abort.signal])
  const tenantsOf = () => exportTenantIds(userId)
  const encode = (text: string) => encoder.encode(text)

  async function* generate() {
    const checkpoint = async () => { await options.assertCurrent(); signal.throwIfAborted() }
    await checkpoint()
    const rows = async (text: string, values: unknown[]) => (await database.query<Row>(text, values)).rows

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
    // Tenant-bound sections: keyset pagination with the tenant filter re-read per page.
    const tenanted = (spec: { select: string; from: string; where: string; order: [string, string] | [string] }, cursorOf: (row: Row) => Cursor) =>
      pages<Row>(async cursor => {
        const query = keysetText(spec, cursor, 3)
        return (await database.query<Row>(query.text, [userId, await tenantsOf(), ...query.cursorValues])).rows
      }, cursorOf, signal)
    // Account-data sections: the same bounded pagination; the tenant list is unused.
    const owned = (spec: { select: string; from: string; where: string; order: [string, string] | [string] }, cursorOf: (row: Row) => Cursor) =>
      pages<Row>(async cursor => {
        const query = keysetText(spec, cursor, 2)
        return (await database.query<Row>(query.text, [userId, ...query.cursorValues])).rows
      }, cursorOf, signal)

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
        const page = (await workspacePool.query<Row>(text, values)).rows
        for (const row of page) yield row
        if (page.length < ACCOUNT_EXPORT_PAGE_SIZE) return
        cursor = [page[page.length - 1]!.joinedAt, page[page.length - 1]!.workspaceId]
      }
    })(), ['workspaceId'])

    yield* section('bots', tenanted({
      select: 'id, "workspaceId", name, color, shape, "createdAt"', from: 'bots', where: '"ownerId"=$1 and "workspaceId"=ANY($2::uuid[])', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]))

    yield* section('agents', owned({
      select: 'id, name, harness, description, instructions, "createdAt"', from: 'agents', where: '"userId"=$1', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]))

    // Threads with their messages nested, exactly like the v1 shape: one thread
    // at a time, its own messages keyset-paginated inside it.
    yield encode(',"threads":[')
    {
      let firstThread = true
      const threads = tenanted({
        select: 'id, "botId", "issueId", kind, status, prompt, "lastReply", "createdAt", "finishedAt"', from: 'agent_runs',
        where: '"userId"=$1 and "workspaceId"=ANY($2::uuid[])', order: ['"createdAt"', 'id'],
      }, row => [row.createdAt, row.id])
      for await (const thread of threads) {
        if (!firstThread) yield encode(',')
        firstThread = false
        yield encode(`${JSON.stringify(thread).slice(0, -1)},"messages":[`)
        let firstMessage = true
        const messages = pages<Row>(async cursor => {
          const values: unknown[] = [thread.id, userId]
          let text = 'select text, "createdAt", id from run_messages where "runId"=$1 and "userId"=$2'
          if (cursor) { text += ' and ("createdAt",id) > (($3),($4))'; values.push(...cursor) }
          text += ` order by "createdAt", id limit ${ACCOUNT_EXPORT_PAGE_SIZE}`
          return (await database.query<Row>(text, values)).rows
        }, row => [row.createdAt, row.id], signal)
        for await (const message of messages) {
          if (!firstMessage) yield encode(',')
          firstMessage = false
          yield encode(JSON.stringify({ text: message.text, createdAt: message.createdAt }))
        }
        yield encode(']}')
      }
      yield encode(']')
    }

    yield* section('botMessages', tenanted({
      select: 'm."botId", m.position, m.message, m."createdAt"', from: 'coordinator_messages m join bots b on b.id = m."botId"',
      where: 'm."userId"=$1 and b."workspaceId"=ANY($2::uuid[])', order: ['m."botId"', 'm.position'],
    }, row => [row.botId, row.position]))

    yield* section('tasks', tenanted({
      select: 'id, title, content, status, priority, scope, "createdAt", "updatedAt"', from: 'issues',
      where: '"userId"=$1 and "workspaceId"=ANY($2::uuid[])', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]))

    yield* section('memory', owned({
      select: 'kind, subject, repository, value, confidence, state, "userEdited", "firstSeenAt", "lastSeenAt", "expiresAt", id', from: 'user_facts',
      where: '"userId"=$1 and state <> \'deleted\'', order: ['"firstSeenAt"', 'id'],
    }, row => [row.firstSeenAt, row.id]), ['id'])

    yield* section('artifacts', tenanted({
      select: 'id, title, kind, "latestVersion", "createdAt", "updatedAt"', from: 'artifacts',
      where: '"userId"=$1 and "workspaceId"=ANY($2::uuid[])', order: ['"createdAt"', 'id'],
    }, row => [row.createdAt, row.id]))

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
    const manifest = yield* streamExportFiles(userId, database, { tenantsOf, assertCurrent: options.assertCurrent, signal })
    yield encode(`],"fileManifest":${JSON.stringify(manifest)}}`)
    await checkpoint()
  }

  const iterator = generate()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try { const next = await iterator.next(); if (next.done) controller.close(); else controller.enqueue(next.value) }
      catch (error) { abort.abort(); await iterator.return(undefined); controller.error(error) }
    },
    async cancel() { abort.abort(); await iterator.return(undefined) },
  })
}
