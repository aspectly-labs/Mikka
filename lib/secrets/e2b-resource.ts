import 'server-only'
import type { Pool } from 'pg'
import { pool } from '@/lib/db'
import { isCloudEdition } from '@/lib/edition'
import { envString } from '@/lib/env/server'
import { environmentSnapshotApiKey, environmentSnapshotScope } from './e2b-runtime'
import { E2BKeyError } from './flag'

type Kind = 'operation' | 'sandbox' | 'snapshot'
type Account = { apiKey: string; scope: string }
type Query = Pick<Pool, 'query'>
const mismatch = () => new E2BKeyError('e2b_unavailable', 'E2B resource belongs to another provider account')

async function account(owner: string, scope: string): Promise<Account> {
  if (scope === 'personal') {
    if (isCloudEdition()) throw mismatch()
    const { getUserE2BApiKey } = await import('./e2b')
    return { apiKey: await getUserE2BApiKey(owner), scope }
  }
  const apiKey = environmentSnapshotApiKey()
  if (scope !== environmentSnapshotScope()) throw mismatch()
  return { apiKey, scope }
}

export async function bindE2BResource(owner: string, kind: Kind, id: string, scope: string, query: Query = pool): Promise<void> {
  const result = await query.query(`INSERT INTO e2b_resource_accounts AS a (kind,id,"ownerId",scope) VALUES ($1,$2,$3,$4)
    ON CONFLICT(kind,id) DO UPDATE SET scope=a.scope WHERE a."ownerId"=EXCLUDED."ownerId" AND a.scope=EXCLUDED.scope`, [kind,id,owner,scope])
  if (result.rowCount !== 1) throw mismatch()
}

async function storedScope(owner: string, kind: Kind, id: string, query: Query = pool) {
  const { rows: [row] } = await query.query<{ownerId: string; scope: string}>('SELECT "ownerId",scope FROM e2b_resource_accounts WHERE kind=$1 AND id=$2', [kind,id])
  if (row && row.ownerId !== owner) throw mismatch()
  return row?.scope
}

export async function e2bResourceAccount(owner: string, kind: Kind, id: string): Promise<Account> {
  return account(owner, await storedScope(owner, kind, id) ?? 'personal')
}

/**
 * The account that shuts a sandbox down when its workspace is deleted
 * (lib/cloud-computer/workspace-teardown.ts). Unlike e2bResourceAccount, a
 * sandbox created on its owner's personal key before Cloud stopped using
 * personal keys is shut down on that same key: no other key can reach it, and
 * without this it would outlive its data. keyId names the key used, for the
 * log, never any part of it.
 */
export async function e2bTeardownAccount(owner: string, kind: Kind, id: string): Promise<Account & { keyId: string }> {
  const scope = await storedScope(owner, kind, id) ?? 'personal'
  if (scope !== 'personal' || !isCloudEdition()) {
    const selected = await account(owner, scope)
    return { ...selected, keyId: scope === 'personal' ? `personal:${owner}` : scope.replace(/^key:([0-9a-f]{12})[0-9a-f]*$/, 'key:$1') }
  }
  const { openUserE2BKey } = await import('./e2b')
  const { apiKey, keyId } = await openUserE2BKey(owner)
  return { apiKey, scope, keyId }
}

export async function e2bCreateAccount(owner: string, operation: string, requiredScope?: string, query: Query = pool): Promise<Account> {
  const previous = await storedScope(owner, 'operation', operation, query)
  if (requiredScope && previous && previous !== requiredScope) throw mismatch()
  const scope = requiredScope ?? previous
  let selected: Account
  if (scope || isCloudEdition()) selected = await account(owner, scope ?? environmentSnapshotScope())
  else {
    try { selected = await account(owner, 'personal') }
    catch (error) {
      if (!(error instanceof E2BKeyError) || error.code !== 'e2b_key_missing' || !envString('E2B_API_KEY')) throw error
      selected = await account(owner, environmentSnapshotScope())
    }
  }
  await bindE2BResource(owner, 'operation', operation, selected.scope, query)
  return selected
}
