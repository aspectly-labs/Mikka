import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { CodedError } from '@mikka/protocol/coded-error'
import { deploymentStage } from '@/lib/deployment-stage.mjs'
import { isCloudEdition } from '@/lib/edition'
import { runtimeEnv } from '@/lib/env/server'
import { openSecret, sealSecret } from '@/lib/secrets/crypto'
import { verifyGitHubSignature } from '@/lib/suggestions/github-webhook'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { remainingRequestBudget, requestBudgetSignal, type RequestBudget } from '@/lib/request-budget'
import { githubAppEnvironmentConfig } from './app-env'
import { officialGitHubRelayEndpoint } from './official-cloud-relay'

type Env = Readonly<Record<string, string | undefined>>
export type RelayDatabase = Pick<Pool, 'query' | 'connect'>
export type OfficialRelayDelivery = { event: string | null; deliveryId: string | null; signature: string | null; body: string }
export type RelayFailure = 'configuration' | 'payload' | 'network' | 'response'
export class OfficialRelayError extends CodedError<'github_relay_unavailable', RelayFailure | 'conflict'> {
  constructor(detail: RelayFailure | 'conflict', cause?: unknown) { super('github_relay_unavailable', { detail, cause }) }
}

const MAX_BODY_BYTES = 1_000_000
const DATABASE_BUDGET_MS = 2_000
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const requestHash = (delivery: OfficialRelayDelivery) => hash(JSON.stringify([delivery.event, delivery.deliveryId, delivery.signature, delivery.body]))
type Scope = { stage: 'production' | 'preview'; appId: string; targetHash: string }
export type RelayClaim = Scope & {
  id: string; deliveryId: string; event: string; requestHash: string
  ciphertext: string; iv: string; keyVersion: number; attempts: number
  leaseToken: string; leaseUntil: Date; expiresAt: Date
}
const aad = (row: Scope & { id: string; deliveryId: string; event: string; requestHash: string }) =>
  ['official_github_relay', '1', row.id, row.stage, row.appId, row.deliveryId, row.event, row.requestHash, row.targetHash].join('\0')

/** Own the connection through actual PostgreSQL cancellation and discard it
 * after an uncertain COMMIT. A timed-out pool waiter cannot send a late query. */
function relayTransaction<T>(database: RelayDatabase, budget: RequestBudget | undefined, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const bounded = { deadline: Math.min(budget?.deadline ?? Infinity, Date.now() + DATABASE_BUDGET_MS), signal: budget?.signal }
  return writeTransaction(database, async client => {
    await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [String(remainingRequestBudget(bounded))])
    return work(client)
  }, { signal: requestBudgetSignal(bounded), authorizeCommit: async () => { remainingRequestBudget(bounded) } })
}

/** The stage is deployment-owned. No webhook field may select a database scope. */
export function officialRelayStage(env: Env = runtimeEnv()): 'production' | 'preview' | null {
  if (!isCloudEdition(env)) return null
  const stage = deploymentStage(env)
  if (stage !== 'production' && stage !== 'preview') throw new OfficialRelayError('configuration')
  return stage
}

function authority(env: Env): Scope & { secret: string } {
  const stage = officialRelayStage(env), endpoint = officialGitHubRelayEndpoint(env)
  const app = githubAppEnvironmentConfig(env)
  if (!stage || !endpoint || !app.id || !/^[1-9]\d{0,19}$/.test(app.id) || !app.webhookSecret) throw new OfficialRelayError('configuration')
  return { stage, appId: app.id, targetHash: hash(endpoint), secret: app.webhookSecret }
}

function validateDelivery(delivery: OfficialRelayDelivery, secret: string) {
  if (!delivery.event || !/^[a-z_]{1,100}$/.test(delivery.event)
    || !delivery.deliveryId || !/^[A-Za-z0-9-]{1,100}$/.test(delivery.deliveryId)
    || !delivery.signature || !/^sha256=[a-f0-9]{64}$/.test(delivery.signature)
    || Buffer.byteLength(delivery.body) > MAX_BODY_BYTES || !verifyGitHubSignature(delivery.body, delivery.signature, secret)) throw new OfficialRelayError('payload')
  let value: unknown
  try { value = JSON.parse(delivery.body) } catch (cause) { throw new OfficialRelayError('payload', cause) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OfficialRelayError('payload')
}

/** A is the reader release: this writer is exercised by its owner tests only.
 * Ingress switches in B after the reader and its rollback predecessor are live. */
export async function recordOfficialGitHubRelay(database: RelayDatabase, delivery: OfficialRelayDelivery, env: Env = runtimeEnv(), budget?: RequestBudget): Promise<{ id: string; created: boolean } | null> {
  if (!officialGitHubRelayEndpoint(env)) return null
  const current = authority(env)
  validateDelivery(delivery, current.secret)
  const row = { id: randomUUID(), stage: current.stage, appId: current.appId, targetHash: current.targetHash,
    event: delivery.event!, deliveryId: delivery.deliveryId!, requestHash: requestHash(delivery) }
  let sealed
  try { sealed = sealSecret(JSON.stringify({ body: Buffer.from(delivery.body).toString('base64'), signature: delivery.signature }), aad(row), env) }
  catch (cause) { throw new OfficialRelayError('configuration', cause) }
  return relayTransaction(database, budget, async client => {
    const inserted = await client.query<{ id: string }>(`INSERT INTO official_github_relay_receipts
      (id,stage,app_id,delivery_id,event,request_hash,target_hash,ciphertext,iv,key_version,expires_at,next_attempt_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '24 hours',now())
      ON CONFLICT(stage,app_id,delivery_id) DO NOTHING RETURNING id`,
    [row.id, row.stage, row.appId, row.deliveryId, row.event, row.requestHash, row.targetHash, sealed.ciphertext, sealed.iv, sealed.keyVersion])
    let id = inserted.rows[0]?.id
    if (!id) {
      const { rows: [existing] } = await client.query<{ id: string; request_hash: string; target_hash: string }>(
        'SELECT id,request_hash,target_hash FROM official_github_relay_receipts WHERE stage=$1 AND app_id=$2 AND delivery_id=$3 FOR UPDATE',
        [row.stage, row.appId, row.deliveryId])
      if (!existing || existing.request_hash !== row.requestHash || existing.target_hash !== row.targetHash) throw new OfficialRelayError('conflict')
      id = existing.id
    }
    return { id, created: Boolean(inserted.rowCount) }
  })
}

/** Revalidate the original authority after claiming. Configuration changes can
 * defer or expire an old delivery, never silently retarget or re-sign it. */
export function openOfficialGitHubRelay(row: RelayClaim, env: Env = runtimeEnv()): OfficialRelayDelivery {
  const current = authority(env)
  if (current.stage !== row.stage || current.appId !== row.appId || current.targetHash !== row.targetHash) throw new OfficialRelayError('configuration')
  let envelope: unknown
  try { envelope = JSON.parse(openSecret({ ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion }, aad(row), env)) }
  catch (cause) { throw new OfficialRelayError('payload', cause) }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).sort().join(',') !== 'body,signature') throw new OfficialRelayError('payload')
  const input = envelope as { body?: unknown; signature?: unknown }
  if (typeof input.body !== 'string' || input.body.length > 1_333_336 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.body)
    || typeof input.signature !== 'string') throw new OfficialRelayError('payload')
  const bytes = Buffer.from(input.body, 'base64')
  if (bytes.toString('base64') !== input.body) throw new OfficialRelayError('payload')
  const delivery = { body: bytes.toString('utf8'), signature: input.signature, event: row.event, deliveryId: row.deliveryId }
  validateDelivery(delivery, current.secret)
  if (requestHash(delivery) !== row.requestHash) throw new OfficialRelayError('payload')
  return delivery
}

/** Expiry also erases an older App's payload after configuration rotation.
 * EXISTS shares the cleanup snapshot, so even locked, future and just-purged
 * receipts count. Only an empty stage returns null. */
export async function cleanOfficialGitHubRelays(database: RelayDatabase, stage: 'production' | 'preview', budget?: RequestBudget) {
  return relayTransaction(database, budget, async client => {
    const { rows: [row] } = await client.query<{ expired: number; purged: number }>(`WITH expired AS (
      UPDATE official_github_relay_receipts SET state='expired',last_outcome='expired',ciphertext=NULL,iv=NULL,key_version=NULL,
        next_attempt_at=NULL,lease_token=NULL,lease_until=NULL,completed_at=now(),retention_until=now()+interval '7 days'
      WHERE id IN (SELECT id FROM official_github_relay_receipts WHERE stage=$1 AND state='pending' AND expires_at<=now()
        ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING id
    ), purged AS (
      DELETE FROM official_github_relay_receipts WHERE id IN (SELECT id FROM official_github_relay_receipts
        WHERE stage=$1 AND state<>'pending' AND retention_until<=now() ORDER BY retention_until,id LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING id
    ) SELECT (SELECT count(*)::int FROM expired) AS expired,(SELECT count(*)::int FROM purged) AS purged
      WHERE EXISTS (SELECT 1 FROM official_github_relay_receipts WHERE stage=$1)`, [stage])
    return row ?? null
  })
}

export async function claimOfficialGitHubRelay(database: RelayDatabase, stage: 'production' | 'preview', budget?: RequestBudget): Promise<RelayClaim | null> {
  const token = randomUUID()
  return relayTransaction(database, budget, async client => {
    const { rows } = await client.query<RelayClaim>(`WITH candidate AS (
      SELECT id FROM official_github_relay_receipts WHERE stage=$1 AND state='pending' AND next_attempt_at<=now() AND expires_at>now()
        AND (lease_until IS NULL OR lease_until<=now()) ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE official_github_relay_receipts r SET lease_token=$2,lease_until=least(r.expires_at,now()+interval '30 seconds'),
      next_attempt_at=least(r.expires_at,now()+interval '30 seconds'),attempts=least(r.attempts+1,100000) FROM candidate c WHERE r.id=c.id
    RETURNING r.id,r.stage,r.app_id AS "appId",r.delivery_id AS "deliveryId",r.event,r.request_hash AS "requestHash",r.target_hash AS "targetHash",
      r.ciphertext,r.iv,r.key_version AS "keyVersion",r.attempts,r.lease_token AS "leaseToken",r.lease_until AS "leaseUntil",r.expires_at AS "expiresAt"`, [stage, token])
    return rows[0] ?? null
  })
}

/** A former owner cannot complete or reschedule a newer claim. */
export async function finishOfficialGitHubRelay(database: RelayDatabase, row: RelayClaim, failure: RelayFailure | null, budget?: RequestBudget): Promise<boolean> {
  return relayTransaction(database, budget, async client => {
    // A WHERE time check can run before waiting for a row lock. Acquire the
    // lock first, then check wall time in the following statement; neither a
    // lease replacement nor expiry during that wait can accept a late result.
    await client.query("SELECT id FROM official_github_relay_receipts WHERE id=$1 AND stage=$2 AND state='pending' AND lease_token=$3 FOR UPDATE", [row.id, row.stage, row.leaseToken])
    const updated = failure === null
      ? await client.query(`UPDATE official_github_relay_receipts SET state='delivered',last_outcome='delivered',ciphertext=NULL,iv=NULL,key_version=NULL,
        next_attempt_at=NULL,lease_token=NULL,lease_until=NULL,completed_at=statement_timestamp(),retention_until=statement_timestamp()+interval '7 days'
        WHERE id=$1 AND stage=$2 AND state='pending' AND lease_token=$3 AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`, [row.id, row.stage, row.leaseToken])
      : await client.query(`UPDATE official_github_relay_receipts SET last_outcome=$4,lease_token=NULL,lease_until=NULL,
        next_attempt_at=least(expires_at,statement_timestamp()+($5::int * interval '1 second'))
        WHERE id=$1 AND stage=$2 AND state='pending' AND lease_token=$3 AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`,
      [row.id, row.stage, row.leaseToken, failure, Math.min(3_600, 10 * 2 ** Math.min(9, row.attempts - 1))])
    return Boolean(updated.rowCount)
  })
}

export async function nextOfficialGitHubRelay(database: RelayDatabase, stage: 'production' | 'preview', budget?: RequestBudget): Promise<number | null> {
  return relayTransaction(database, budget, async client => {
    const { rows: [row] } = await client.query<{ at: string | null }>(`SELECT ceil(extract(epoch FROM min(at))*1000)::bigint::text AS at FROM (
      (SELECT next_attempt_at AS at FROM official_github_relay_receipts WHERE stage=$1 AND state='pending' ORDER BY next_attempt_at,id LIMIT 1)
      UNION ALL (SELECT retention_until AS at FROM official_github_relay_receipts WHERE stage=$1 AND state<>'pending' ORDER BY retention_until,id LIMIT 1)
    ) due`, [stage])
    return row.at === null ? null : Number(row.at)
  })
}
