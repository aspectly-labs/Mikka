import 'server-only'
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { personalAccessTokens } from '@/lib/db/token-schema'
import { recordAudit } from '@/lib/audit/record'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import { checkExpiry, createTokenInput, DEFAULT_API_SCOPES, generatePersonalAccessToken, hashPersonalAccessToken, isLegacyToken, LEGACY_SCOPE, legacyTokenInput, PAT_ACTIVE_LIMIT, PAT_SHAPE, publicTokenScopes, revokeTokenInput, rotateTokenInput, type ApiScope, type TokenScope } from './format'
import { reviewSessionsRevoked } from '../coding-workspace/review-sessions'
import { tokenRevision } from './principal'

/** A token as listed. Never carries the hash or the plaintext. */
export interface PersonalAccessTokenView {
  id: string
  name: string
  /** Last 4 characters; show as mkp_…abcd. */
  hint: string
  /** Public `/api/v1` scopes; empty for a legacy token. */
  scopes: ApiScope[]
  /** A pre-M4 token that may only use the legacy API surface. */
  legacy: boolean
  createdAt: string
  expiresAt: string | null
  lastUsedAt: string | null
  rotatedAt: string | null
  expired: boolean
}

export interface CreatedPersonalAccessToken extends PersonalAccessTokenView {
  /** The only time the plaintext leaves the server. Not retrievable later. */
  token: string
}

type Row = typeof personalAccessTokens.$inferSelect

const view = (row: Row, now: Date): PersonalAccessTokenView => ({
  id: row.id, name: row.name, hint: row.hint,
  scopes: publicTokenScopes(row.scopes),
  legacy: isLegacyToken(row.scopes),
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt?.toISOString() ?? null,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  rotatedAt: row.rotatedAt?.toISOString() ?? null,
  expired: !!row.expiresAt && row.expiresAt.getTime() <= now.getTime(),
})

/** SQLSTATE (5 chars) on the error or its cause chain; app codes like 'tokenNotFound' are ignored. */
const pgCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : pgCode((error as { cause?: unknown }).cause)
}
/** Generic stand-in for a DB failure: no cause, params (tokenHash) or query text. */
export class TokenStoreError extends Error {
  constructor(readonly pgCode?: string) { super(`personal access token store query failed${pgCode ? ` (${pgCode})` : ''}`); this.name = 'TokenStoreError' }
}
/** DrizzleQueryError puts the bound params (incl. tokenHash) in its message; replace it before it can reach a log. */
async function guardTokenDb<T>(work: () => Promise<T>): Promise<T> {
  try { return await work() } catch (error) {
    if (error instanceof WorkspaceError || error instanceof TokenStoreError) throw error
    if ((error as Error)?.name !== 'DrizzleQueryError' && pgCode(error) === undefined) throw error
    throw new TokenStoreError(pgCode(error))
  }
}

/** Who made the change, for the audit row written inside the token transaction. */
export interface TokenAuditContext { actorName: string; ip?: string | null; geoCity?: string | null; geoCountry?: string | null; geoRegion?: string | null }

async function requireMember(userId: string, workspaceId: string) {
  await workspaceDb.transaction(tx => requireWorkspace(tx, workspaceId, userId))
}

/**
 * Creates a `/api/v1` token for the person in this workspace. Only its sha256
 * is stored; the plaintext is returned here once. `scopes` defaults to the
 * full public set, so a caller that omits it never gets legacy access. Errors:
 * validationGeneric (bad name or expiry), tokenLimitReached (PAT_ACTIVE_LIMIT
 * active tokens), workspaceAccessDenied.
 */
export async function createPersonalAccessToken(userId: string, workspaceId: string, input: unknown, now = new Date(), audit?: TokenAuditContext): Promise<CreatedPersonalAccessToken> {
  const { name, expiresAt, scopes } = createTokenInput.parse(input)
  return createToken(userId, workspaceId, { name, expiresAt }, scopes ?? [...DEFAULT_API_SCOPES], now, audit)
}

/**
 * Creates a pre-M4 token that may only use the legacy API surface. Only tests
 * and the migration backfill may call this: no server action or HTTP route
 * exposes it, and `legacy:full` is never accepted from user input.
 * @internal
 */
export async function createLegacyPersonalAccessToken(userId: string, workspaceId: string, input: unknown, now = new Date(), audit?: TokenAuditContext): Promise<CreatedPersonalAccessToken> {
  const { name, expiresAt } = legacyTokenInput.parse(input)
  return createToken(userId, workspaceId, { name, expiresAt }, [LEGACY_SCOPE], now, audit)
}

async function createToken(userId: string, workspaceId: string, input: { name: string; expiresAt?: string | null }, tokenScopes: TokenScope[], now: Date, audit?: TokenAuditContext): Promise<CreatedPersonalAccessToken> {
  const { name, expiresAt } = input
  let expiry: Date | null
  try { expiry = checkExpiry(expiresAt, now) } catch (error) { throw new WorkspaceError('validationGeneric', { cause: error }) }
  await requireMember(userId, workspaceId)
  const { token, tokenHash, hint } = generatePersonalAccessToken()
  const row = await guardTokenDb(() => db.transaction(async tx => {
    // A plain count: concurrent creates can briefly pass the soft cap by a few tokens (no lock).
    const [{ active }] = await tx.select({ active: sql<number>`count(*)::int` }).from(personalAccessTokens)
      .where(and(eq(personalAccessTokens.userId, userId), eq(personalAccessTokens.workspaceId, workspaceId), isNull(personalAccessTokens.revokedAt),
        // Expired tokens no longer hold a slot toward PAT_ACTIVE_LIMIT.
        or(isNull(personalAccessTokens.expiresAt), gt(personalAccessTokens.expiresAt, now))))
    if (active >= PAT_ACTIVE_LIMIT) throw new WorkspaceError('tokenLimitReached')
    const [saved] = await tx.insert(personalAccessTokens).values({ id: crypto.randomUUID(), userId, workspaceId, name, tokenHash, hint, scopes: tokenScopes, createdAt: now, expiresAt: expiry }).returning()
    // MIKKA-DB token writes are audited inside this transaction (lib/audit/record.ts), never with recordAuditSafe.
    if (audit) {
      const { actorName, ...request } = audit
      await recordAudit(tx, { workspaceId, actor: { type: 'user', id: userId, name: actorName }, action: 'token.created', target: { type: 'token', id: saved.id, label: name }, metadata: { tokenName: name, expiresAt: expiry?.toISOString() ?? null, scopes: tokenScopes }, ...request })
    }
    return saved
  }))
  return { ...view(row, now), token }
}

/** The person's unrevoked tokens in this workspace, newest first (expired ones included, flagged). */
export async function listPersonalAccessTokens(userId: string, workspaceId: string, now = new Date()): Promise<PersonalAccessTokenView[]> {
  await requireMember(userId, workspaceId)
  const rows = await guardTokenDb(() => db.select().from(personalAccessTokens)
    .where(and(eq(personalAccessTokens.userId, userId), eq(personalAccessTokens.workspaceId, workspaceId), isNull(personalAccessTokens.revokedAt)))
    .orderBy(desc(personalAccessTokens.createdAt), desc(personalAccessTokens.id)))
  return rows.map(row => view(row, now))
}

/** Revokes one of the person's own tokens. Someone else's, unknown or already revoked → tokenNotFound. */
export async function revokePersonalAccessToken(userId: string, workspaceId: string, input: unknown, now = new Date(), audit?: TokenAuditContext): Promise<{ id: string }> {
  const { id } = revokeTokenInput.parse(input)
  await requireMember(userId, workspaceId)
  return guardTokenDb(() => db.transaction(async tx => {
    const [revoked] = await tx.update(personalAccessTokens).set({ revokedAt: now })
      .where(and(eq(personalAccessTokens.id, id), eq(personalAccessTokens.userId, userId), eq(personalAccessTokens.workspaceId, workspaceId), isNull(personalAccessTokens.revokedAt)))
      .returning({ id: personalAccessTokens.id, name: personalAccessTokens.name })
    if (!revoked) throw new WorkspaceError('tokenNotFound')
    reviewSessionsRevoked(tx, { credentialKind: 'pat', credentialId: revoked.id }, 'credential_revoked')
    if (audit) {
      const { actorName, ...request } = audit
      await recordAudit(tx, { workspaceId, actor: { type: 'user', id: userId, name: actorName }, action: 'token.revoked', target: { type: 'token', id, label: revoked.name }, ...request })
    }
    return { id: revoked.id }
  }))
}

/**
 * Replaces a token's secret in place, keeping its id, scopes and expiry. The old
 * secret stops working immediately; the new plaintext is returned once. An
 * unknown, revoked or expired token is tokenNotFound.
 *
 * Two concurrent rotations both succeed and the last commit wins; the earlier
 * caller's plaintext is invalid by then. A caller should disable its control
 * while the action is pending, so this only matters for a deliberate race.
 */
export async function rotatePersonalAccessToken(userId: string, workspaceId: string, input: unknown, now = new Date(), audit?: TokenAuditContext): Promise<CreatedPersonalAccessToken> {
  const { id } = rotateTokenInput.parse(input)
  await requireMember(userId, workspaceId)
  const { token, tokenHash, hint } = generatePersonalAccessToken()
  const row = await guardTokenDb(() => db.transaction(async tx => {
    const [rotated] = await tx.update(personalAccessTokens).set({ tokenHash, hint, lastUsedAt: null, rotatedAt: now })
      .where(and(eq(personalAccessTokens.id, id), eq(personalAccessTokens.userId, userId), eq(personalAccessTokens.workspaceId, workspaceId),
        isNull(personalAccessTokens.revokedAt), sql`(${personalAccessTokens.expiresAt} is null or ${personalAccessTokens.expiresAt} > ${now})`))
      .returning()
    if (!rotated) throw new WorkspaceError('tokenNotFound')
    if (audit) {
      const { actorName, ...request } = audit
      await recordAudit(tx, { workspaceId, actor: { type: 'user', id: userId, name: actorName }, action: 'token.rotated', target: { type: 'token', id, label: rotated.name }, ...request })
    }
    return rotated
  }))
  return { ...view(row, now), token }
}

export interface TokenPrincipal {
  tokenId: string
  userId: string
  workspaceId: string
  scopes: TokenScope[]
  [tokenRevision]: string
}

type PrincipalRow = { tokenId: string; userId: string; workspaceId: string; scopes: string[]; tokenHash: string }
const principalColumns = {
  tokenId: personalAccessTokens.id,
  userId: personalAccessTokens.userId,
  workspaceId: personalAccessTokens.workspaceId,
  scopes: personalAccessTokens.scopes,
  tokenHash: personalAccessTokens.tokenHash,
}

function principal({ tokenHash, ...row }: PrincipalRow): TokenPrincipal {
  const verified = { ...row, scopes: row.scopes as TokenScope[], [tokenRevision]: tokenHash }
  return Object.defineProperty(verified, tokenRevision, { enumerable: false, writable: false })
}

/**
 * The owner of a valid token, or null (bad shape, unknown, revoked or expired).
 * Looks up by hash, so the plaintext is never compared or stored; bumps
 * lastUsedAt at most once a minute. Membership is re-checked by callers.
 */
export async function verifyPersonalAccessToken(token: string, now = new Date()): Promise<TokenPrincipal | null> {
  if (!PAT_SHAPE.test(token)) return null
  return guardTokenDb(async () => {
  const [row] = await db.update(personalAccessTokens).set({ lastUsedAt: now })
    .where(and(
      eq(personalAccessTokens.tokenHash, hashPersonalAccessToken(token)),
      isNull(personalAccessTokens.revokedAt),
      sql`(${personalAccessTokens.expiresAt} is null or ${personalAccessTokens.expiresAt} > ${now})`,
      sql`(${personalAccessTokens.lastUsedAt} is null or ${personalAccessTokens.lastUsedAt} < ${now}::timestamptz - interval '1 minute')`,
    ))
    .returning(principalColumns)
  if (row) return principal(row)
  // Used within the last minute: still valid, just no write.
  const [recent] = await db.select(principalColumns)
    .from(personalAccessTokens)
    .where(and(eq(personalAccessTokens.tokenHash, hashPersonalAccessToken(token)), isNull(personalAccessTokens.revokedAt),
      sql`(${personalAccessTokens.expiresAt} is null or ${personalAccessTokens.expiresAt} > ${now})`)).limit(1)
  return recent ? principal(recent) : null
  })
}
