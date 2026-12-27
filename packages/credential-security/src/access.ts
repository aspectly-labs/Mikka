import { createHash, randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { CredentialError, type Envelope } from '@mikka/protocol/credential-contracts'

/** Only the trusted host may attach these to an owner-bound broker grant. */
export type ObservedCredentialInput = { loaderId: string; backendNodeId: number; credentialRole: 'username' | 'password'; epoch: number; permissionVersion: number }
export type BrowserTarget = { targetId: string; origin: string; endpoint: string; expiresAt: number; observedInput?: ObservedCredentialInput; observedInputs?: ObservedCredentialInput[] }
export type CredentialCaller = { userId: string; workspaceId: string; botId: string; subagentId?: string; runId?: string }

export const credentialNonce = () => randomBytes(32).toString('base64url')
export const hashNonce = (value: string) => createHash('sha256').update(value).digest('hex')
const denied = () => new CredentialError('credential_denied', 404)

/** Resolve identity from authenticated caller ownership, never a model's user/id. */
export async function authorizeCredentialCaller(caller: CredentialCaller, client: Pool | PoolClient) {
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

export function rowEnvelope(row: { wrapped_dek: string; nonce: string; ciphertext: string }): Envelope {
  return { v: 1, wrappedDek: row.wrapped_dek, nonce: row.nonce, ciphertext: row.ciphertext }
}
