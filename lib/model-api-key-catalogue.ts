import 'server-only'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { boundedJson } from '@mikka/protocol/bounded-json'
import { runtimeEnv } from './env/server'
import { isPrivateAddress } from './private-address'
import { isLoopbackHost } from './loopback'
import {
  API_KEY_PRESET_ENDPOINTS, MAX_MODELS, customModelsUrl, detectProtocolInput, modelId,
  parseCustomHeaders, testApiKeyInput, type ApiKeyProtocol, type ApiKeyView,
} from './model-api-key-providers'
import { modelEnabled, type ModelSettings } from './enabled-models-policy'
import { parseGatewayFeatures } from './model-gateway/features'
import { cyberAccessProgram, DAYBREAK_TIERS, parseDaybreakAccess, type DaybreakAccess } from './model-capabilities'
import { extractProviderSpeedModes, type ModelSpeedMode } from './model-routing'
import { modelDetails } from './model-catalog'
import { WorkspaceError } from './workspace-error'

export interface ProviderOptions {
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  resolve?: (host: string) => Promise<string[]>
}

// Explicit projection also applies when the query returned a sealed row.
// A key or its owner must never reach a settings response by spreading the row.
export type KeyMetadata = Omit<ApiKeyView, 'features' | 'customHeaders' | 'daybreak'> & {
  ownerId: string | null
  workspaceId: string | null
  modelSettings: ModelSettings | null
  features: unknown
  customHeaders: unknown
  daybreak: unknown
}

export function keyView(row: KeyMetadata): ApiKeyView {
  const { id, provider, name, baseUrl, protocol, last4, models, modelsError, responsesApi } = row
  const daybreak = parseDaybreakAccess(row.daybreak)
  const customHeaders = provider === 'custom' ? parseCustomHeaders(row.customHeaders) : undefined
  return {
    id, provider, name, baseUrl, protocol, last4, models, modelsError, responsesApi,
    ...(row.features ? { features: parseGatewayFeatures(row.features) } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    ...(daybreak ? { daybreak } : {}),
  }
}

// Both views read the exact credential's last provider response.
export function usableKey(row: KeyMetadata) {
  const { speedModes, modelInfo } = row.modelsError ? {} : row.modelSettings ?? {}
  const mine = row.ownerId !== null
  return {
    ...keyView(row), ownerId: row.ownerId ?? row.workspaceId!, mine, workspace: !mine,
    models: row.models.filter(id => modelEnabled(row.modelSettings, id)),
    ...(speedModes ? { modelSpeedModes: speedModes } : {}),
    ...(modelInfo ? { modelInfo } : {}),
  }
}

type Failure = { ok: false; code: 'invalid' | 'unavailable' }
type Target = Pick<ApiKeyView, 'provider' | 'baseUrl' | 'protocol' | 'customHeaders'>
const unavailable = { ok: false, code: 'unavailable' } as const
const defaultResolve = (host: string) => lookup(host, { all: true }).then(rows => rows.map(row => row.address))

/** Check every DNS result before contacting a custom provider. Only the local
 * browser fixture can use loopback HTTP, and never on Vercel. */
export async function checkBaseUrl(raw: string, { env = runtimeEnv(), resolve = defaultResolve }: ProviderOptions) {
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.search || url.hash) throw new WorkspaceError('apiKeyBaseUrlInvalid')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const base = url.href.replace(/\/+$/, '')
  if (env.MIKKA_MODEL_KEY_LOOPBACK === '1' && !env.VERCEL && !env.VERCEL_ENV
    && url.protocol === 'http:' && isLoopbackHost(host)) return base
  if (url.protocol !== 'https:') throw new WorkspaceError('apiKeyBaseUrlInvalid')
  let addresses: string[]
  try { addresses = isIP(host) ? [host] : await resolve(host) }
  catch (error) { throw new WorkspaceError('apiKeyBaseUrlInvalid', { cause: error }) }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new WorkspaceError('apiKeyBaseUrlInvalid')
  return base
}

function* modelEntries(items: unknown[], gemini: boolean) {
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const raw = gemini ? entry.name : entry.id
    if (typeof raw !== 'string') continue
    const parsed = modelId.safeParse(gemini ? raw.trim().replace(/^models\//, '') : raw)
    if (parsed.success) yield { id: parsed.data, entry }
  }
}

/** A preset uses its configured discovery endpoint, independent of the stored
 * protocol. Apply protocol auth last so provider headers cannot override it. */
async function catalogue(target: Target, apiKey: string, fetchImpl: typeof fetch) {
  const { modelsUrl, modelsAuth } = target.provider === 'custom'
    ? { modelsUrl: customModelsUrl(target.baseUrl!, target.protocol), modelsAuth: target.protocol }
    : API_KEY_PRESET_ENDPOINTS[target.provider]
  const auth: Record<string, string> = modelsAuth === 'anthropic'
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : modelsAuth === 'gemini' ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }
  const headers = { ...parseCustomHeaders(target.customHeaders), ...auth, accept: 'application/json' }
  // Stop even unbounded error responses as soon as the status is known.
  const controller = new AbortController()
  let raw: unknown
  try {
    const response = await fetchImpl(modelsUrl, {
      headers, redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    })
    if (response.status === 401 || response.status === 403) return { ok: false, code: 'invalid' } as const
    if (!response.ok) return unavailable
    raw = await boundedJson(response, 2 * 1024 * 1024)
  } catch {
    return unavailable
  } finally {
    controller.abort()
  }
  const body = raw as { data?: unknown; models?: unknown } | null
  const gemini = modelsAuth === 'gemini'
  const items = gemini ? body?.models : body?.data
  if (!Array.isArray(items)) return unavailable
  return { ok: true, entries: modelEntries(items, gemini), gemini } as const
}

export type ApiKeyVerifyResult =
  | { ok: true; models: string[]; evidence?: Pick<ModelSettings, 'speedModes' | 'modelInfo'> }
  | Failure

/** Adding, testing, rotating and refreshing keys only read the provider's model list. */
export async function verifyApiKey(target: Target, apiKey: string, fetchImpl = fetch): Promise<ApiKeyVerifyResult> {
  const result = await catalogue(target, apiKey, fetchImpl)
  if (!result.ok) return result
  const models = new Set<string>()
  const speedModes: Record<string, readonly ModelSpeedMode[]> = Object.create(null)
  const modelInfo: Record<string, ReturnType<typeof modelDetails>> = Object.create(null)
  for (const { id, entry } of result.entries) {
    if (models.has(id)) continue
    models.add(id)
    const advertised = result.gemini ? undefined : extractProviderSpeedModes(entry)
    if (advertised !== undefined) speedModes[id] = advertised
    const info = modelDetails(entry)
    if (info.name || info.contextWindow || info.pricing || info.reasoning.length || info.webSearch || info.pro) modelInfo[id] = info
    if (models.size === MAX_MODELS) break
  }
  const evidence = Object.keys(speedModes).length || Object.keys(modelInfo).length ? { speedModes, modelInfo } : undefined
  return { ok: true, models: [...models], ...(evidence ? { evidence } : {}) }
}

export function verifiedModels(result: ApiKeyVerifyResult) {
  if (!result.ok) throw new WorkspaceError(result.code === 'invalid' ? 'apiKeyInvalid' : 'apiKeyUnverifiable')
  return result
}

export async function testApiKeyConnection(input: unknown) {
  const parsed = testApiKeyInput.parse(input)
  const target: Target = parsed.provider === 'custom'
    ? { ...parsed, baseUrl: await checkBaseUrl(parsed.baseUrl, {}) }
    : { provider: parsed.provider, protocol: API_KEY_PRESET_ENDPOINTS[parsed.provider].modelsAuth, baseUrl: null }
  const { models } = verifiedModels(await verifyApiKey(target, parsed.apiKey))
  return { ok: true, models } as const
}

const DETECT_CANDIDATES: readonly ApiKeyProtocol[] = ['openai', 'anthropic', 'gemini']

/** Probe only read-only model lists, returning protocol names and models, never headers. */
export async function detectApiKeyProtocol(input: unknown, options: ProviderOptions = {}) {
  const parsed = detectProtocolInput.safeParse(input)
  if (!parsed.success) throw new WorkspaceError('validationGeneric')
  const { apiKey, customHeaders } = parsed.data
  const baseUrl = await checkBaseUrl(parsed.data.baseUrl, options)
  const probes = await Promise.all(DETECT_CANDIDATES.map(async protocol => ({
    protocol,
    result: await verifyApiKey({ provider: 'custom', baseUrl, protocol, customHeaders }, apiKey, options.fetch),
  })))
  const matches = probes.flatMap(({ result, protocol }) => result.ok ? [{ protocol, models: result.models }] : [])
  if (!matches.length) {
    const invalid = probes.some(({ result }) => !result.ok && result.code === 'invalid')
    throw new WorkspaceError(invalid ? 'apiKeyInvalid' : 'apiKeyUnverifiable')
  }
  const nonEmpty = matches.filter(match => match.models.length)
  const pool = nonEmpty.length ? nonEmpty : matches
  const path = new URL(baseUrl).pathname
  const hint = path.endsWith('/anthropic') ? 'anthropic' : path.endsWith('/v1beta') ? 'gemini' : undefined
  const winner = pool.find(match => match.protocol === hint) ?? pool[0]
  return { ...winner, ...(matches.length > 1 ? { candidates: matches.map(match => match.protocol) } : {}) }
}

const DENIED = new Set(['unavailable', 'enrollment_required', 'unavailable_for_model'])

/** Only the key's catalogue can grant Daybreak. A denial covers every entry for that model. */
export async function discoverDaybreak(apiKey: string, now: Date, fetchImpl = fetch): Promise<DaybreakAccess | Failure> {
  const result = await catalogue({ provider: 'openai', baseUrl: null, protocol: 'openai' }, apiKey, fetchImpl)
  if (!result.ok) return result
  const grants = { blue: new Set<string>(), red: new Set<string>() }
  const deniedModels = new Set<string>()
  for (const { id, entry } of result.entries) {
    const raw = entry.available_access_programs
    if (deniedModels.has(id) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const { cyber, daybreak_availability } = raw as Record<string, unknown>
    if (typeof daybreak_availability === 'string' && DENIED.has(daybreak_availability)) {
      deniedModels.add(id)
      for (const tier of DAYBREAK_TIERS) grants[tier].delete(id)
    } else if (Array.isArray(cyber)) {
      for (const tier of DAYBREAK_TIERS) if (cyber.includes(cyberAccessProgram(tier))) grants[tier].add(id)
    }
  }
  const tiers = DAYBREAK_TIERS.filter(tier => grants[tier].size)
  return {
    granted: [...new Set([...grants.blue, ...grants.red])],
    ...(tiers.length ? { tiers, grants: tiers.map(tier => ({ tier, granted: [...grants[tier]] })) } : {}),
    checkedAt: now.toISOString(),
  }
}
