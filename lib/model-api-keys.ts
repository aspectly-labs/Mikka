import { modelEnabled, type ModelSettings } from './enabled-models-policy'
import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import { extractProviderSpeedModes, type ModelSpeedMode } from './model-routing'
import { canObserveModelRouteOffer, matchesModelRouteOffer } from './model-route-offer'
import { executionMembersActive, revalidateExecutionIdentity, ExecutionIdentityError } from './execution-identity'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { gatewayFeaturesSchema, parseGatewayFeatures, type GatewayFeatures } from './model-gateway/features'
import { isPrivateAddress } from '@/lib/link-preview-parse'
import { isLoopbackHost } from '@/lib/loopback'
import { assertOrganizationModelProvider } from '@/lib/governance/resource-access'
import { workspaceMemberCredentialsAllowed } from '@/lib/personal-policy'
import { stopRunsUsingApiKeys } from '@/lib/model-api-key-runs'
import { openSecret, sealSecret, SecretsKeyMissingError } from '@/lib/secrets/crypto'
import { WorkspaceError } from '@/lib/workspace-error'
import { jsonbFlagIsTrueSql } from '@/lib/primitives/jsonb-predicates'
import {
  API_KEY_PRESET_ENDPOINTS, API_KEY_PRESETS, API_KEY_PROTOCOLS, apiKeyChatBaseUrl, apiKeyProtocols,
  customHeadersSchema, customModelsUrl, gatewayKeyHarnesses, parseCustomHeaders,
  type ApiKeyHarness, type ApiKeyProtocol, type ApiKeyProvider, type ApiKeyView,
} from '@/lib/model-api-key-providers'
import { cyberAccessProgram, DAYBREAK_TIERS, parseDaybreakAccess, type DaybreakAccess, type DaybreakTier } from '@/lib/model-capabilities'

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
type Env = Record<string, string | undefined>

const MAX_MODELS = 200
const MAX_BODY = 2 * 1024 * 1024
const modelId = z.string().trim().min(1).max(128)

export const addApiKeyInput = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.enum(API_KEY_PRESETS),
    name: z.string().trim().min(1).max(60).optional(),
    apiKey: z.string().trim().min(8).max(512),
    replaceId: z.uuid().optional(),
  }),
  z.strictObject({
    provider: z.literal('custom'),
    name: z.string().trim().min(1).max(60),
    baseUrl: z.string().trim().min(1).max(500),
    protocol: z.enum(API_KEY_PROTOCOLS),
    apiKey: z.string().trim().min(8).max(512),
    models: z.array(modelId).max(MAX_MODELS).optional(),
    customHeaders: customHeadersSchema.optional(),
    replaceId: z.uuid().optional(),
  }),
])
export type AddApiKeyInput = z.infer<typeof addApiKeyInput>

export const updateApiKeyInput = z.strictObject({
  name: z.string().trim().max(60).nullable().optional(),
  baseUrl: z.string().trim().min(1).max(500).optional(),
  protocol: z.enum(API_KEY_PROTOCOLS).optional(),
  apiKey: z.string().trim().min(8).max(512).optional(),
  models: z.array(modelId).max(MAX_MODELS).optional(),
  customHeaders: customHeadersSchema.nullable().optional(),
})
export type UpdateApiKeyInput = z.infer<typeof updateApiKeyInput>

export type ApiKeyVerifyResult =
  | { ok: true; models: string[]; speedModes?: Record<string, readonly ModelSpeedMode[]>; catalogueComplete?: true }
  | { ok: false; code: 'invalid' | 'unavailable' }

/** Whose key it is: one person's, or one workspace's (decision 2026-11-27-1740). Never both. */
export type ApiKeyOwner = { userId: string } | { workspaceId: string }
const asOwner = (owner: string | ApiKeyOwner): ApiKeyOwner => typeof owner === 'string' ? { userId: owner } : owner
/** The owner predicate's column and value; only these two closed column names are ever interpolated. */
const ownedBy = (owner: ApiKeyOwner) => 'userId' in owner
  ? { column: '"ownerId"', value: owner.userId }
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
const aadOwner = (owner: ApiKeyOwner) => 'userId' in owner ? { ownerId: owner.userId, workspaceId: null } : { ownerId: null, workspaceId: owner.workspaceId }

/**
 * A custom provider's base URL: https on a public address. Loopback http is
 * allowed only for the browser tests' local provider (MIKKA_MODEL_KEY_LOOPBACK,
 * set by playwright.config.ts), never on Vercel.
 */
export async function checkBaseUrl(raw: string, env: Env = runtimeEnv(), resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<string> {
  let url: URL
  try { url = new URL(raw) } catch (error) { throw new WorkspaceError('apiKeyBaseUrlInvalid', { cause: error }) }
  if (url.username || url.password || url.search || url.hash) throw new WorkspaceError('apiKeyBaseUrlInvalid')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const loopbackTest = env.MIKKA_MODEL_KEY_LOOPBACK === '1' && !env.VERCEL && !env.VERCEL_ENV
    && url.protocol === 'http:' && isLoopbackHost(host)
  if (loopbackTest) return url.href.replace(/\/+$/, '')
  if (url.protocol !== 'https:') throw new WorkspaceError('apiKeyBaseUrlInvalid')
  const addresses = isIP(host) ? [host] : await resolve(host)
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new WorkspaceError('apiKeyBaseUrlInvalid')
  return url.href.replace(/\/+$/, '')
}
const defaultResolve = (host: string) => lookup(host, { all: true }).then(rows => rows.map(row => row.address), () => [])

/** GET the provider's model list with the key. Reads nothing else, creates nothing, costs nothing. */
/** Existing requests always read the first page. A short list alone is
 * never absence evidence, and advertised pagination always wins. */
function isCompleteModelPage(body: Record<string, unknown>, response: Response, target: { auth: ApiKeyProtocol; modelsUrl: string }) {
  if ([...new URL(target.modelsUrl).searchParams.keys()].some(param => param !== 'limit' && param !== 'pageSize')) return false
  if (response.status !== 200 || ['link', 'content-range', 'x-pagination', 'x-next-page', 'x-next-cursor', 'x-continuation-token', 'x-has-more']
    .some(header => Boolean(response.headers.get(header)))) return false
  if ([body.has_more, body.hasMore].some(value => value !== undefined && value !== false)) return false
  if ([body.nextPageToken, body.next_page_token, body.next_page, body.nextPage, body.next_cursor, body.nextCursor, body.next,
    body.continuationToken, body.continuation_token].some(value => value != null && value !== '' && value !== false)) return false
  return body.has_more === false || body.hasMore === false || (target.auth === 'gemini' && body.nextPageToken === '')
}

export async function verifyApiKey(
  target: { modelsUrl: string; auth: ApiKeyProtocol; customHeaders?: Record<string, string> },
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ApiKeyVerifyResult> {
  const authHeaders: Record<string, string> = target.auth === 'anthropic'
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : target.auth === 'gemini'
      ? { 'x-goog-api-key': apiKey }
      : { authorization: `Bearer ${apiKey}` }
  const extraHeaders = target.customHeaders ? parseCustomHeaders(target.customHeaders) : undefined
  // Apply custom headers first so protocol auth and accept headers always win.
  const headers: Record<string, string> = { ...extraHeaders, ...authHeaders, accept: 'application/json' }
  try {
    const response = await fetchImpl(target.modelsUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000), cache: 'no-store' })
    if (response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => {}); return { ok: false, code: 'invalid' } }
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return { ok: false, code: 'unavailable' } }
    const text = await response.text()
    if (text.length > MAX_BODY) return { ok: false, code: 'unavailable' }
    const body = JSON.parse(text) as Record<string, unknown>
    const terminalPage = isCompleteModelPage(body,response,target)
    if (target.auth === 'gemini') {
      if (!Array.isArray(body.models)) return { ok: false, code: 'unavailable' }
      const seen = new Set<string>()
      const models: string[] = []
      let valid = true
      for (const item of body.models) {
        const rawName = item && typeof item === 'object' ? (item as { name?: unknown }).name : undefined
        if (typeof rawName !== 'string') { valid = false; continue }
        const normalized = rawName.trim().replace(/^models\//, '')
        if (!modelId.safeParse(normalized).success) { valid = false; continue }
        if (seen.has(normalized)) continue
        seen.add(normalized)
        models.push(normalized)
        if (models.length >= MAX_MODELS) break
      }
      return { ok: true, models, ...(terminalPage && valid && body.models.length < MAX_MODELS ? { catalogueComplete: true } : {}) }
    }
    if (!Array.isArray(body.data)) return { ok: false, code: 'unavailable' }
    const seen = new Set<string>()
    const models: string[] = []
    const speedModes: Record<string, readonly ModelSpeedMode[]> = {}
    let valid = true
    for (const item of body.data) {
      const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined
      if (typeof id !== 'string' || !modelId.safeParse(id).success) { valid = false; continue }
      const trimmed = id.trim()
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      models.push(trimmed)
      const advertised = extractProviderSpeedModes(item)
      if (advertised !== undefined) speedModes[trimmed] = advertised
      if (models.length >= MAX_MODELS) break
    }
    return { ok: true, models, ...(Object.keys(speedModes).length ? { speedModes } : {}),
      ...(terminalPage && valid && body.data.length < MAX_MODELS ? { catalogueComplete: true } : {}) }
  } catch { return { ok: false, code: 'unavailable' } }
}

export interface DetectApiKeyProtocolResult {
  protocol: ApiKeyProtocol
  models: string[]
  /** All protocols that responded positively when more than one matched. */
  candidates?: ApiKeyProtocol[]
}

const DETECT_CANDIDATES: readonly ApiKeyProtocol[] = ['openai', 'anthropic', 'gemini']

/**
 * Probes a custom provider's read-only model list endpoints in parallel to
 * detect its protocol and discover available models. Validates `baseUrl` via
 * `checkBaseUrl()` (SSRF protection) and never logs or returns the raw key or
 * custom header values.
 */
export async function detectApiKeyProtocol(
  baseUrl: string,
  apiKey: string,
  options: {
    customHeaders?: Record<string, string>
    env?: Env
    fetch?: typeof fetch
    resolve?: (host: string) => Promise<string[]>
  } = {},
): Promise<DetectApiKeyProtocolResult> {
  const env = options.env ?? runtimeEnv()
  const cleanBase = await checkBaseUrl(baseUrl, env, options.resolve)
  let validatedHeaders: Record<string, string> | undefined
  if (options.customHeaders !== undefined) {
    const parsedHeaders = customHeadersSchema.safeParse(options.customHeaders)
    if (!parsedHeaders.success) throw new WorkspaceError('validationGeneric')
    if (Object.keys(parsedHeaders.data).length) validatedHeaders = parsedHeaders.data
  }
  const fetchImpl = options.fetch ?? fetch
  const probes = await Promise.all(
    DETECT_CANDIDATES.map(async protocol => ({
      protocol,
      result: await verifyApiKey(
        { modelsUrl: customModelsUrl(cleanBase, protocol), auth: protocol, ...(validatedHeaders ? { customHeaders: validatedHeaders } : {}) },
        apiKey,
        fetchImpl,
      ),
    })),
  )
  const matched = probes.filter((probe): probe is { protocol: ApiKeyProtocol; result: Extract<ApiKeyVerifyResult, { ok: true }> } => probe.result.ok)
  if (!matched.length) {
    const anyInvalid = probes.some(probe => !probe.result.ok && probe.result.code === 'invalid')
    throw new WorkspaceError(anyInvalid ? 'apiKeyInvalid' : 'apiKeyUnverifiable')
  }
  const nonEmpty = matched.filter(probe => probe.result.models.length > 0)
  const pool = nonEmpty.length ? nonEmpty : matched
  const pathname = new URL(cleanBase).pathname.replace(/\/+$/, '')
  const hinted: ApiKeyProtocol | undefined = pathname.endsWith('/anthropic')
    ? 'anthropic'
    : pathname.endsWith('/v1beta')
      ? 'gemini'
      : undefined
  const winner = (hinted && pool.find(probe => probe.protocol === hinted)) ?? pool[0]
  return {
    protocol: winner.protocol,
    models: winner.result.models,
    ...(matched.length > 1 ? { candidates: matched.map(probe => probe.protocol) } : {}),
  }
}

interface Row { id: string; ownerId: string | null; workspaceId: string | null; provider: ApiKeyProvider; name: string | null; baseUrl: string | null; protocol: ApiKeyProtocol; last4: string; models: string[]; modelsError: ApiKeyView['modelsError']; responsesApi: boolean; modelSettings?: ModelSettings | null; features?: unknown; customHeaders?: unknown; daybreak?: unknown }
const COLUMNS = 'id,"ownerId","workspaceId"::text AS "workspaceId",provider,name,"baseUrl",protocol,last4,models,"modelsError","responsesApi",features'
const EXTRA_COLUMNS = `to_jsonb(model_api_keys)->'daybreak' AS daybreak,to_jsonb(model_api_keys)->'customHeaders' AS "customHeaders"`
const view = (row: Row): ApiKeyView => {
  const daybreak = parseDaybreakAccess(row.daybreak)
  const customHeaders = row.provider === 'custom' ? parseCustomHeaders(row.customHeaders) : undefined
  return {
    id: row.id, provider: row.provider, name: row.name, baseUrl: row.baseUrl, protocol: row.protocol, last4: row.last4, models: row.models, modelsError: row.modelsError ?? null, responsesApi: row.responsesApi,
    ...(row.features ? { features: parseGatewayFeatures(row.features) } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    ...(daybreak ? { daybreak } : {}),
  }
}
/** Where a key's models are listed: the preset's list, or the custom provider's by its protocol. */
function modelsTarget(row: Pick<Row, 'provider' | 'baseUrl' | 'protocol' | 'customHeaders'>): { modelsUrl: string; auth: ApiKeyProtocol; customHeaders?: Record<string, string> } {
  if (row.provider === 'custom') {
    const customHeaders = parseCustomHeaders(row.customHeaders)
    return { modelsUrl: customModelsUrl(row.baseUrl!, row.protocol), auth: row.protocol, ...(customHeaders ? { customHeaders } : {}) }
  }
  const preset = API_KEY_PRESET_ENDPOINTS[row.provider]
  return { modelsUrl: preset.modelsUrl, auth: preset.modelsAuth }
}
const uuidOrNull = (value: string) => z.uuid().safeParse(value).success ? value : null
/** The team admin switch for members' own keys in this workspace; a scope without a workspace has none. */
const memberKeysAllowed = (query: Query, workspaceId: string | null) => workspaceId && uuidOrNull(workspaceId)
  ? workspaceMemberCredentialsAllowed(query, workspaceId) : Promise.resolve(true)

/**
 * The page's list. `keys` are the person's own (`shared: false`) and, for an
 * admin of a team workspace, the workspace's keys (`shared: true`), which the
 * admin manages. A member who is not an admin gets the workspace's keys in
 * `sharedKeys`, read-only. `canShare` means "may add and manage workspace
 * connections" (a team workspace's admin). The `shared`/`sharedKeys`/`canShare`
 * names stay for one release so the hosted settings page keeps working
 * unchanged; nothing here shares a person's key (decision 2026-11-27-1740).
 */
export interface ApiKeysPage {
  keys: (ApiKeyView & { shared: boolean })[]
  /** The workspace's own keys for a member who cannot manage them (populated by workspace-aware callers). */
  sharedKeys?: (UsableApiKey & { ownerName: string })[]
  /** A team workspace's admin: 添加工作区连接 shows. */
  canShare: boolean
  apiKeyAfterQuota: boolean
  apiKeyWebSearch: boolean
}

export async function listApiKeys(query: Query, ownerId: string, workspace: { id: string; kind: 'personal' | 'team' }, options: { admin?: boolean } = {}): Promise<ApiKeysPage> {
  const manages = workspace.kind === 'team' && options.admin === true
  const [keys, workspaceKeys, preferences] = await Promise.all([
    query.query<Row>(`SELECT ${COLUMNS},${EXTRA_COLUMNS} FROM model_api_keys WHERE "ownerId"=$1 ORDER BY "createdAt",id`, [ownerId]),
    manages ? query.query<Row>(`SELECT ${COLUMNS},${EXTRA_COLUMNS} FROM model_api_keys WHERE "workspaceId"=$1 ORDER BY "createdAt",id`, [z.uuid().parse(workspace.id)]) : Promise.resolve({ rows: [] as Row[] }),
    apiKeyPreferences(query, ownerId),
  ])
  return {
    keys: [...keys.rows.map(row => ({ ...view(row), shared: false })), ...workspaceKeys.rows.map(row => ({ ...view(row), shared: true }))],
    canShare: manages, ...preferences,
  }
}

function speedModesJson(discovered: Record<string, readonly ModelSpeedMode[]> | undefined): string | null {
  if (!discovered || !Object.keys(discovered).length) return null
  return JSON.stringify(discovered)
}

/** Surgical SQL expression that updates ONLY `{speedModes}` in `"modelSettings"`, preserving concurrent `models` toggles and clearing stale speed metadata when absent. */
const SURGICAL_SPEED_MODES_SQL = (param: string, tablePrefix = '') =>
  `CASE WHEN ${param}::jsonb IS NULL THEN CASE WHEN ${tablePrefix}"modelSettings" IS NULL THEN NULL ELSE ${tablePrefix}"modelSettings" - 'speedModes' END ELSE jsonb_set(COALESCE(${tablePrefix}"modelSettings", '{"autoEnable":true,"models":{}}'::jsonb), '{speedModes}', ${param}::jsonb, true) END`

function parseStoredSpeedModes(settings: ModelSettings | null | undefined): Record<string, readonly ModelSpeedMode[]> | undefined {
  const raw = settings?.speedModes
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, readonly ModelSpeedMode[]> = {}
  for (const [id, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue
    const modes = list.filter((m): m is ModelSpeedMode => m === 'fast' || m === 'ultrafast')
    out[id] = modes
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * Checks the key with the provider, then saves it sealed to its owner: a
 * person (a string, or `{ userId }`) or a workspace (`{ workspaceId }`, with
 * `addedBy` recorded). The caller has checked that a workspace's key is added
 * by one of its admins. Multiple keys per preset or custom provider are
 * supported (decision 2026-11-23); pass `replaceId` to rotate a key of the same
 * owner in place.
 * Errors: apiKeyInvalid (401/403), apiKeyUnverifiable (anything else),
 * apiKeyBaseUrlInvalid, apiKeyNotFound, secretsUnavailable. The key is never logged.
 */
export async function addApiKey(query: Query, ownerInput: string | ApiKeyOwner, input: unknown, options: {
  env?: Env; fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]>
  /** Who added a workspace's key; it stays the workspace's when they leave. */
  addedBy?: string
} = {}): Promise<ApiKeyView> {
  const owner = asOwner(ownerInput)
  const where = ownedBy(owner)
  const parsed = addApiKeyInput.parse(input)
  const env = options.env ?? runtimeEnv()
  const custom = parsed.provider === 'custom' ? parsed : null
  const baseUrl = custom ? await checkBaseUrl(custom.baseUrl, env, options.resolve) : null
  // A preset's own protocols are its endpoints (apiKeyProtocols); the column keeps its first, for older readers.
  const protocol: ApiKeyProtocol = custom ? custom.protocol : apiKeyProtocols({ provider: parsed.provider, protocol: 'anthropic' })[0]
  const customHeaders = custom?.customHeaders && Object.keys(custom.customHeaders).length ? custom.customHeaders : null
  const target = modelsTarget({ provider: parsed.provider, baseUrl, protocol, customHeaders })
  let id: string
  let endpointChanged = false
  if (parsed.replaceId) {
    const existing = (await query.query<{ id: string; provider: ApiKeyProvider; baseUrl: string | null; protocol: ApiKeyProtocol; customHeaders?: unknown }>(
      `SELECT id,provider,"baseUrl",protocol,to_jsonb(model_api_keys)->'customHeaders' AS "customHeaders" FROM model_api_keys WHERE id=$1 AND ${where.column}=$2`, [parsed.replaceId, where.value])).rows[0]
    if (!existing || existing.provider !== parsed.provider) throw new WorkspaceError('apiKeyNotFound')
    id = existing.id
    const prevHeaders = parseCustomHeaders(existing.customHeaders) ?? null
    endpointChanged = existing.provider === 'custom' && (baseUrl !== existing.baseUrl || protocol !== existing.protocol || JSON.stringify(customHeaders) !== JSON.stringify(prevHeaders))
  } else {
    id = randomUUID()
  }
  let sealed: ReturnType<typeof sealSecret>
  try { sealed = sealSecret(parsed.apiKey, keyAad(id, aadOwner(owner)), env) } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    throw error
  }
  const result = await verifyApiKey(target, parsed.apiKey, options.fetch)
  if (!result.ok) throw new WorkspaceError(result.code === 'invalid' ? 'apiKeyInvalid' : 'apiKeyUnverifiable')
  // A custom provider's own list, when given, is what its models are; otherwise what the provider listed.
  const models = custom?.models?.length ? [...new Set(custom.models)] : result.models
  const speedJson = speedModesJson(result.speedModes)
  const initialSettings = speedJson ? JSON.stringify({ autoEnable: true, models: {}, speedModes: result.speedModes }) : null
  // LiteLLM converts Chat Completions to Responses; no native inference probe.
  const responsesApi = true
  const name = parsed.name ?? null
  const personal = 'userId' in owner
  const customHeadersJson = customHeaders ? JSON.stringify(customHeaders) : null
  // The conflict target is the row id; the WHERE keeps a rotation inside the same owner.
  const { rows: [row] } = await query.query<Row>(`INSERT INTO model_api_keys (id,"ownerId","workspaceId","addedBy",provider,name,"baseUrl",protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi","modelSettings","customHeaders")
    VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15::jsonb,$17::jsonb)
    ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,"baseUrl"=EXCLUDED."baseUrl",protocol=EXCLUDED.protocol,ciphertext=EXCLUDED.ciphertext,iv=EXCLUDED.iv,"keyVersion"=EXCLUDED."keyVersion",last4=EXCLUDED.last4,models=EXCLUDED.models,"modelsError"=NULL,"responsesApi"=EXCLUDED."responsesApi","modelSettings"=(${SURGICAL_SPEED_MODES_SQL('$16', 'model_api_keys.')}) - 'catalogueComplete',"customHeaders"=EXCLUDED."customHeaders",daybreak=NULL,"updatedAt"=now()
    WHERE model_api_keys."ownerId" IS NOT DISTINCT FROM EXCLUDED."ownerId" AND model_api_keys."workspaceId" IS NOT DISTINCT FROM EXCLUDED."workspaceId"
    RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
  [id, personal ? owner.userId : null, personal ? null : owner.workspaceId, personal ? null : options.addedBy ?? null, parsed.provider, name, baseUrl, protocol,
    sealed.ciphertext, sealed.iv, sealed.keyVersion, parsed.apiKey.slice(-4), JSON.stringify(models), responsesApi, initialSettings, speedJson, customHeadersJson])
  if (!row) throw new WorkspaceError('apiKeyNotFound')
  if (endpointChanged) await stopRunsUsingApiKeys(query, { keyId: id })
  return view(row)
}

/**
 * Updates a key's label, custom endpoint settings, or secret key in place, for
 * its owner (a person, or a workspace through its admin). Preserves
 * enabled-model flags via surgical JSONB updates. When rotating the key or
 * changing a custom endpoint/protocol, revalidates DNS/SSRF and re-verifies
 * against the provider; changing a custom endpoint/protocol stops the runs on
 * the key so none continues against a target it did not start with.
 */
export async function updateApiKey(query: Query, ownerInput: string | ApiKeyOwner, id: string, input: unknown, options: { env?: Env; fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]> } = {}): Promise<ApiKeyView> {
  z.uuid().parse(id)
  const where = ownedBy(asOwner(ownerInput))
  const parsed = updateApiKeyInput.parse(input)
  const env = options.env ?? runtimeEnv()
  const { rows: [row] } = await query.query<Row>(`SELECT ${COLUMNS},${EXTRA_COLUMNS} FROM model_api_keys WHERE id=$1 AND ${where.column}=$2`, [id, where.value])
  if (!row) throw new WorkspaceError('apiKeyNotFound')
  const isCustom = row.provider === 'custom'
  if (!isCustom && (parsed.baseUrl !== undefined || parsed.protocol !== undefined || parsed.models !== undefined || parsed.customHeaders !== undefined)) {
    throw new WorkspaceError('validationGeneric')
  }
  const nextName = parsed.name === undefined ? row.name : (parsed.name && parsed.name.trim() ? parsed.name.trim() : isCustom ? row.name : null)
  if (isCustom && !nextName) throw new WorkspaceError('validationGeneric')
  const nextProtocol: ApiKeyProtocol = isCustom && parsed.protocol !== undefined ? parsed.protocol : row.protocol
  const prevCustomHeaders = isCustom ? parseCustomHeaders(row.customHeaders) ?? null : null
  const nextCustomHeaders = !isCustom
    ? null
    : parsed.customHeaders === undefined
      ? prevCustomHeaders
      : parsed.customHeaders && Object.keys(parsed.customHeaders).length
        ? parsed.customHeaders
        : null
  const headersChanged = isCustom && JSON.stringify(nextCustomHeaders) !== JSON.stringify(prevCustomHeaders)
  const needsVerify = parsed.apiKey !== undefined || (isCustom && (parsed.baseUrl !== undefined || parsed.protocol !== undefined || headersChanged))
  // Always revalidate a custom endpoint against SSRF/DNS rebinding whenever contacting it or changing baseUrl.
  const nextBaseUrl = isCustom && (parsed.baseUrl !== undefined || needsVerify)
    ? await checkBaseUrl(parsed.baseUrl !== undefined ? parsed.baseUrl : row.baseUrl!, env, options.resolve)
    : row.baseUrl
  const endpointChanged = isCustom && (nextBaseUrl !== row.baseUrl || nextProtocol !== row.protocol || headersChanged)
  let nextModels = row.models
  let nextModelsError = row.modelsError ?? null
  let speedJson: string | null = null
  if (needsVerify) {
    const secretToVerify = parsed.apiKey ?? (await openKey(query, id, env)).apiKey
    const result = await verifyApiKey(modelsTarget({ provider: row.provider, baseUrl: nextBaseUrl, protocol: nextProtocol, customHeaders: nextCustomHeaders }), secretToVerify, options.fetch)
    if (!result.ok) throw new WorkspaceError(result.code === 'invalid' ? 'apiKeyInvalid' : 'apiKeyUnverifiable')
    nextModels = isCustom && parsed.models?.length ? [...new Set(parsed.models)] : (result.models.length || !isCustom ? result.models : row.models)
    nextModelsError = null
    speedJson = speedModesJson(result.speedModes)
  } else if (isCustom && parsed.models !== undefined) {
    nextModels = [...new Set(parsed.models)]
  }
  if (endpointChanged) await stopRunsUsingApiKeys(query, { keyId: id })
  const customHeadersJson = nextCustomHeaders ? JSON.stringify(nextCustomHeaders) : null
  if (parsed.apiKey !== undefined) {
    let sealed: ReturnType<typeof sealSecret>
    try { sealed = sealSecret(parsed.apiKey, keyAad(id, row), env) } catch (error) {
      if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
      throw error
    }
    const { rows: [saved] } = await query.query<Row>(`UPDATE model_api_keys
      SET name=$3,"baseUrl"=$4,protocol=$5,ciphertext=$6,iv=$7,"keyVersion"=$8,last4=$9,models=$10::jsonb,"modelsError"=$11,"modelSettings"=(${SURGICAL_SPEED_MODES_SQL('$12')}) - 'catalogueComplete',"customHeaders"=$13::jsonb,daybreak=NULL,"updatedAt"=now()
      WHERE id=$1 AND ${where.column}=$2 RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
    [id, where.value, nextName, nextBaseUrl, nextProtocol, sealed.ciphertext, sealed.iv, sealed.keyVersion, parsed.apiKey.slice(-4), JSON.stringify(nextModels), nextModelsError, speedJson, customHeadersJson])
    if (!saved) throw new WorkspaceError('apiKeyNotFound')
    return view(saved)
  }
  if (needsVerify) {
    const { rows: [saved] } = await query.query<Row>(`UPDATE model_api_keys
      SET name=$3,"baseUrl"=$4,protocol=$5,models=$6::jsonb,"modelsError"=$7,"modelSettings"=(${SURGICAL_SPEED_MODES_SQL('$8')}) - 'catalogueComplete',"customHeaders"=$9::jsonb,"updatedAt"=now()
      WHERE id=$1 AND ${where.column}=$2 RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
    [id, where.value, nextName, nextBaseUrl, nextProtocol, JSON.stringify(nextModels), nextModelsError, speedJson, customHeadersJson])
    if (!saved) throw new WorkspaceError('apiKeyNotFound')
    return view(saved)
  }
  const { rows: [saved] } = await query.query<Row>(`UPDATE model_api_keys
    SET name=$3,"baseUrl"=$4,protocol=$5,models=$6::jsonb,"modelsError"=$7,"customHeaders"=$8::jsonb,
      "modelSettings"="modelSettings" - 'catalogueComplete',"updatedAt"=now()
    WHERE id=$1 AND ${where.column}=$2 RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
  [id, where.value, nextName, nextBaseUrl, nextProtocol, JSON.stringify(nextModels), nextModelsError, customHeadersJson])
  if (!saved) throw new WorkspaceError('apiKeyNotFound')
  return view(saved)
}

/**
 * 重新获取模型: asks the provider's /models again with the stored key. A good
 * answer replaces the list (a custom provider that lists nothing keeps the
 * models it was added with); a failed one keeps the last list and records why,
 * for the key's row. Only the key's owner refreshes (a workspace's, through its
 * admin); the key is never returned.
 */
export async function refreshApiKeyModels(query: Query, ownerInput: string | ApiKeyOwner, id: string, options: { env?: Env; fetch?: typeof fetch; resolve?: (host: string) => Promise<string[]> } = {}): Promise<ApiKeyView> {
  z.uuid().parse(id)
  const owner = asOwner(ownerInput)
  const where = ownedBy(owner)
  const env = options.env ?? runtimeEnv()
  const { row, apiKey } = await openKey(query, id, env, false, owner)
  // A custom provider's host is checked again on every refetch: its name may now point at a private address (DNS rebinding).
  const reachable = row.provider !== 'custom' || await checkBaseUrl(row.baseUrl!, env, options.resolve).then(() => true, () => false)
  const result: ApiKeyVerifyResult = reachable ? await verifyApiKey(modelsTarget(row), apiKey, options.fetch) : { ok: false, code: 'unavailable' }
  const models = result.ok ? (result.models.length || row.provider !== 'custom' ? result.models : row.models) : row.models
  const responsesApi = result.ok ? true : row.responsesApi
  // An in-flight read is evidence for the exact key row it opened, not a
  // replacement with the same id. Never overwrite a newer observation.
  const speedSql = SURGICAL_SPEED_MODES_SQL('$5')
  const saved = result.ok
    ? await query.query<Row>(`UPDATE model_api_keys SET models=$3::jsonb,"modelsError"=NULL,"responsesApi"=$4,
       "modelSettings"=CASE WHEN $6::boolean
         THEN jsonb_set(COALESCE((${speedSql}), '{"autoEnable":false,"models":{}}'::jsonb), '{catalogueComplete}', 'true'::jsonb)
         ELSE (${speedSql}) - 'catalogueComplete' END, "updatedAt"=now()
       WHERE id=$1 AND ${where.column}=$2 AND xmin::text=$7 RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
      [id, where.value, JSON.stringify(models), responsesApi, speedModesJson(result.speedModes),
        result.catalogueComplete === true && result.models.length > 0, row.catalogueRevision])
    : await query.query<Row>(`UPDATE model_api_keys SET models=$3::jsonb,"modelsError"=$4,"responsesApi"=$5,
       "modelSettings"="modelSettings" - 'catalogueComplete',"updatedAt"=now()
       WHERE id=$1 AND ${where.column}=$2 AND xmin::text=$6 RETURNING ${COLUMNS},${EXTRA_COLUMNS}`,
      [id, where.value, JSON.stringify(models), result.code, responsesApi, row.catalogueRevision])
  if (saved.rows[0]) return view(saved.rows[0])
  // Do not turn a discarded response into a successful refresh or erase a
  // newer observation. The caller can explicitly retry the current row.
  const { rowCount } = await query.query(`SELECT 1 FROM model_api_keys WHERE id=$1 AND ${where.column}=$2`, [id, where.value])
  throw new WorkspaceError(rowCount ? 'apiKeyUnverifiable' : 'apiKeyNotFound')
}

export interface ApiKeyDaybreakRefreshResult {
  access: DaybreakAccess
  failure?: 'invalid' | 'unavailable'
  key: ApiKeyView
}

const DAYBREAK_CYBER_MODEL_PATTERN = /(?:^|\/)gpt-[a-z0-9.-]+-cyber$/i
const DAYBREAK_REPORTED_GPT_PATTERN = /^gpt-[5-9](?:\.\d+)?(?:-[a-z0-9.-]+)?$/i
const DAYBREAK_NON_CHAT_SUFFIX = /(?:audio|realtime|image|tts|transcribe|search|embedding|moderation|instruct)/i

const DAYBREAK_DENIED_AVAILABILITIES = new Set(['unavailable', 'enrollment_required', 'unavailable_for_model'])

function extractCatalogueDaybreakTiers(item: unknown, id: string): { tiers: DaybreakTier[]; explicit: boolean; denied: boolean } {
  const tiers = new Set<DaybreakTier>()
  let explicit = false
  if (item && typeof item === 'object') {
    const raw = (item as { available_access_programs?: unknown }).available_access_programs
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      explicit = true
      const programs = raw as { cyber?: unknown; daybreak_availability?: unknown }
      if (typeof programs.daybreak_availability === 'string' && DAYBREAK_DENIED_AVAILABILITIES.has(programs.daybreak_availability)) {
        return { tiers: [], explicit: true, denied: true }
      }
      if (Array.isArray(programs.cyber)) {
        for (const entry of programs.cyber) {
          if (entry === 'daybreak_blue') tiers.add('blue')
          else if (entry === 'daybreak_red') tiers.add('red')
        }
      }
    }
  }
  if (!explicit && DAYBREAK_CYBER_MODEL_PATTERN.test(id)) tiers.add('red')
  return { tiers: DAYBREAK_TIERS.filter(tier => tiers.has(tier)), explicit, denied: false }
}

/**
 * Checks an owned OpenAI API key's Trusted Access for Cyber (Daybreak) grants
 * and persists the verified `DaybreakAccess` metadata on `model_api_keys.daybreak`
 * (#3315, matching Capy's per-credential Daybreak refresh).
 * Never logs or exposes the API key; non-OpenAI keys always have no Daybreak access.
 */
export async function refreshApiKeyDaybreak(
  query: Query,
  ownerId: string,
  id: string,
  options: { env?: Env; fetch?: typeof fetch; probeResponses?: boolean; probeModels?: readonly string[]; now?: Date } = {},
): Promise<ApiKeyDaybreakRefreshResult> {
  z.uuid().parse(id)
  const { rowCount } = await query.query('SELECT 1 FROM model_api_keys WHERE id=$1 AND "ownerId"=$2', [id, ownerId])
  if (!rowCount) throw new WorkspaceError('apiKeyNotFound')
  const env = options.env ?? runtimeEnv()
  const now = options.now ?? new Date()
  const fetchImpl = options.fetch ?? fetch
  const { row, apiKey } = await openKey(query, id, env)
  const priorAccess = parseDaybreakAccess(row.daybreak) ?? { granted: [] }
  if (row.provider !== 'openai') {
    const access: DaybreakAccess = { granted: [], checkedAt: now.toISOString() }
    return { access, key: view(row) }
  }
  const preset = API_KEY_PRESET_ENDPOINTS.openai
  const headers = { authorization: `Bearer ${apiKey}`, accept: 'application/json' }
  let modelsBody: { data?: unknown }
  try {
    const response = await fetchImpl(preset.modelsUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000), cache: 'no-store' })
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {})
      return { access: priorAccess, failure: 'invalid', key: view(row) }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return { access: priorAccess, failure: 'unavailable', key: view(row) }
    }
    const text = await response.text()
    if (text.length > MAX_BODY) return { access: priorAccess, failure: 'unavailable', key: view(row) }
    modelsBody = JSON.parse(text) as { data?: unknown }
    if (!Array.isArray(modelsBody.data)) return { access: priorAccess, failure: 'unavailable', key: view(row) }
  } catch {
    return { access: priorAccess, failure: 'unavailable', key: view(row) }
  }

  const blue = new Set<string>()
  const red = new Set<string>()
  const listedIds = new Set<string>()
  const explicitModels = new Set<string>()
  for (const item of modelsBody.data) {
    const rawId = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined
    if (typeof rawId !== 'string' || !modelId.safeParse(rawId).success) continue
    const trimmed = rawId.trim()
    listedIds.add(trimmed)
    const extracted = extractCatalogueDaybreakTiers(item, trimmed)
    if (extracted.explicit) explicitModels.add(trimmed)
    if (extracted.denied) {
      blue.delete(trimmed)
      red.delete(trimmed)
      continue
    }
    if (extracted.tiers.includes('blue')) blue.add(trimmed)
    if (extracted.tiers.includes('red')) red.add(trimmed)
  }

  // For listed candidate models where OpenAI /v1/models omitted `available_access_programs`,
  // run bounded Responses capability checks for blue and red tiers.
  if (options.probeResponses !== false) {
    const responsesUrl = preset.chatBaseUrl.replace(/\/+$/, '') + '/responses'
    const reportedCandidates = [...listedIds].filter(model =>
      !explicitModels.has(model) && DAYBREAK_REPORTED_GPT_PATTERN.test(model) && !DAYBREAK_NON_CHAT_SUFFIX.test(model))
    const candidates = (options.probeModels?.length
      ? options.probeModels.filter(model => listedIds.has(model) && !explicitModels.has(model))
      : reportedCandidates).slice(0, 8)
    for (const model of candidates) {
      for (const tier of DAYBREAK_TIERS) {
        try {
          const response = await fetchImpl(responsesUrl, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              input: '',
              max_output_tokens: 16,
              store: false,
              access_programs: { cyber: cyberAccessProgram(tier) },
            }),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
            cache: 'no-store',
          })
          void response.body?.cancel().catch(() => {})
          if (response.status === 401) return { access: priorAccess, failure: 'invalid', key: view(row) }
          if (response.ok) {
            if (tier === 'blue') blue.add(model)
            else red.add(model)
          } else if (response.status >= 500 || response.status === 429) {
            return { access: priorAccess, failure: 'unavailable', key: view(row) }
          }
        } catch {
          return { access: priorAccess, failure: 'unavailable', key: view(row) }
        }
      }
    }
  }

  const grants: { tier: DaybreakTier; granted: string[] }[] = []
  if (blue.size) grants.push({ tier: 'blue', granted: [...blue] })
  if (red.size) grants.push({ tier: 'red', granted: [...red] })
  const tiers = grants.map(grant => grant.tier)
  const granted = [...new Set([...blue, ...red])]
  const access: DaybreakAccess = {
    granted,
    ...(tiers.length ? { tiers } : {}),
    ...(grants.length ? { grants } : {}),
    checkedAt: now.toISOString(),
  }
  // Fence the write to the exact sealed credential read before provider IO so a concurrent
  // key rotation can never be overwritten with stale grants from the previous key.
  const { rows: [saved] } = await query.query<Row>(
    `UPDATE model_api_keys SET daybreak=$3::jsonb,"updatedAt"=now()
     WHERE id=$1 AND "ownerId"=$2 AND ciphertext=$4 AND iv=$5 AND "keyVersion"=$6
     RETURNING ${COLUMNS},to_jsonb(model_api_keys)->'daybreak' AS daybreak`,
    [id, ownerId, JSON.stringify(access), row.ciphertext, row.iv, row.keyVersion],
  )
  if (!saved) {
    const { rows: [current] } = await query.query<Row>(
      `SELECT ${COLUMNS},to_jsonb(model_api_keys)->'daybreak' AS daybreak FROM model_api_keys WHERE id=$1 AND "ownerId"=$2`,
      [id, ownerId],
    )
    if (!current) throw new WorkspaceError('apiKeyNotFound')
    return { access: parseDaybreakAccess(current.daybreak) ?? { granted: [] }, key: view(current) }
  }
  return { access, key: view(saved) }
}

/** The owner removes their key (a workspace's, through its admin). Runs on it stop first. */
export async function removeApiKey(query: Query, ownerInput: string | ApiKeyOwner, id: string): Promise<{ removed: boolean }> {
  z.uuid().parse(id)
  const where = ownedBy(asOwner(ownerInput))
  const { rowCount: owned } = await query.query(`SELECT 1 FROM model_api_keys WHERE id=$1 AND ${where.column}=$2`, [id, where.value])
  if (!owned) return { removed: false }
  // Runs handed this key stop first; the key is gone for them too.
  await stopRunsUsingApiKeys(query, { keyId: id })
  const { rowCount } = await query.query(`DELETE FROM model_api_keys WHERE id=$1 AND ${where.column}=$2`, [id, where.value])
  return { removed: Boolean(rowCount) }
}

/** Which owner a key id has, for an action that names a key by id alone. Never the key. */
export async function apiKeyOwnerOf(query: Query, id: string): Promise<{ ownerId: string | null; workspaceId: string | null } | null> {
  if (!z.uuid().safeParse(id).success) return null
  const { rows: [row] } = await query.query<{ ownerId: string | null; workspaceId: string | null }>('SELECT "ownerId","workspaceId"::text AS "workspaceId" FROM model_api_keys WHERE id=$1', [id])
  return row ?? null
}

/** 订阅额度用完后，自动改用 API Key. On unless the person turned it off. */
export async function apiKeyPreferences(query: Query, ownerId: string) {
  const { rows: [row] } = await query.query<{ apiKeyAfterQuota: boolean; apiKeyWebSearch?: boolean }>(
    `SELECT "apiKeyAfterQuota", ${jsonbFlagIsTrueSql('to_jsonb("user")', 'apiKeyWebSearch')} AS "apiKeyWebSearch" FROM "user" WHERE id=$1`, [ownerId],
  )
  return { apiKeyAfterQuota: row?.apiKeyAfterQuota ?? true, apiKeyWebSearch: row?.apiKeyWebSearch === true }
}

export async function setApiKeyWebSearch(query: Query, ownerId: string, on: boolean) {
  await query.query('UPDATE "user" SET "apiKeyWebSearch"=$2 WHERE id=$1', [ownerId, z.boolean().parse(on)])
}

export async function apiKeyAfterQuota(query: Query, ownerId: string): Promise<boolean> {
  const { rows: [row] } = await query.query<{ apiKeyAfterQuota: boolean }>('SELECT "apiKeyAfterQuota" FROM "user" WHERE id=$1', [ownerId])
  return row?.apiKeyAfterQuota ?? true
}
export async function setApiKeyAfterQuota(query: Query, ownerId: string, on: boolean) {
  await query.query('UPDATE "user" SET "apiKeyAfterQuota"=$2 WHERE id=$1', [ownerId, z.boolean().parse(on)])
}

/** A key a person's runs may use in a workspace, as the model picker lists it. */
export interface UsableApiKey extends ApiKeyView {
  /** The person's id for their own key; the workspace's id for a workspace key. */
  ownerId: string
  /** The person's own key. */
  mine: boolean
  /** The workspace's own key (工作区连接), usable by every member there. Optional so older fixtures still type-check. */
  workspace?: boolean
  /** Server-discovered speed modes per model id (from the provider's /models capability response). */
  modelSpeedModes?: Record<string, readonly ModelSpeedMode[]>
}

async function workspaceKeyRows(query: Query, userId: string, workspaceId: string, selectedKeyId?: string) {
  const found = (await query.query<Row>(`SELECT ${COLUMNS},to_jsonb(model_api_keys)->'modelSettings' AS "modelSettings",${EXTRA_COLUMNS} FROM model_api_keys
    WHERE ("ownerId"=$1 OR "workspaceId"=$2::uuid)${selectedKeyId ? ' AND id=$3' : ''} ORDER BY ("ownerId" IS NULL),"createdAt",id`,
  [userId, uuidOrNull(workspaceId), ...(selectedKeyId ? [selectedKeyId] : [])])).rows
  // A person's own key still needs the workspace policy. Reuse this scope for catalogue evidence.
  const ownAllowed = !found.some(row => row.ownerId === userId) || await memberKeysAllowed(query, workspaceId)
  return ownAllowed ? found : found.filter(row => row.ownerId !== userId)
}

/** Reported offers and the person's enabled selection are distinct. A
 * newly reported (not yet enabled) alternative still proves a healthy
 * catalogue, while a failed refresh preserves data but cannot prove absence. */
export async function apiKeyCatalogueOmissions(query: Query, userId: string, workspaceId: string,
  wanted: { harnesses: readonly ApiKeyHarness[]; model: string }, selectedKeyId?: string) {
  return (await workspaceKeyRows(query, userId, workspaceId, selectedKeyId))
    .filter(row => gatewayKeyHarnesses(row).some(harness => wanted.harnesses.includes(harness)) &&
      (selectedKeyId || canObserveModelRouteOffer(wanted.model, row.provider, row.models)))
    .map(row => row.modelsError === null && row.modelSettings?.catalogueComplete === true &&
      !row.models.some(model => matchesModelRouteOffer(wanted.model, row.provider, model)))
}

/**
 * The API keys a person's runs may use in a workspace, in the order of
 * orchestration.md § 2 (like Capy, a person's own keys come first, then the
 * workspace's): the person's own keys, while the team admin switch 团队权限 ›
 * 订阅与 API Key is on, then the workspace's own keys. Never another member's
 * personal key (decision 2026-11-27-1740). The model picker's 「API Key」 group
 * reads this.
 */
export async function usableApiKeys(query: Query, userId: string, workspaceId: string, selectedKeyId?: string): Promise<UsableApiKey[]> {
  const rows = await workspaceKeyRows(query, userId, workspaceId, selectedKeyId)
  return rows.map(row => {
    const modelSpeedModes = parseStoredSpeedModes(row.modelSettings)
    const mine = row.ownerId === userId
    return {
      ...view(row), ownerId: mine ? userId : row.workspaceId!, mine, workspace: !mine,
      models: row.models.filter(id => modelEnabled(row.modelSettings, id)),
      ...(modelSpeedModes ? { modelSpeedModes } : {}),
    }
  })
}

async function openKey(query: Query, keyId: string, env: Env, forRun = false, refreshOwner?: ApiKeyOwner) {
  const refreshing = refreshOwner && ownedBy(refreshOwner)
  const columns = `${COLUMNS},to_jsonb(model_api_keys)->'modelSettings' AS "modelSettings",${EXTRA_COLUMNS},ciphertext,iv,"keyVersion",xmin::text AS "catalogueRevision"`
  // Retire older evidence when the authorized read starts, leaving positive
  // offers and health unchanged. The exact row opened is what the CAS tests.
  const { rows: [row] } = await query.query<Row & { ciphertext: string; iv: string; keyVersion: number; catalogueRevision: string }>(
    refreshing
      ? `UPDATE model_api_keys SET "modelSettings"="modelSettings"-'catalogueComplete' WHERE id=$1 AND ${refreshing.column}=$2 RETURNING ${columns}`
      : `SELECT ${columns} FROM model_api_keys WHERE id=$1`, refreshing ? [keyId, refreshing.value] : [keyId])
  if (!row) throw new WorkspaceError('apiKeyNotFound')
  if (forRun && row.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
  try { return { row, apiKey: openSecret(row, keyAad(row.id, row), env) } } catch (error) {
    if (error instanceof SecretsKeyMissingError) throw new WorkspaceError('secretsUnavailable', { cause: error })
    console.error(`[model-api-keys] open_failed id=${row.id}`)
    throw new WorkspaceError('apiKeyNotFound', { cause: error })
  }
}

/**
 * A key opened for one request of the Mikka model gateway (decision
 * 2026-11-15-2000): the run that may use it was checked at claim
 * (`validateRunApiKey`) and is checked again by its gateway token.
 */
export async function openGatewayApiKey(query: Query, keyId: string, env: Env = runtimeEnv()) {
  z.uuid().parse(keyId)
  const { row, apiKey } = await openKey(query, keyId, env, true)
  const customHeaders = row.provider === 'custom' ? parseCustomHeaders(row.customHeaders) : undefined
  return { key: view(row), apiKey, features: parseGatewayFeatures(row.features), ...(customHeaders ? { customHeaders } : {}) }
}

/** The owner turns request features off for a provider that rejects them (decision 2026-11-15-2000). */
export async function setApiKeyFeatures(query: Query, ownerInput: string | ApiKeyOwner, id: string, features: GatewayFeatures): Promise<void> {
  z.uuid().parse(id)
  const where = ownedBy(asOwner(ownerInput))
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
  const key = (await usableApiKeys(query, scope.ownerId, scope.workspaceId)).find(item => item.id === keyId)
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

/**
 * The key and chat endpoint for one model call of a bot chat frozen on it.
 * Checked on every call, so a deleted key, or leaving the workspace whose key it
 * is, stops the chat instead of switching (§ 2). Throws WorkspaceError('apiKeyNotFound').
 */
export async function openApiKeyForChat(query: Query, userId: string, workspaceId: string, keyId: string, env: Env = runtimeEnv()): Promise<{ apiKey: string; baseUrl: string; keyOwnerId: string; provider: ApiKeyProvider; protocol: ApiKeyProtocol; customHeaders?: Record<string, string>; modelSpeedModes?: Record<string, readonly ModelSpeedMode[]>; daybreak?: DaybreakAccess }> {
  await assertOrganizationModelProvider(workspaceId, 'api-key')
  z.uuid().parse(keyId)
  const [usable] = await usableApiKeys(query, userId, workspaceId, keyId)
  const baseUrl = usable && apiKeyChatBaseUrl(usable)
  if (!usable || !baseUrl) throw new WorkspaceError('apiKeyNotFound')
  // A workspace's key serves its active members only.
  if (usable.workspace && !await executionMembersActive(workspaceId, [userId])) throw new WorkspaceError('apiKeyNotFound')
  const { row, apiKey } = await openKey(query, keyId, env, true)
  const modelSpeedModes = parseStoredSpeedModes(row.modelSettings)
  const daybreak = parseDaybreakAccess(row.daybreak)
  const customHeaders = row.provider === 'custom' ? parseCustomHeaders(row.customHeaders) : undefined
  return { apiKey, baseUrl, keyOwnerId: row.ownerId ?? row.workspaceId!, provider: row.provider, protocol: row.protocol, ...(customHeaders ? { customHeaders } : {}), ...(modelSpeedModes ? { modelSpeedModes } : {}), ...(daybreak ? { daybreak } : {}) }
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
  const { rows: [state] } = await query.query<{ modelsError: ApiKeyView['modelsError'] }>(`SELECT to_jsonb(k)->>'modelsError' AS "modelsError" FROM model_api_keys k WHERE id=$1`, [keyId])
  if (state?.modelsError === 'invalid') throw new WorkspaceError('apiKeyInvalid')
  // Recorded so removing the key stops this run (stopRunsUsingApiKeys).
  await query.query(`INSERT INTO model_api_key_runs ("runId","keyId","workspaceId") VALUES ($1,$2,$3)
    ON CONFLICT ("runId") DO UPDATE SET "keyId"=EXCLUDED."keyId","workspaceId"=EXCLUDED."workspaceId"`, [runId, keyId, run.workspaceId])
  return { ownerId: own ? run.userId : key.workspaceId!, workspaceId: run.workspaceId }
}
