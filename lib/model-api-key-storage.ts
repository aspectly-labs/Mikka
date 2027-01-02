import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { workspaceMemberCredentialsAllowed } from '@/lib/personal-policy'
import { openSecret, sealSecret, SecretsKeyMissingError, type Sealed } from '@/lib/secrets/crypto'
import { WorkspaceError } from '@/lib/workspace-error'
import type { KeyMetadata, ProviderOptions } from './model-api-key-catalogue'

export type ApiKeyQuery = Pick<Pool | PoolClient, 'query'>
export type ApiKeyEnv = ProviderOptions['env']
export type ApiKeyRow = KeyMetadata

/** A string identifies the person. Workspace keys always name their workspace explicitly. */
export type ApiKeyOwner = string | { workspaceId: string }

export const ownedBy = (owner: ApiKeyOwner) => typeof owner === 'string'
  ? { column: '"ownerId"', value: owner }
  : { column: '"workspaceId"', value: z.uuid().parse(owner.workspaceId) }

/**
 * Binds a ciphertext to its row and owner: copied onto another row, or onto the
 * same row under another owner, it will not open. A person's key keeps the
 * original binding; a workspace key is bound to the workspace, never to whoever
 * added it.
 */
export const keyAad = (id: string, owner: { ownerId: string | null; workspaceId: string | null }) => owner.workspaceId
  ? ['model_api_key_workspace', id.toLowerCase(), owner.workspaceId.toLowerCase()].join('\u0000')
  : ['model_api_key', id.toLowerCase(), owner.ownerId ?? ''].join('\u0000')

export const API_KEY_COLUMNS = `id,"ownerId","workspaceId",provider,name,"baseUrl",protocol,last4,models,
  "modelsError","responsesApi",features,"modelSettings","customHeaders",daybreak`

export const uuidOrNull = (value: string | null) => z.uuid().safeParse(value).success ? value : null

/** The team admin switch for members' own keys in this workspace; a scope without a workspace has none. */
export const memberKeysAllowed = (query: ApiKeyQuery, workspaceId: string | null) => workspaceId && uuidOrNull(workspaceId)
  ? workspaceMemberCredentialsAllowed(query, workspaceId) : Promise.resolve(true)

/** Settings and the picker see the same scoped rows, in personal-first order.
 * Only the picker filters personal keys by the workspace policy. */
export async function keyRows(query: ApiKeyQuery, userId: string, workspaceId: string | null, selectedKeyId?: string) {
  const { rows } = await query.query<ApiKeyRow>(`SELECT ${API_KEY_COLUMNS} FROM model_api_keys
    WHERE ("ownerId"=$1 OR "workspaceId"=$2::uuid)${selectedKeyId ? ' AND id=$3' : ''}
    ORDER BY ("ownerId" IS NULL),"createdAt",id`,
  [userId, workspaceId, ...(selectedKeyId ? [selectedKeyId] : [])])
  return rows
}

// Only the authenticated gateway can read by id alone. Chat and run admission
// supply eligible owners. Management and refresh are bound to just one.
export async function readKey(query: ApiKeyQuery, id: string, scope: ApiKeyOwner | { userId: string; workspaceId: string } | null) {
  const owner = typeof scope === 'string' ? scope : scope && 'userId' in scope ? scope.userId : null
  const workspace = scope && typeof scope !== 'string' ? z.uuid().parse(scope.workspaceId) : null
  const { rows: [row] } = await query.query<ApiKeyRow & Sealed>(
    `SELECT ${API_KEY_COLUMNS},ciphertext,iv,"keyVersion" FROM model_api_keys
     WHERE id=$1${scope === null ? '' : ' AND ("ownerId"=$2 OR "workspaceId"=$3)'}`,
    scope === null ? [id] : [id, owner, workspace],
  )
  if (!row) throw new WorkspaceError('apiKeyNotFound')
  return row
}

/** Bind a provider result or run authorization to its owner, credential and endpoint. */
export function sameTarget(owner: ApiKeyOwner, row: ApiKeyRow & Sealed) {
  const { column, value } = ownedBy(owner)
  return {
    sql: `id=$1 AND ${column}=$2 AND ciphertext=$3 AND iv=$4 AND "keyVersion"=$5
      AND "baseUrl" IS NOT DISTINCT FROM $6 AND protocol=$7 AND "customHeaders" IS NOT DISTINCT FROM $8::jsonb`,
    values: [row.id, value, row.ciphertext, row.iv, row.keyVersion, row.baseUrl, row.protocol, row.customHeaders],
  }
}

export function openKey(row: ApiKeyRow & Sealed, env: ApiKeyEnv, forRun = false) {
  if (forRun && row.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
  try { return openSecret(row, keyAad(row.id, row), env) } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    console.error(`[model-api-keys] open_failed id=${row.id}`)
    throw new WorkspaceError('apiKeyNotFound', { cause: error })
  }
}

export function sealApiKeySecret(secret: string, aad: string, env: ApiKeyEnv) {
  try { return sealSecret(secret, aad, env) } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    throw error
  }
}

/** Change only provider evidence. A toggle made during provider IO must survive. */
export const providerSettings = (param: string) => `(COALESCE("modelSettings", '{"autoEnable":true,"models":{}}'::jsonb)
  - 'speedModes' - 'modelInfo') || COALESCE(${param}::jsonb, '{}'::jsonb)`
