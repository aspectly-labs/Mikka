import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { recordAudit } from '../audit/write'
import { canonicalOrigin, CredentialError, secretText, type Envelope } from '@mikka/protocol/credential-contracts'
import type { Actor, BrowserCaller } from './actors'
import { seal, type Kms } from '@mikka/credential-security/kms'
import { fingerprint } from './fingerprint'

/** Only the trusted host may attach these to an owner-bound broker grant. */
export type ObservedCredentialInput = { loaderId: string; backendNodeId: number; credentialRole: 'username' | 'password'; epoch: number; permissionVersion: number }
export type BrowserTarget = { targetId: string; origin: string; endpoint: string; expiresAt: number; observedInput?: ObservedCredentialInput; observedInputs?: ObservedCredentialInput[] }
export const nonce = () => randomBytes(32).toString('base64url')
export const hashNonce = (value: string) => createHash('sha256').update(value).digest('hex')
const denied = () => new CredentialError('credential_denied', 404)
const callerValues = (caller: BrowserCaller) => [caller.userId, caller.workspaceId, caller.botId, caller.subagentId ?? null, caller.runId ?? null]

export class CredentialStore {
  constructor(readonly pool: Pool, readonly kms: Kms) {}
  /** Resolve identity from authenticated caller ownership, never a model's user/id. */
  async authorize(caller: BrowserCaller, client: Pool | PoolClient = this.pool) {
    if (Boolean(caller.subagentId) === Boolean(caller.runId)) throw denied()
    const bot = (await client.query('SELECT id FROM bots WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [caller.botId, caller.userId, caller.workspaceId])).rows[0]
    if (!bot) throw denied()
    if (caller.runId) {
      const run = (await client.query(`SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "botId"=$3 AND "stopRequestedAt" IS NULL AND status IN ('running','waiting_input','preparing') AND "leaseExpiresAt">now()`, [caller.runId, caller.userId, caller.botId])).rows[0]
      if (!run) throw denied()
    } else {
      // #342 owns this additive table and its runtime. Fail closed until installed.
      const subagent = (await client.query(`SELECT id FROM bot_subagents WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "botId"=$4 AND status IN ('running','needs_you')`, [caller.subagentId, caller.userId, caller.workspaceId, caller.botId])).rows[0]
      if (!subagent) throw denied()
    }
  }
  async challenge(caller: BrowserCaller, origin: string) {
    await this.authorize(caller)
    const value = nonce()
    await this.pool.query(`INSERT INTO credential_challenges(nonce_hash,user_id,workspace_id,bot_id,subagent_id,run_id,origin,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '5 minutes')`, [hashNonce(value), ...callerValues(caller), canonicalOrigin(origin)])
    return { nonce: value, origin: canonicalOrigin(origin), expiresIn: 300 }
  }
  async save(caller: BrowserCaller, input: { nonce: string; origin: string; username: string; password: string }) {
    const origin = canonicalOrigin(input.origin), client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await this.authorize(caller, client)
      const challenge = await client.query(`UPDATE credential_challenges SET consumed_at=now() WHERE nonce_hash=$1 AND user_id=$2 AND workspace_id=$3 AND bot_id=$4 AND subagent_id IS NOT DISTINCT FROM $5::uuid AND run_id IS NOT DISTINCT FROM $6::uuid AND origin=$7 AND consumed_at IS NULL AND expires_at>now() RETURNING nonce_hash`, [hashNonce(input.nonce), ...callerValues(caller), origin])
      if (!challenge.rowCount) throw denied()
      await this.write(client, caller, origin, input.username, input.password)
      await client.query('COMMIT')
      return { status: 'saved' as const, origin }
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
  /**
   * Settings › 密钥与登录: the owner types the site and account themselves, so
   * there is no browser form to bind a challenge to. Same write as `save`.
   */
  async saveDirect(actor: Actor, input: { origin: string; username: string; password: string }) {
    const origin = canonicalOrigin(input.origin)
    if (!secretText.safeParse(input.username).success || !secretText.safeParse(input.password).success) throw new CredentialError('credential_submission_invalid', 400)
    return this.transaction(async client => ({ status: 'saved' as const, origin, id: await this.write(client, actor, origin, input.username, input.password) }))
  }
  /** A new password for one of the owner's saved logins; site and account stay. */
  async replacePassword(actor: Actor, credentialId: string, password: string) {
    if (!secretText.safeParse(password).success) throw new CredentialError('credential_submission_invalid', 400)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(credentialId)) throw denied()
    return this.transaction(async client => {
      const row = (await client.query('SELECT origin,username FROM credentials WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL', [credentialId, actor.userId])).rows[0]
      if (!row) throw denied()
      return { status: 'saved' as const, origin: row.origin as string, id: await this.write(client, actor, row.origin, row.username, password, credentialId) }
    })
  }
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
  /** Seals and stores one login inside the caller's transaction; returns its id. */
  private async write(client: PoolClient, actor: Actor, origin: string, username: string, password: string, expectedActiveId?: string): Promise<string> {
    // Serializes upserts, use and deletion for this account/site; no workspace credential sharing.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`credentials:${actor.userId}:${origin}`])
    const existing = (await client.query('SELECT id,revoked_at FROM credentials WHERE user_id=$1 AND origin=$2 AND username=$3 FOR UPDATE', [actor.userId, origin, username])).rows[0]
    // A replacement keeps the original identity and cannot restore a login removed while it waited.
    if (expectedActiveId !== undefined && (existing?.id !== expectedActiveId || existing.revoked_at !== null)) throw denied()
    const id: string = existing?.id ?? randomUUID()
    const leak = fingerprint(actor.userId, password)
    const envelope = await seal(this.kms, { userId: actor.userId, credentialId: id, origin }, Buffer.from(JSON.stringify({ username, password })))
    await client.query(`INSERT INTO credentials(id,user_id,origin,username) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,origin,username) DO UPDATE SET revoked_at=NULL`, [id, actor.userId, origin, username])
    await client.query(`INSERT INTO credential_secrets(credential_id,wrapped_dek,nonce,ciphertext,leak_hmac,leak_length) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(credential_id) DO UPDATE SET wrapped_dek=$2,nonce=$3,ciphertext=$4,leak_hmac=$5,leak_length=$6`, [id, envelope.wrappedDek, envelope.nonce, envelope.ciphertext, leak.digest, leak.length])
    // Retain the snapshot but prevent reuse after replacing the secret.
    // Leases also bind the secret nonce and are rechecked under this lock.
    await client.query('UPDATE browser_sessions SET expires_at=LEAST(expires_at,now()) WHERE credential_id=$1', [id])
    await recordAudit(drizzle(client), { workspaceId: actor.workspaceId, actor: actor.auditActor ?? { type: 'system' },
      action: existing ? 'credential.replaced' : 'credential.created', target: { type: 'credential', id } })
    return id
  }
  async lease(caller: BrowserCaller, origin: string, target: BrowserTarget, username?: string, forcePassword = false, expected?: { credentialId: string; revision: string }) {
    await this.authorize(caller)
    origin = canonicalOrigin(origin)
    if (canonicalOrigin(target.origin) !== origin || target.expiresAt < Date.now() + 5000) throw denied()
    const rows = (await this.pool.query(`SELECT c.id,s.nonce FROM credentials c JOIN credential_secrets s ON s.credential_id=c.id WHERE c.user_id=$1 AND c.origin=$2 AND ($3::text IS NULL OR c.username=$3) AND c.revoked_at IS NULL ORDER BY c.last_used_at DESC NULLS LAST,c.created_at DESC LIMIT 2`, [caller.userId, origin, username ?? null])).rows
    // Never choose a different account silently when several logins exist.
    if (rows.length !== 1 || expected && (rows[0].id !== expected.credentialId || rows[0].nonce !== expected.revision)) return { status: 'needs_login' as const, origin }
    const value = nonce()
    await this.pool.query(`INSERT INTO credential_fill_leases(nonce_hash,credential_id,user_id,workspace_id,bot_id,subagent_id,run_id,origin,target,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 seconds')`, [hashNonce(value), rows[0].id, ...callerValues(caller), origin, { ...target, credentialRevision: rows[0].nonce, credentialMode: forcePassword ? 'password' : 'session-first' }])
    return { status: 'ready' as const, lease: value }
  }
  async list(actor: Actor) {
    return (await this.pool.query('SELECT origin,username,auth_kind AS "authKind",last_used_at AS "lastUsedAt",created_at AS "createdAt" FROM credentials WHERE user_id=$1 AND revoked_at IS NULL ORDER BY origin,username', [actor.userId])).rows
  }
  async otpLease(caller: BrowserCaller, input: { nonce: string; origin: string; code: string; username?: string }, target: BrowserTarget) {
    await this.authorize(caller)
    const origin = canonicalOrigin(input.origin), client = await this.pool.connect()
    if (canonicalOrigin(target.origin) !== origin || target.expiresAt < Date.now() + 5000) throw denied()
    try {
      await client.query('BEGIN')
      const challenge = await client.query(`UPDATE credential_challenges SET consumed_at=now() WHERE nonce_hash=$1 AND user_id=$2 AND workspace_id=$3 AND bot_id=$4 AND subagent_id IS NOT DISTINCT FROM $5::uuid AND run_id IS NOT DISTINCT FROM $6::uuid AND origin=$7 AND consumed_at IS NULL AND expires_at>now() RETURNING nonce_hash`, [hashNonce(input.nonce), ...callerValues(caller), origin])
      if (!challenge.rowCount) throw denied()
      const rows = (await client.query('SELECT c.id,s.nonce FROM credentials c JOIN credential_secrets s ON s.credential_id=c.id WHERE c.user_id=$1 AND c.origin=$2 AND ($3::text IS NULL OR c.username=$3) AND c.revoked_at IS NULL LIMIT 2', [caller.userId, origin, input.username ?? null])).rows
      if (rows.length !== 1) throw denied()
      const envelope = await seal(this.kms, { userId: caller.userId, credentialId: rows[0].id, origin }, Buffer.from(input.code), 'otp')
      const value = nonce()
      await client.query(`INSERT INTO credential_fill_leases(nonce_hash,credential_id,user_id,workspace_id,bot_id,subagent_id,run_id,origin,target,expires_at,input_kind,input_envelope) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 seconds','otp',$10)`, [hashNonce(value), rows[0].id, ...callerValues(caller), origin, { ...target, credentialRevision: rows[0].nonce }, envelope])
      await client.query('COMMIT')
      return value
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
  async remove(actor: Actor, origin: string, username: string) {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      origin = canonicalOrigin(origin)
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`credentials:${actor.userId}:${origin}`])
      const row = (await client.query('UPDATE credentials SET revoked_at=now() WHERE user_id=$1 AND origin=$2 AND username=$3 AND revoked_at IS NULL RETURNING id', [actor.userId, origin, username])).rows[0]
      if (row) {
        await client.query('UPDATE browser_sessions SET expires_at=LEAST(expires_at,now()) WHERE credential_id=$1', [row.id])
        await client.query('UPDATE credential_fill_leases SET consumed_at=COALESCE(consumed_at,now()),input_envelope=NULL WHERE credential_id=$1', [row.id])
        await recordAudit(drizzle(client), { workspaceId: actor.workspaceId, actor: actor.auditActor ?? { type: 'system' },
          action: 'credential.revoked', target: { type: 'credential', id: row.id } })
      }
      await client.query('COMMIT')
      return { status: 'revoked' as const }
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
}

export function rowEnvelope(row: { wrapped_dek: string; nonce: string; ciphertext: string }): Envelope {
  return { v: 1, wrappedDek: row.wrapped_dek, nonce: row.nonce, ciphertext: row.ciphertext }
}
