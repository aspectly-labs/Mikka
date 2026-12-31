import 'server-only'
import { executionMembersActive, revalidateExecutionIdentity, ExecutionIdentityError } from './execution-identity'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { gatewayFeaturesSchema, type GatewayFeatures } from './model-gateway/features'
import { assertOrganizationModelProvider } from '@/lib/governance/resource-access'
import { workspaceMemberCredentialsAllowed } from '@/lib/personal-policy'
import { stopRunsUsingApiKeys, withKeyRunLock } from '@/lib/model-api-key-runs'
import { openSecret, sealSecret, SecretsKeyMissingError, type Sealed } from '@/lib/secrets/crypto'
import { WorkspaceError } from '@/lib/workspace-error'
import {
  API_KEY_PRESET_ENDPOINTS, addApiKeyInput, updateApiKeyInput, apiKeyChatBaseUrl, modelId, gatewayKeyHarnesses,
  parseCustomHeaders, type ApiKeyHarness, type ApiKeyProvider, type ApiKeyView,
} from './model-api-key-providers'
import {
  checkBaseUrl, discoverDaybreak, keyView as view, usableKey, verifiedModels, verifyApiKey,
  type KeyMetadata as Row, type ApiKeyVerifyResult, type ProviderOptions,
} from './model-api-key-catalogue'
import type { DaybreakAccess } from './model-capabilities'
import { apiKeyCapabilities } from './model-capabilities-server'

/**
 * Model keys belong exclusively to one person or workspace (decision 2026-11-27-1740).
 * Only workspace admins manage its keys. Active members can use them in that workspace.
 * The server seals credentials after provider verification. Views expose only the last four.
 */
type Query = Pick<Pool | PoolClient, 'query'>
type Env = ProviderOptions['env']

/** A string identifies the person. Workspace keys always name their workspace explicitly. */
export type ApiKeyOwner = string | { workspaceId: string }
const ownedBy = (owner: ApiKeyOwner) => typeof owner === 'string'
  ? { column: '"ownerId"', value: owner }
  : { column: '"workspaceId"', value: z.uuid().parse(owner.workspaceId) }

/**
 * Binds a ciphertext to its row and owner: copied onto another row, or onto the
 * same row under another owner, it will not open. A person's key keeps the
 * original binding; a workspace key is bound to the workspace, never to whoever
 * added it.
 */
const keyAad = (id: string, owner: { ownerId: string | null; workspaceId: string | null }) => owner.workspaceId
  ? ['model_api_key_workspace', id.toLowerCase(), owner.workspaceId.toLowerCase()].join('\u0000')
  : ['model_api_key', id.toLowerCase(), owner.ownerId ?? ''].join('\u0000')

const COLUMNS = `id,"ownerId","workspaceId",provider,name,"baseUrl",protocol,last4,models,
  "modelsError","responsesApi",features,"modelSettings","customHeaders",daybreak`

const uuidOrNull = (value: string | null) => z.uuid().safeParse(value).success ? value : null
/** The team admin switch for members' own keys in this workspace; a scope without a workspace has none. */
const memberKeysAllowed = (query: Query, workspaceId: string | null) => workspaceId && uuidOrNull(workspaceId)
  ? workspaceMemberCredentialsAllowed(query, workspaceId) : Promise.resolve(true)

/** Preserve the settings wire names (decision 2026-11-27-1740). An admin
 * manages workspace keys in `keys` with `shared: true`. Other members see
 * them read-only in `sharedKeys`. A personal key can never be shared. */
export interface ApiKeysPage {
  /** Recovery always requires the owner to select a credential explicitly. */
  readonly quotaRecovery: 'owner_choice'
  keys: (ApiKeyView & { shared: boolean })[]
  sharedKeys: (UsableApiKey & { ownerName: string })[]
  /** A team workspace's admin: 添加工作区连接 shows. */
  canShare: boolean
  apiKeyWebSearch: boolean
}

/** Settings and the picker see the same scoped rows, in personal-first order.
 * Only the picker filters personal keys by the workspace policy. */
async function keyRows(query: Query, userId: string, workspaceId: string | null, selectedKeyId?: string) {
  const { rows } = await query.query<Row>(`SELECT ${COLUMNS} FROM model_api_keys
    WHERE ("ownerId"=$1 OR "workspaceId"=$2::uuid)${selectedKeyId ? ' AND id=$3' : ''}
    ORDER BY ("ownerId" IS NULL),"createdAt",id`,
  [userId, workspaceId, ...(selectedKeyId ? [selectedKeyId] : [])])
  return rows
}

export async function listApiKeys(
  query: Query, userId: string, workspace: { id: string; kind: 'personal' | 'team'; name: string }, admin = false,
): Promise<ApiKeysPage> {
  const workspaceId = workspace.kind === 'team' ? z.uuid().parse(workspace.id) : null
  const [rows, preferences] = await Promise.all([keyRows(query, userId, workspaceId), apiKeyPreferences(query, userId)])
  const canShare = workspace.kind === 'team' && admin
  const page: ApiKeysPage = { keys: [], sharedKeys: [], canShare, ...preferences, quotaRecovery: 'owner_choice' }
  for (const row of rows) {
    const shared = row.workspaceId !== null
    if (shared && !canShare) page.sharedKeys.push({ ...usableKey(row), ownerName: workspace.name })
    else page.keys.push({ ...view(row), shared })
  }
  return page
}

// Only the authenticated gateway can read by id alone. Chat and run admission
// supply eligible owners. Management and refresh are bound to just one.
async function readKey(query: Query, id: string, scope: ApiKeyOwner | { userId: string; workspaceId: string } | null) {
  const owner = typeof scope === 'string' ? scope : scope && 'userId' in scope ? scope.userId : null
  const workspace = scope && typeof scope !== 'string' ? z.uuid().parse(scope.workspaceId) : null
  const { rows: [row] } = await query.query<Row & Sealed>(
    `SELECT ${COLUMNS},ciphertext,iv,"keyVersion" FROM model_api_keys
     WHERE id=$1${scope === null ? '' : ' AND ("ownerId"=$2 OR "workspaceId"=$3)'}`,
    scope === null ? [id] : [id, owner, workspace],
  )
  if (!row) throw new WorkspaceError('apiKeyNotFound')
  return row
}

/** Bind a provider result or run authorization to its owner, credential and endpoint. */
function sameTarget(owner: ApiKeyOwner, row: Row & Sealed) {
  const { column, value } = ownedBy(owner)
  return {
    sql: `id=$1 AND ${column}=$2 AND ciphertext=$3 AND iv=$4 AND "keyVersion"=$5
      AND "baseUrl" IS NOT DISTINCT FROM $6 AND protocol=$7 AND "customHeaders" IS NOT DISTINCT FROM $8::jsonb`,
    values: [row.id, value, row.ciphertext, row.iv, row.keyVersion, row.baseUrl, row.protocol, row.customHeaders],
  }
}

function openKey(row: Row & Sealed, env: Env, forRun = false) {
  if (forRun && row.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
  try { return openSecret(row, keyAad(row.id, row), env) } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    console.error(`[model-api-keys] open_failed id=${row.id}`)
    throw new WorkspaceError('apiKeyNotFound', { cause: error })
  }
}

function sealApiKeySecret(secret: string, aad: string, env: Env) {
  try { return sealSecret(secret, aad, env) } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    throw error
  }
}

/** Change only provider evidence. A toggle made during provider IO must survive. */
const providerSettings = (param: string) => `(COALESCE("modelSettings", '{"autoEnable":true,"models":{}}'::jsonb)
  - 'speedModes' - 'modelInfo') || COALESCE(${param}::jsonb, '{}'::jsonb)`

/** The caller checks workspace admin rights. Multiple keys per preset are
 * supported. Replacement retires an existing key of the same owner and
 * provider. A deletion during verification must win. */
export async function addApiKey(
  pool: Pool, owner: ApiKeyOwner, input: unknown, options: ProviderOptions & { addedBy?: string } = {},
): Promise<ApiKeyView> {
  const parsed = addApiKeyInput.parse(input)
  if (parsed.name === '') throw new WorkspaceError('validationGeneric')
  if (parsed.replaceId) {
    return editKey(pool, owner, parsed.replaceId, {
      ...parsed, name: parsed.name ?? null,
      customHeaders: parsed.provider === 'custom' ? parsed.customHeaders ?? null : undefined,
    }, options, parsed.provider)
  }
  const id = randomUUID()
  const ownerId = typeof owner === 'string' ? owner : null
  const workspaceId = typeof owner === 'string' ? null : z.uuid().parse(owner.workspaceId)
  const custom = parsed.provider === 'custom' ? parsed : null
  const baseUrl = custom ? await checkBaseUrl(custom.baseUrl, options) : null
  const protocol = parsed.provider === 'custom' ? parsed.protocol
    : API_KEY_PRESET_ENDPOINTS[parsed.provider].endpoints.anthropic ? 'anthropic' : 'openai'
  const customHeaders = parseCustomHeaders(custom?.customHeaders)
  const sealed = sealApiKeySecret(parsed.apiKey, keyAad(id, { ownerId, workspaceId }), options.env)
  const result = verifiedModels(await verifyApiKey({ provider: parsed.provider, baseUrl, protocol, customHeaders }, parsed.apiKey, options.fetch))
  const models = custom?.models?.length ? [...new Set(custom.models)] : result.models
  const initial = result.evidence ? { autoEnable: true, models: {}, ...result.evidence } : null
  // LiteLLM converts Chat Completions to Responses. No native inference probe.
  const { rows: [row] } = await pool.query<Row>(
    `INSERT INTO model_api_keys (id,"ownerId","workspaceId","addedBy",provider,name,"baseUrl",protocol,
       ciphertext,iv,"keyVersion",last4,models,"responsesApi","modelSettings","customHeaders")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,true,$14::jsonb,$15::jsonb)
     RETURNING ${COLUMNS}`,
    [id, ownerId, workspaceId, workspaceId ? options.addedBy : null, parsed.provider, parsed.name ?? null, baseUrl, protocol,
      sealed.ciphertext, sealed.iv, sealed.keyVersion, parsed.apiKey.slice(-4), JSON.stringify(models), initial, customHeaders],
  )
  return view(row)
}

export async function updateApiKey(pool: Pool, owner: ApiKeyOwner, id: string, input: unknown, options: ProviderOptions = {}) {
  return editKey(pool, owner, z.uuid().parse(id), updateApiKeyInput.parse(input), options)
}

/** A key id names one credential at one endpoint. Neither owner nor
 * authorization can change under an existing choice, request or grant. */
async function editKey(
  pool: Pool, owner: ApiKeyOwner, id: string, patch: z.output<typeof updateApiKeyInput>,
  options: ProviderOptions, replacement?: ApiKeyProvider,
) {
  const row = await readKey(pool, id, owner)
  if (replacement && replacement !== row.provider) throw new WorkspaceError('apiKeyNotFound')
  const custom = row.provider === 'custom'
  if (!custom && [patch.baseUrl, patch.protocol, patch.models, patch.customHeaders].some(value => value !== undefined)) {
    throw new WorkspaceError('validationGeneric')
  }
  const name = patch.name === undefined ? row.name : patch.name || (custom ? row.name : null)
  if (custom && !name) throw new WorkspaceError('validationGeneric')
  const previous = custom ? parseCustomHeaders(row.customHeaders) : undefined
  const customHeaders = patch.customHeaders === undefined ? previous : parseCustomHeaders(patch.customHeaders)
  const headersChanged = !isDeepStrictEqual(previous, customHeaders)
  const protocol = patch.protocol ?? row.protocol
  const verify = patch.apiKey !== undefined || patch.baseUrl !== undefined || patch.protocol !== undefined || headersChanged
  const baseUrl = custom && verify ? await checkBaseUrl(patch.baseUrl ?? row.baseUrl!, options) : row.baseUrl
  const target = { provider: row.provider, baseUrl, protocol, customHeaders }
  const secret = verify ? patch.apiKey ?? openKey(row, options.env) : undefined
  const result = secret ? verifiedModels(await verifyApiKey(target, secret, options.fetch)) : undefined
  const rotate = Boolean(replacement || patch.apiKey || baseUrl !== row.baseUrl || protocol !== row.protocol || headersChanged)
  // An explicit list wins. A replacement can reset an empty custom catalogue,
  // while a refresh keeps the last known models for that same credential.
  let models = result?.models
  if (patch.models && (!result || patch.models.length)) models = [...new Set(patch.models)]
  else if (custom && !rotate && !models?.length) models = undefined
  const where = sameTarget(owner, row)
  if (rotate) {
    if (!secret || !result) throw new WorkspaceError('apiKeyInvalid')
    const next = randomUUID()
    const sealed = sealApiKeySecret(secret, keyAad(next, row), options.env)
    return withKeyRunLock(pool, id, 'revoke', async tx => {
      const current = await tx.query(`SELECT 1 FROM model_api_keys WHERE ${where.sql}`, where.values)
      if (!current.rowCount) throw new WorkspaceError('apiKeyNotFound')
      // Unclaimed runs must still reach claim admission, where the missing
      // frozen id ends the run with apiKeyUnavailable. Stop every registered use.
      await stopRunsUsingApiKeys(tx, { keyId: id })
      // Never migrate stored choices or grants. Retain display preferences,
      // but only fresh provider evidence can authorize the new target.
      const { rows: [saved] } = await tx.query<Row>(
        `WITH retired AS (DELETE FROM model_api_keys WHERE ${where.sql}
           RETURNING "ownerId","workspaceId","addedBy",provider,name,features,"modelSettings")
         INSERT INTO model_api_keys (id,"ownerId","workspaceId","addedBy",provider,name,"baseUrl",protocol,
           ciphertext,iv,"keyVersion",last4,models,"responsesApi",features,"modelSettings","customHeaders")
         SELECT $9,"ownerId","workspaceId","addedBy",provider,CASE WHEN $10 THEN $11 ELSE name END,$12,$13,
           $14,$15,$16,$17,$18::jsonb,true,features,${providerSettings('$19')},$20::jsonb
         FROM retired RETURNING ${COLUMNS}`,
        [...where.values, next, patch.name !== undefined, name, baseUrl, protocol, sealed.ciphertext, sealed.iv, sealed.keyVersion,
          secret.slice(-4), JSON.stringify(models ?? []), result.evidence, customHeaders ?? null],
      )
      if (!saved) throw new WorkspaceError('apiKeyNotFound')
      return view(saved)
    })
  }
  const { rows: [saved] } = await pool.query<Row>(
    `UPDATE model_api_keys SET name=CASE WHEN $9 THEN $10 ELSE name END, models=COALESCE($11::jsonb,models),
       "modelsError"=CASE WHEN NOT $12 THEN "modelsError" END,
       "modelSettings"=CASE WHEN $12 THEN ${providerSettings('$13')} ELSE "modelSettings" END,"updatedAt"=now()
     WHERE ${where.sql} RETURNING ${COLUMNS}`,
    [...where.values, patch.name !== undefined, name, JSON.stringify(models), verify, result?.evidence],
  )
  if (!saved) throw new WorkspaceError('apiKeyNotFound')
  return view(saved)
}

/** Recheck DNS on every custom refresh. Preserve the last good list on a
 * provider failure or an empty custom catalogue, including manual toggles. */
export async function refreshApiKeyModels(query: Query, owner: ApiKeyOwner, id: string, options: ProviderOptions = {}) {
  const row = await readKey(query, z.uuid().parse(id), owner)
  const apiKey = openKey(row, options.env)
  let result: ApiKeyVerifyResult
  try {
    if (row.provider === 'custom') await checkBaseUrl(row.baseUrl!, options)
    result = await verifyApiKey(view(row), apiKey, options.fetch)
  } catch (error) {
    if (!(error instanceof WorkspaceError && error.code === 'apiKeyBaseUrlInvalid')) throw error
    result = { ok: false, code: 'unavailable' }
  }
  const models = result.ok && (result.models.length || row.provider !== 'custom') ? result.models : undefined
  const where = sameTarget(owner, row)
  const { rows: [saved] } = await query.query<Row>(
    `UPDATE model_api_keys SET models=COALESCE($9::jsonb,models),"modelsError"=$10::text,
       "responsesApi"="responsesApi" OR $10::text IS NULL,
       "modelSettings"=CASE WHEN $10::text IS NULL THEN ${providerSettings('$11')} ELSE "modelSettings" END,"updatedAt"=now()
     WHERE ${where.sql} RETURNING ${COLUMNS}`,
    [...where.values, JSON.stringify(models), result.ok ? null : result.code, result.ok ? result.evidence : null],
  )
  return view(saved ?? await readKey(query, id, owner))
}

export interface ApiKeyDaybreakRefreshResult {
  access: DaybreakAccess
  failure?: 'invalid' | 'unavailable'
  key: ApiKeyView
}

/** Only the owner can refresh an OpenAI key. Never publish stale grants if the
 * key rotates during provider IO. */
export async function refreshApiKeyDaybreak(
  query: Query, ownerId: string, id: string, options: Pick<ProviderOptions, 'env' | 'fetch'> & { now?: Date } = {},
): Promise<ApiKeyDaybreakRefreshResult> {
  const row = await readKey(query, z.uuid().parse(id), ownerId)
  const now = options.now ?? new Date()
  if (row.provider !== 'openai') return { access: { granted: [], checkedAt: now.toISOString() }, key: view(row) }
  const access = await discoverDaybreak(openKey(row, options.env), now, options.fetch)
  const where = sameTarget(ownerId, row)
  const saved = 'code' in access ? undefined : (await query.query<Row>(
    `UPDATE model_api_keys SET daybreak=$9::jsonb,"updatedAt"=now() WHERE ${where.sql} RETURNING ${COLUMNS}`,
    [...where.values, access],
  )).rows[0]
  // On failure or a stale write only the current, still-owned credential can supply grants.
  const key = view(saved ?? await readKey(query, id, ownerId))
  return { access: key.daybreak ?? { granted: [] }, ...('code' in access && { failure: access.code }), key }
}

/** The owner removes their key (a workspace's, through its admin). Runs on it stop first. */
export async function removeApiKey(pool: Pool, owner: ApiKeyOwner, id: string) {
  const { column, value } = ownedBy(owner)
  const args = [z.uuid().parse(id), value]
  const predicate = `id=$1 AND ${column}=$2`
  return withKeyRunLock(pool, id, 'revoke', async tx => {
    const owned = await tx.query(`SELECT 1 FROM model_api_keys WHERE ${predicate}`, args)
    if (!owned.rowCount) return { removed: false }
    await stopRunsUsingApiKeys(tx, { keyId: id })
    const deleted = await tx.query(`DELETE FROM model_api_keys WHERE ${predicate}`, args)
    if (!deleted.rowCount) throw new WorkspaceError('apiKeyNotFound')
    return { removed: true }
  })
}

/** Management needs ownership only. Never expose sealed fields to the action. */
export async function apiKeyOwnerOf(query: Query, id: string) {
  if (!uuidOrNull(id)) return null
  const { rows } = await query.query<Pick<Row, 'ownerId' | 'workspaceId'>>(
    'SELECT "ownerId","workspaceId" FROM model_api_keys WHERE id=$1', [id])
  return rows[0] ?? null
}

/** 订阅额度用完后，自动改用 API Key. On unless the person turned it off. */
export async function apiKeyPreferences(query: Query, ownerId: string) {
  const { rows: [row] } = await query.query<Pick<ApiKeysPage, 'apiKeyWebSearch'>>(
    'SELECT "apiKeyWebSearch" FROM "user" WHERE id=$1', [ownerId],
  )
  return row ?? { apiKeyWebSearch: false }
}

export async function setApiKeyWebSearch(query: Query, ownerId: string, on: boolean) {
  await query.query('UPDATE "user" SET "apiKeyWebSearch"=$2 WHERE id=$1', [ownerId, z.boolean().parse(on)])
}

/** A key a person's runs may use in a workspace, as the model picker lists it. */
export type UsableApiKey = ReturnType<typeof usableKey>

/** Never another member's key. The admin switch affects only the person's own
 * keys. Dispatch reads these sequentially on its transaction's client. */
export async function usableApiKeys(query: Query, userId: string, workspaceId: string | null, selectedKeyId?: string): Promise<UsableApiKey[]> {
  const rows = await keyRows(query, userId, uuidOrNull(workspaceId), selectedKeyId)
  const ownAllowed = !rows.some(row => row.ownerId === userId) || await memberKeysAllowed(query, workspaceId)
  return rows.filter(row => ownAllowed || row.ownerId !== userId).map(usableKey)
}

/**
 * A key opened for one request of the Mikka model gateway (decision
 * 2026-11-15-2000): the run that may use it was checked at claim
 * (`validateRunApiKey`) and is checked again by its gateway token.
 */
export async function openGatewayApiKey(query: Query, keyId: string, env?: Env) {
  const row = await readKey(query, z.uuid().parse(keyId), null)
  const key = usableKey(row)
  return { key, apiKey: openKey(row, env, true), features: key.features ?? {}, customHeaders: key.customHeaders }
}

/** The owner turns request features off for a provider that rejects them (decision 2026-11-15-2000). */
export async function setApiKeyFeatures(query: Query, ownerInput: ApiKeyOwner, id: string, features: GatewayFeatures): Promise<void> {
  z.uuid().parse(id)
  const where = ownedBy(ownerInput)
  const parsed = gatewayFeaturesSchema.parse(features)
  const off = Object.fromEntries(Object.entries(parsed).filter(([, on]) => on === false))
  const { rowCount } = await query.query(`UPDATE model_api_keys SET features=$3::jsonb WHERE id=$1 AND ${where.column}=$2`,
    [id, where.value, Object.keys(off).length ? JSON.stringify(off) : null])
  if (!rowCount) throw new WorkspaceError('apiKeyNotFound')
}

/** A bot's saved API key model (bot_model_choices), with the Agents its threads can run on (§ 3). */
export interface BotApiKeyChoice { keyId: string; model: string; harnesses: ApiKeyHarness[] }

/**
 * Saves a bot's model as one an API key serves. The key must be usable by
 * the bot's owner here and reach bot chats, and the model one it lists as enabled. Saving a subscription model later replaces it.
 */
export async function setBotApiKeyChoice(query: Query, scope: { ownerId: string; workspaceId: string }, botId: string | null, keyId: string, model: string): Promise<BotApiKeyChoice> {
  z.uuid().parse(keyId)
  const modelName = modelId.parse(model)
  if (botId !== null) {
    if (!z.uuid().safeParse(botId).success) throw new WorkspaceError('botNotFound')
    const { rowCount } = await query.query('SELECT 1 FROM bots WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [botId, scope.ownerId, scope.workspaceId])
    if (!rowCount) throw new WorkspaceError('botNotFound')
  }
  const [key] = await usableApiKeys(query, scope.ownerId, scope.workspaceId, keyId)
  if (!key || !apiKeyChatBaseUrl(key) || !key.models.includes(modelName)) throw new WorkspaceError('executionModelUnknown')
  if (key.modelsError === 'invalid') {
    if (!key.mine && !await executionMembersActive(scope.workspaceId, [scope.ownerId, key.ownerId])) throw new WorkspaceError('executionModelUnknown')
    throw new WorkspaceError('apiKeyInvalid')
  }
  await query.query(`INSERT INTO bot_model_choices AS c ("ownerId","workspaceId","botKey","apiKeyId","apiKeyModel") VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET
      "bindingId"=NULL,"apiKeyId"=EXCLUDED."apiKeyId","apiKeyModel"=EXCLUDED."apiKeyModel","creditsModel"=NULL,pro=false,
      daybreak=c.daybreak AND (c."apiKeyId",c."apiKeyModel") IS NOT DISTINCT FROM (EXCLUDED."apiKeyId",EXCLUDED."apiKeyModel")
    WHERE (c."apiKeyId",c."apiKeyModel") IS DISTINCT FROM (EXCLUDED."apiKeyId",EXCLUDED."apiKeyModel")
       OR (c.pro AND NOT $6)`,
  [scope.ownerId, scope.workspaceId, botId ?? 'coordinator', keyId, modelName, apiKeyCapabilities(key, modelName).pro === true])
  return { keyId, model: modelName, harnesses: gatewayKeyHarnesses(key) }
}

/** Authorize and open the same credential and endpoint on every bot-chat call.
 * A deleted key or inactive member stops the chat instead of switching keys. */
export async function openApiKeyForChat(query: Query, userId: string, workspaceId: string, keyId: string, env?: Env) {
  await assertOrganizationModelProvider(workspaceId, 'api-key')
  const row = await readKey(query, z.uuid().parse(keyId), { userId, workspaceId })
  const baseUrl = apiKeyChatBaseUrl(row)
  const allowed = row.ownerId === userId
    ? await memberKeysAllowed(query, workspaceId)
    : await executionMembersActive(workspaceId, [userId])
  if (!baseUrl || !allowed) throw new WorkspaceError('apiKeyNotFound')
  const { provider, protocol, responsesApi, modelSpeedModes, modelInfo, customHeaders, daybreak, ownerId } = usableKey(row)
  return {
    apiKey: openKey(row, env, true), baseUrl, keyOwnerId: ownerId, provider, protocol, responsesApi,
    ...(customHeaders ? { customHeaders } : {}),
    ...(modelSpeedModes ? { modelSpeedModes } : {}),
    ...(modelInfo ? { modelInfo } : {}),
    ...(daybreak ? { daybreak } : {}),
  }
}

const ACTIVE_RUN = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing']

/**
 * Authorize and record a run's current key without disclosing it to the
 * machine: the run owner's own key, or the key of the workspace the run is in
 * while the owner is an active member there. Never another member's key.
 */
export async function validateRunApiKey(query: Pool, runId: string, keyId: string): Promise<{ ownerId: string; workspaceId: string | null }> {
  z.uuid().parse(runId); z.uuid().parse(keyId)
  const { rows: [run] } = await query.query<{ userId: string; botId: string | null; deviceId: string | null; agentDefinition: WorkerDefinitionSnapshot | null; workspaceId: string | null; status: string; stopRequestedAt: Date | null }>(
    `SELECT r."userId",r."botId",r."deviceId",r."agentDefinition",COALESCE(b."workspaceId"::text,r."workspaceId"::text) AS "workspaceId",r.status,r."stopRequestedAt"
      FROM agent_runs r LEFT JOIN bots b ON b.id=r."botId" WHERE r.id=$1`, [runId])
  if (!run || run.stopRequestedAt || !ACTIVE_RUN.includes(run.status)) throw new WorkspaceError('apiKeyNotFound')
  if (run.workspaceId) await assertOrganizationModelProvider(run.workspaceId, 'api-key')
  if (run.agentDefinition && run.agentDefinition.apiKey?.keyId !== keyId) throw new WorkspaceError('apiKeyNotFound')
  try { await revalidateExecutionIdentity(query, run) }
  catch (error) { if (error instanceof ExecutionIdentityError) throw new WorkspaceError('apiKeyNotFound', { cause: error }); throw error }
  // Only a frozen assignment can claim the workspace's key.
  const workspaceId = run.agentDefinition?.apiKey && run.workspaceId && uuidOrNull(run.workspaceId)
  const key = await readKey(query, keyId, workspaceId ? { userId: run.userId, workspaceId } : run.userId)
  const allowed = key.workspaceId
    ? await executionMembersActive(key.workspaceId, [run.userId])
    : await memberKeysAllowed(query, run.workspaceId)
  if (!allowed) throw new WorkspaceError('apiKeyNotFound')
  const target = sameTarget(key.workspaceId ? { workspaceId: key.workspaceId } : run.userId, key)
  return withKeyRunLock(query, keyId, 'register', async tx => {
    const { rows: [current] } = await tx.query<Pick<Row, 'modelsError'>>(
      `SELECT "modelsError" FROM model_api_keys WHERE ${target.sql} AND provider=$9 FOR SHARE`, [...target.values, key.provider])
    if (!current) throw new WorkspaceError('apiKeyNotFound')
    if (current.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
    await tx.query(`INSERT INTO model_api_key_runs ("runId","keyId","workspaceId") VALUES ($1,$2,$3)
      ON CONFLICT ("runId") DO UPDATE SET "keyId"=EXCLUDED."keyId","workspaceId"=EXCLUDED."workspaceId"`, [runId, keyId, run.workspaceId])
    return { ownerId: key.workspaceId ?? run.userId, workspaceId: run.workspaceId }
  })
}
