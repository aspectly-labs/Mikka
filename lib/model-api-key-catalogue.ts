import 'server-only'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { boundedJson } from '@mikka/protocol/bounded-json'
import { runtimeEnv } from './env/server'
import { isPrivateAddress } from './link-preview-parse'
import { isLoopbackHost } from './loopback'
import {
  API_KEY_PRESET_ENDPOINTS, MAX_MODELS, customModelsUrl, detectProtocolInput, modelId,
  parseCustomHeaders, testApiKeyInput, type ApiKeyProtocol, type ApiKeyView,
} from './model-api-key-providers'
import { modelEnabled, type ModelSettings } from './enabled-models-policy'
import { parseGatewayFeatures } from './model-gateway/features'
import { cyberAccessProgram, DAYBREAK_TIERS, parseDaybreakAccess, type DaybreakAccess, type DaybreakTier } from './model-capabilities'
import { extractProviderSpeedModes, type ModelSpeedMode } from './model-routing'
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

function parseStoredSpeedModes(settings: ModelSettings | null): Record<string, readonly ModelSpeedMode[]> | undefined {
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

/** Apply the same enabled-model and speed evidence to picker and member views.
 * A workspace key names its workspace, never the admin who added it. */
export function usableKey(row: KeyMetadata) {
  const modelSpeedModes = parseStoredSpeedModes(row.modelSettings)
  const mine = row.ownerId !== null
  return {
    ...keyView(row), ownerId: row.ownerId ?? row.workspaceId!, mine, workspace: !mine,
    models: row.models.filter(id => modelEnabled(row.modelSettings, id)),
    ...(modelSpeedModes ? { modelSpeedModes } : {}),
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

/** Providers may stream an unbounded error body. Stop the request as soon as
 * we have the status (or the bounded catalogue) without following redirects. */
async function providerRequest(
  url: string, headers: Record<string, string>, fetchImpl: typeof fetch,
  probe?: { model: string; tier: DaybreakTier },
) {
  const controller = new AbortController()
  try {
    const response = await fetchImpl(url, {
      headers, redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      ...(probe && {
        method: 'POST',
        body: JSON.stringify({
          model: probe.model, input: '', max_output_tokens: 16, store: false,
          access_programs: { cyber: cyberAccessProgram(probe.tier) },
        }),
      }),
    })
    if (response.status === 401 || (!probe && response.status === 403)) return { ok: false, code: 'invalid' } as const
    if (response.status === 429 || response.status >= 500) return unavailable
    if (probe) return { ok: true, granted: response.ok } as const
    if (!response.ok) return unavailable
    const body = await boundedJson(response, 2 * 1024 * 1024)
    return { ok: true, body } as const
  } catch {
    return unavailable
  } finally {
    controller.abort()
  }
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
  const result = await providerRequest(modelsUrl, headers, fetchImpl)
  if (!result.ok) return result
  const body = result.body as { data?: unknown; models?: unknown } | null
  const gemini = modelsAuth === 'gemini'
  const items = gemini ? body?.models : body?.data
  if (!Array.isArray(items)) return unavailable
  return { ok: true, entries: modelEntries(items, gemini), headers, gemini } as const
}

export type ApiKeyVerifyResult =
  | { ok: true; models: string[]; speedModes?: Record<string, readonly ModelSpeedMode[]> }
  | Failure

/** Adding, testing, rotating and refreshing keys only read the provider's model list. */
export async function verifyApiKey(target: Target, apiKey: string, fetchImpl = fetch): Promise<ApiKeyVerifyResult> {
  const result = await catalogue(target, apiKey, fetchImpl)
  if (!result.ok) return result
  const models = new Set<string>()
  const speedModes: Record<string, readonly ModelSpeedMode[]> = {}
  for (const { id, entry } of result.entries) {
    if (models.has(id)) continue
    models.add(id)
    const advertised = result.gemini ? undefined : extractProviderSpeedModes(entry)
    if (advertised !== undefined) speedModes[id] = advertised
    if (models.size === MAX_MODELS) break
  }
  return { ok: true, models: [...models], ...(Object.keys(speedModes).length ? { speedModes } : {}) }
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
const CHAT_MODEL = /^gpt-[5-9](?:\.\d+)?(?:-[a-z0-9.-]+)?$/i
const NON_CHAT = /(?:audio|realtime|image|tts|transcribe|search|embedding|moderation|instruct)/i

/** Only the owner's explicit Daybreak refresh can issue Responses probes.
 * Catalogue declarations, including denials, take precedence over probing. */
export async function discoverDaybreak(apiKey: string, now: Date, fetchImpl = fetch): Promise<DaybreakAccess | Failure> {
  const result = await catalogue({ provider: 'openai', baseUrl: null, protocol: 'openai' }, apiKey, fetchImpl)
  if (!result.ok) return result
  const grants = { blue: new Set<string>(), red: new Set<string>() }
  const explicit = new Set<string>()
  const candidates = new Set<string>()
  for (const { id, entry } of result.entries) {
    const raw = entry.available_access_programs
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (/(?:^|\/)gpt-[a-z0-9.-]+-cyber$/i.test(id)) grants.red.add(id)
      if (CHAT_MODEL.test(id) && !NON_CHAT.test(id)) candidates.add(id)
      continue
    }
    explicit.add(id)
    const { cyber, daybreak_availability } = raw as Record<string, unknown>
    if (typeof daybreak_availability === 'string' && DENIED.has(daybreak_availability)) {
      grants.blue.delete(id)
      grants.red.delete(id)
      continue
    }
    if (Array.isArray(cyber)) {
      for (const tier of DAYBREAK_TIERS) if (cyber.includes(cyberAccessProgram(tier))) grants[tier].add(id)
    }
  }
  const url = API_KEY_PRESET_ENDPOINTS.openai.chatBaseUrl.replace(/\/+$/, '') + '/responses'
  const headers = { ...result.headers, 'content-type': 'application/json' }
  for (const model of [...candidates].filter(id => !explicit.has(id)).slice(0, 8)) {
    for (const tier of DAYBREAK_TIERS) {
      const probe = await providerRequest(url, headers, fetchImpl, { model, tier })
      if (!probe.ok) return probe
      if (probe.granted) grants[tier].add(model)
    }
  }
  const tiers = DAYBREAK_TIERS.filter(tier => grants[tier].size)
  return {
    granted: [...new Set([...grants.blue, ...grants.red])],
    ...(tiers.length ? { tiers, grants: tiers.map(tier => ({ tier, granted: [...grants[tier]] })) } : {}),
    checkedAt: now.toISOString(),
  }
}
