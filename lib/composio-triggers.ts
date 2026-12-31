import { isDeepStrictEqual } from 'node:util'
import {
  isComposioToolkitSlug,
  toConnectedAccountView,
  withAccountRecords,
  type ComposioAccountRecord,
  type ComposioListedAccount,
} from './composio-accounts'
import { listComposioPages } from './composio-pagination'
import { resolveComposioTriggerAccount, type ActiveComposioAccount } from './schedules/composio-events'
import { ScheduleError, type ComposioEventTrigger } from './schedules/contract'

export type ComposioTriggerTypeView = {
  slug: string
  name: string
  description: string
  toolkit: { slug: string; name: string; logo: string }
  config: Record<string, unknown>
  requiresConfig: boolean
}

type TriggerListActiveItem = {
  connectedAccountId: string
  disabledAt: string | null
  triggerConfig: Record<string, unknown>
  triggerName: string
}

type TriggerTypeItem = {
  slug: string
  name: string
  description: string
  toolkit: { slug: string; name: string; logo: string }
  config: Record<string, unknown>
}

export type ComposioAccountsClient = {
  connectedAccounts: {
    list: (query: { userIds: string[]; cursor?: string }) => Promise<{ items: ComposioListedAccount[]; nextCursor?: string | null }>
  }
}

export type ComposioTriggersClient = {
  triggers: {
    listActive: (
      query: { connectedAccountIds: string[]; triggerNames: string[]; showDisabled: boolean; cursor?: string },
      options?: { signal?: AbortSignal },
    ) => Promise<{ items: TriggerListActiveItem[]; nextCursor?: string | null }>
    create: (
      userId: string,
      slug: string,
      body: { connectedAccountId?: string; triggerConfig?: Record<string, unknown> },
      options?: { signal?: AbortSignal },
    ) => Promise<{ triggerId: string }>
    listTypes: (
      query: { toolkits: string[]; cursor?: string; limit?: number },
      options?: { signal?: AbortSignal },
    ) => Promise<{ items: TriggerTypeItem[]; nextCursor?: string | null }>
  }
}

const REQUEST_TIMEOUT_MS = 10_000
const CACHE_TTL_MS = 10 * 60 * 1000
const CACHE_MAX_ENTRIES = 200
const MAX_TRIGGER_PAGES = 20
const MAX_TOOLKITS_PER_BATCH = 20

const triggerTypesCache = new Map<string, { at: number; value: Promise<ComposioTriggerTypeView[]> }>()

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function isComposioUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, name } = error as { status?: unknown; name?: unknown }
  return status === 400 || status === 403 || status === 404
    || name === 'ComposioTriggerTypeNotFoundError'
    || name === 'ValidationError'
}

function toTriggerTypeView(item: TriggerTypeItem): ComposioTriggerTypeView | null {
  const toolkitSlug = item.toolkit?.slug?.trim().toLowerCase() ?? ''
  if (!isComposioToolkitSlug(toolkitSlug) || !item.slug?.trim()) return null
  const config = isPlainObject(item.config) ? item.config : {}
  const required = Array.isArray(config.required)
    ? config.required.filter((key): key is string => typeof key === 'string' && key.trim().length > 0)
    : []
  return {
    slug: item.slug.trim(),
    name: item.name?.trim() || item.slug.trim(),
    description: item.description?.trim() ?? '',
    toolkit: {
      slug: toolkitSlug,
      name: item.toolkit.name?.trim() || toolkitSlug,
      logo: item.toolkit.logo?.trim() ?? '',
    },
    config,
    requiresConfig: required.length > 0,
  }
}

async function fetchTriggerTypesChunk(
  composio: Pick<ComposioTriggersClient, 'triggers'>,
  toolkits: readonly string[],
): Promise<Map<string, ComposioTriggerTypeView[]>> {
  const seenCursors = new Set<string>()
  let pageCount = 0
  const items = await listComposioPages(async cursor => {
    pageCount += 1
    const page = await composio.triggers.listTypes(
      { toolkits: [...toolkits], ...(cursor ? { cursor } : {}) },
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    )
    const nextCursor = page.nextCursor && pageCount < MAX_TRIGGER_PAGES && !seenCursors.has(page.nextCursor)
      ? page.nextCursor
      : null
    if (nextCursor) seenCursors.add(nextCursor)
    return { items: page.items, nextCursor }
  })
  const grouped = new Map<string, ComposioTriggerTypeView[]>(toolkits.map(slug => [slug, []]))
  const seenSlugs = new Set<string>()
  for (const item of items) {
    const view = toTriggerTypeView(item)
    if (!view || seenSlugs.has(view.slug)) continue
    const bucket = grouped.get(view.toolkit.slug)
    if (!bucket) continue
    seenSlugs.add(view.slug)
    bucket.push(view)
  }
  return grouped
}

/**
 * List Composio trigger types for the given toolkit slugs, paginated safely via `listComposioPages`
 * with a short per-toolkit in-memory TTL cache. Failed reads are never cached.
 */
export async function listComposioTriggerTypes(
  composio: Pick<ComposioTriggersClient, 'triggers'>,
  toolkits: readonly string[],
  now = Date.now(),
): Promise<ComposioTriggerTypeView[]> {
  const unique = [...new Set(toolkits.map(slug => slug.trim().toLowerCase()).filter(isComposioToolkitSlug))]
  if (!unique.length) return []
  const missing = unique.filter(slug => {
    const hit = triggerTypesCache.get(slug)
    return !hit || now - hit.at >= CACHE_TTL_MS
  })
  for (let offset = 0; offset < missing.length; offset += MAX_TOOLKITS_PER_BATCH) {
    const chunk = missing.slice(offset, offset + MAX_TOOLKITS_PER_BATCH)
    const batchPromise = fetchTriggerTypesChunk(composio, chunk)
    for (const slug of chunk) {
      const value = batchPromise.then(grouped => grouped.get(slug) ?? [])
      const entry = { at: now, value }
      triggerTypesCache.delete(slug)
      triggerTypesCache.set(slug, entry)
      if (triggerTypesCache.size > CACHE_MAX_ENTRIES) {
        triggerTypesCache.delete(triggerTypesCache.keys().next().value!)
      }
      value.catch(() => {
        if (triggerTypesCache.get(slug) === entry) triggerTypesCache.delete(slug)
      })
    }
  }
  const pages = await Promise.all(unique.map(slug => triggerTypesCache.get(slug)!.value))
  const seen = new Set<string>()
  const triggers: ComposioTriggerTypeView[] = []
  for (const page of pages) {
    for (const trigger of page) {
      if (seen.has(trigger.slug)) continue
      seen.add(trigger.slug)
      triggers.push(trigger)
    }
  }
  return triggers
}

/** Active, enabled Composio connected accounts for one user (respecting Mikka's needsReconnect & default markers). */
export async function listActiveComposioAccounts(
  composio: ComposioAccountsClient,
  ownerId: string,
  loadRecords?: (userId: string) => Promise<ComposioAccountRecord[]>,
): Promise<ActiveComposioAccount[]> {
  const readRecords = loadRecords ?? (await import('./composio-account-store')).listComposioAccountRecords
  const [items, records] = await Promise.all([
    listComposioPages(cursor => composio.connectedAccounts.list({ userIds: [ownerId], cursor })),
    readRecords(ownerId),
  ])
  return withAccountRecords(items.flatMap(item => toConnectedAccountView(item) ?? []), records)
    .filter(account => account.status === 'ACTIVE' && account.enabled)
    .map(({ id, toolkit, isDefault }) => ({ id, toolkit, isDefault }))
}

/**
 * Ensure an active Composio trigger instance exists for each trigger on an automation.
 * Checks `listActive` first (matching connectedAccountId, triggerName, and triggerConfig) and creates any missing instance.
 */
export async function ensureComposioTriggers(
  composio: Pick<ComposioTriggersClient, 'triggers'>,
  ownerId: string,
  triggers: readonly ComposioEventTrigger[],
  accounts: readonly ActiveComposioAccount[],
): Promise<void> {
  if (!triggers.length) return
  const resolved = triggers.map(trigger => {
    const account = resolveComposioTriggerAccount(trigger, accounts)
    if (!account) throw new ScheduleError('scheduleComposioUnavailable', 403)
    return { trigger, connectedAccountId: account.id }
  })
  const connectedAccountIds = [...new Set(resolved.map(item => item.connectedAccountId))]
  const triggerNames = [...new Set(resolved.map(item => item.trigger.trigger.toUpperCase()))]
  let active: TriggerListActiveItem[]
  try {
    active = await listComposioPages(cursor =>
      composio.triggers.listActive(
        { connectedAccountIds, triggerNames, showDisabled: false, ...(cursor ? { cursor } : {}) },
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      ),
    )
  } catch (error) {
    throw new ScheduleError('scheduleComposioUnreachable', 503, { cause: error })
  }
  for (const { trigger, connectedAccountId } of resolved) {
    const expectedName = trigger.trigger.toUpperCase()
    const expectedConfig = trigger.config ?? {}
    const exists = active.some(item =>
      item.disabledAt == null
      && item.connectedAccountId === connectedAccountId
      && item.triggerName.toUpperCase() === expectedName
      && isDeepStrictEqual(item.triggerConfig ?? {}, expectedConfig),
    )
    if (exists) continue
    try {
      await composio.triggers.create(
        ownerId,
        trigger.trigger,
        { connectedAccountId, ...(trigger.config ? { triggerConfig: trigger.config } : {}) },
        { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      )
      active.push({
        connectedAccountId,
        disabledAt: null,
        triggerName: expectedName,
        triggerConfig: expectedConfig,
      })
    } catch (error) {
      if (isComposioUnavailableError(error)) {
        throw new ScheduleError('scheduleComposioUnavailable', 403, { cause: error })
      }
      throw new ScheduleError('scheduleComposioUnreachable', 503, { cause: error })
    }
  }
}
