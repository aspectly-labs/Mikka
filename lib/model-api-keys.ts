import 'server-only'
import { withExecutionDeadlineTransaction } from './db/execution-deadline'
import { executionMembersActive, revalidateExecutionIdentity, ExecutionIdentityError } from './execution-identity'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { gatewayFeaturesSchema, type GatewayFeatures } from './model-gateway/features'
import { assertOrganizationModelProvider } from '@/lib/governance/resource-access'
import { workspaceMemberCredentialsAllowed } from '@/lib/personal-policy'
import { stopRunsUsingApiKeys } from '@/lib/model-api-key-runs'
import { openSecret, sealSecret, SecretsKeyMissingError, type Sealed } from '@/lib/secrets/crypto'
import { WorkspaceError } from '@/lib/workspace-error'
import {
  API_KEY_PRESET_ENDPOINTS, addApiKeyInput, updateApiKeyInput, apiKeyChatBaseUrl, modelId, gatewayKeyHarnesses,
  parseCustomHeaders, type ApiKeyHarness, type ApiKeyProtocol, type ApiKeyProvider, type ApiKeyView,
} from './model-api-key-providers'
import {
  checkBaseUrl, discoverDaybreak, keyView as view, usableKey, verifiedModels, verifyApiKey,
  type KeyMetadata as Row, type ApiKeyVerifyResult, type ProviderOptions,
} from './model-api-key-catalogue'
import type { DaybreakAccess } from './model-capabilities'

/**
 * 「模型与订阅」 API keys and custom providers (orchestration.md § 1, § 2, § 6;
 * conflict C22). A key belongs to one person (你的连接) or to one workspace
 * (工作区连接), never both, and is never shared from one to the other (decision
 * 2026-11-27-1740). A person's key serves that person's own runs; a workspace's
 * key serves every member's runs in that workspace and is managed by its
 * admins. A key is checked against the provider's read-only model list before
 * it is saved, sealed with WORKSPACE_SECRETS_KEY, and never returned: views
 * carry its last four characters only. Only the server opens it for each
 * authorized model request.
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

const uuidOrNull = (value: string) => z.uuid().safeParse(value).success ? value : null
/** The team admin switch for members' own keys in this workspace; a scope without a workspace has none. */
const memberKeysAllowed = (query: Query, workspaceId: string | null) => workspaceId && uuidOrNull(workspaceId)
  ? workspaceMemberCredentialsAllowed(query, workspaceId) : Promise.resolve(true)

/** Preserve the settings wire names (decision 2026-11-27-1740). An admin
 * manages workspace keys in `keys` with `shared: true`. Other members see
 * them read-only in `sharedKeys`. A personal key can never be shared. */
export interface ApiKeysPage {
  keys: (ApiKeyView & { shared: boolean })[]
  sharedKeys: (UsableApiKey & { ownerName: string })[]
  /** A team workspace's admin: 添加工作区连接 shows. */
  canShare: boolean
  apiKeyAfterQuota: boolean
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
  const page: ApiKeysPage = { keys: [], sharedKeys: [], canShare, ...preferences }
  for (const row of rows) {
    const shared = row.workspaceId !== null
    if (shared && !canShare) page.sharedKeys.push({ ...usableKey(row), ownerName: workspace.name })
    else page.keys.push({ ...view(row), shared })
  }
  return page
}

// Only the authenticated gateway can read by id alone. A chat supplies both
// candidate owners, while management and refresh are bound to just one.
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

/** Provider IO happens outside the database. Publish evidence only for the
 * same owner, sealed credential and endpoint that made the request. */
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
const speedSettings = (param: string) => `CASE WHEN ${param}::jsonb IS NULL THEN "modelSettings" - 'speedModes'
  ELSE jsonb_set(COALESCE("modelSettings", '{"autoEnable":true,"models":{}}'::jsonb), '{speedModes}', ${param}::jsonb) END`

/** The caller checks workspace admin rights. Multiple keys per preset are
 * supported. A replacement must update an existing row of the same owner and
 * provider, never insert a key that was deleted while verification ran. */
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
  const initial = result.speedModes ? { autoEnable: true, models: {}, speedModes: result.speedModes } : null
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

/** Endpoint changes stop existing runs. A secret rotation also clears grants
 * verified with the old credential. Neither operation can change the owner. */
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
  const sealed = patch.apiKey ? sealApiKeySecret(patch.apiKey, keyAad(id, row), options.env) : null
  const result = verify
    ? verifiedModels(await verifyApiKey(target, patch.apiKey ?? openKey(row, options.env), options.fetch))
    : undefined
  // An explicit list wins. A replacement can reset an empty custom catalogue,
  // while a refresh keeps the last known models for that same credential.
  let models = result?.models
  if (patch.models && (!result || patch.models.length)) models = [...new Set(patch.models)]
  else if (custom && !replacement && !models?.length) models = undefined
  const endpointChanged = baseUrl !== row.baseUrl || protocol !== row.protocol || headersChanged
  const where = sameTarget(owner, row)
  // Lock the verified key first. Its runs and notifications change only if the write commits.
  const save = async (tx: Query) => {
    const { rows: [saved] } = await tx.query<Row>(
      `UPDATE model_api_keys SET name=$9,"baseUrl"=$10,protocol=$11,"customHeaders"=$12,
         ciphertext=COALESCE($13,ciphertext),iv=COALESCE($14,iv),"keyVersion"=COALESCE($15,"keyVersion"),
         last4=COALESCE($16,last4),daybreak=CASE WHEN $13 IS NULL THEN daybreak END,
         models=COALESCE($17::jsonb,models),"modelsError"=CASE WHEN NOT $18 THEN "modelsError" END,
         "modelSettings"=CASE WHEN $18 THEN ${speedSettings('$19')} ELSE "modelSettings" END,
         "responsesApi"="responsesApi" OR $20,"updatedAt"=now()
       WHERE ${where.sql} RETURNING ${COLUMNS}`,
      [...where.values, name, baseUrl, protocol, customHeaders, sealed?.ciphertext, sealed?.iv, sealed?.keyVersion,
        patch.apiKey?.slice(-4), JSON.stringify(models), verify, result?.speedModes, Boolean(replacement)],
    )
    if (!saved) throw new WorkspaceError('apiKeyNotFound')
    if (endpointChanged) await stopRunsUsingApiKeys(tx, { keyId: id })
    return view(saved)
  }
  return endpointChanged ? withExecutionDeadlineTransaction(pool, 'governanceWrite', save) : save(pool)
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
       "modelSettings"=CASE WHEN $10::text IS NULL THEN ${speedSettings('$11')} ELSE "modelSettings" END,"updatedAt"=now()
     WHERE ${where.sql} RETURNING ${COLUMNS}`,
    [...where.values, JSON.stringify(models), result.ok ? null : result.code, result.ok ? result.speedModes : null],
  )
  return view(saved ?? await readKey(query, id, owner))
}

export interface ApiKeyDaybreakRefreshResult {
  access: DaybreakAccess
  failure?: 'invalid' | 'unavailable'
  key: ApiKeyView
}

/** Only an owned OpenAI key may be probed. Never publish stale grants if the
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
  return withExecutionDeadlineTransaction(pool, 'governanceWrite', async tx => {
    const owned = await tx.query(`SELECT 1 FROM model_api_keys WHERE ${predicate} FOR UPDATE`, args)
    if (!owned.rowCount) return { removed: false }
    await stopRunsUsingApiKeys(tx, { keyId: id })
    const deleted = await tx.query(`DELETE FROM model_api_keys WHERE ${predicate}`, args)
    if (!deleted.rowCount) throw new WorkspaceError('apiKeyNotFound')
    return { removed: true }
  })
}

/** Read the owner and invalidation state together, never the key. */
export async function apiKeyOwnerOf(query: Query, id: string) {
  if (!z.uuid().safeParse(id).success) return null
  const { rows: [row] } = await query.query<Pick<Row, 'ownerId' | 'workspaceId' | 'modelsError'>>(
    'SELECT "ownerId","workspaceId","modelsError" FROM model_api_keys WHERE id=$1', [id],
  )
  return row ?? null
}

/** 订阅额度用完后，自动改用 API Key. On unless the person turned it off. */
export async function apiKeyPreferences(query: Query, ownerId: string) {
  const { rows: [row] } = await query.query<Pick<ApiKeysPage, 'apiKeyAfterQuota' | 'apiKeyWebSearch'>>(
    'SELECT "apiKeyAfterQuota","apiKeyWebSearch" FROM "user" WHERE id=$1', [ownerId],
  )
  return row ?? { apiKeyAfterQuota: true, apiKeyWebSearch: false }
}

export async function setApiKeyWebSearch(query: Query, ownerId: string, on: boolean) {
  await query.query('UPDATE "user" SET "apiKeyWebSearch"=$2 WHERE id=$1', [ownerId, z.boolean().parse(on)])
}

export async function apiKeyAfterQuota(query: Query, ownerId: string): Promise<boolean> {
  return (await apiKeyPreferences(query, ownerId)).apiKeyAfterQuota
}
export async function setApiKeyAfterQuota(query: Query, ownerId: string, on: boolean) {
  await query.query('UPDATE "user" SET "apiKeyAfterQuota"=$2 WHERE id=$1', [ownerId, z.boolean().parse(on)])
}

/** A key a person's runs may use in a workspace, as the model picker lists it. */
export type UsableApiKey = ReturnType<typeof usableKey>

/** Never another member's key. The admin switch affects only the person's own
 * keys. Dispatch reads these sequentially on its transaction's client. */
export async function usableApiKeys(query: Query, userId: string, workspaceId: string, selectedKeyId?: string): Promise<UsableApiKey[]> {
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
  z.uuid().parse(keyId)
  const row = await readKey(query, keyId, null)
  const key = view(row)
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

export async function botApiKeyChoice(query: Query, scope: { ownerId: string; workspaceId: string }, botId: string | null): Promise<BotApiKeyChoice | undefined> {
  const { rows: [row] } = await query.query<{ apiKeyId: string; apiKeyModel: string; provider: ApiKeyProvider; protocol: ApiKeyProtocol; responsesApi: boolean; baseUrl: string | null }>(
    `SELECT c."apiKeyId",c."apiKeyModel",k.provider,k.protocol,k."responsesApi",k."baseUrl" FROM bot_model_choices c JOIN model_api_keys k ON k.id=c."apiKeyId"
    WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3`, [scope.ownerId, scope.workspaceId, botId ?? 'coordinator'])
  return row && { keyId: row.apiKeyId, model: row.apiKeyModel, harnesses: gatewayKeyHarnesses(row) }
}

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
  await query.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId","apiKeyId","apiKeyModel") VALUES ($1,$2,$3,NULL,$4,$5)
    ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET "bindingId"=NULL,"apiKeyId"=EXCLUDED."apiKeyId","apiKeyModel"=EXCLUDED."apiKeyModel","creditsModel"=NULL`,
  [scope.ownerId, scope.workspaceId, botId ?? 'coordinator', keyId, modelName])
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
  const { provider, protocol, modelSpeedModes, customHeaders, daybreak, ownerId } = usableKey(row)
  return {
    apiKey: openKey(row, env, true), baseUrl, keyOwnerId: ownerId, provider, protocol,
    ...(customHeaders ? { customHeaders } : {}),
    ...(modelSpeedModes ? { modelSpeedModes } : {}),
    ...(daybreak ? { daybreak } : {}),
  }
}

const ACTIVE_RUN = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing']

/**
 * Authorize and record a run's current key without disclosing it to the
 * machine: the run owner's own key, or the key of the workspace the run is in
 * while the owner is an active member there. Never another member's key.
 */
export async function validateRunApiKey(query: Query, runId: string, keyId: string): Promise<{ ownerId: string; workspaceId: string | null }> {
  z.uuid().parse(runId); z.uuid().parse(keyId)
  const { rows: [run] } = await query.query<{ userId: string; botId: string | null; deviceId: string | null; agentDefinition: WorkerDefinitionSnapshot | null; workspaceId: string | null; status: string; stopRequestedAt: Date | null }>(
    `SELECT r."userId",r."botId",r."deviceId",r."agentDefinition",COALESCE(b."workspaceId"::text,r."workspaceId"::text) AS "workspaceId",r.status,r."stopRequestedAt"
      FROM agent_runs r LEFT JOIN bots b ON b.id=r."botId" WHERE r.id=$1`, [runId])
  if (!run || run.stopRequestedAt || !ACTIVE_RUN.includes(run.status)) throw new WorkspaceError('apiKeyNotFound')
  if (run.workspaceId) await assertOrganizationModelProvider(run.workspaceId, 'api-key')
  if (run.agentDefinition && run.agentDefinition.apiKey?.keyId !== keyId) throw new WorkspaceError('apiKeyNotFound')
  try { await revalidateExecutionIdentity(query, run) }
  catch (error) { if (error instanceof ExecutionIdentityError) throw new WorkspaceError('apiKeyNotFound', { cause: error }); throw error }
  const key = await apiKeyOwnerOf(query, keyId)
  // A person's own key serves their run in a workspace only while the admin switch allows members' own keys.
  const own = key?.ownerId === run.userId && await memberKeysAllowed(query, run.workspaceId)
  const workspaceKey = Boolean(key?.workspaceId && run.workspaceId && key.workspaceId === run.workspaceId && run.agentDefinition?.apiKey
    && await executionMembersActive(run.workspaceId, [run.userId]))
  if (!key || (!own && !workspaceKey)) throw new WorkspaceError('apiKeyNotFound')
  if (key.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
  // Recorded so removing the key stops this run (stopRunsUsingApiKeys).
  await query.query(`INSERT INTO model_api_key_runs ("runId","keyId","workspaceId") VALUES ($1,$2,$3)
    ON CONFLICT ("runId") DO UPDATE SET "keyId"=EXCLUDED."keyId","workspaceId"=EXCLUDED."workspaceId"`, [runId, keyId, run.workspaceId])
  return { ownerId: own ? run.userId : key.workspaceId!, workspaceId: run.workspaceId }
}
