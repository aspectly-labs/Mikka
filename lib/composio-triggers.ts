import {
  isComposioToolkitSlug,
  toConnectedAccountView,
  withAccountRecords,
  type ComposioAccountRecord,
  type ComposioListedAccount,
} from './composio-accounts'
import { listComposioPages } from './composio-pagination'
import { resolveComposioTriggerAccount, stableConfigEqual, type ActiveComposioAccount } from './schedules/composio-events'
import { COMPOSIO_TRIGGER_SLUG, ScheduleError, type ComposioEventTrigger } from './schedules/contract'
import { needsConfig } from './suggestions/triggers'

export type ComposioTriggerTypeView = {
  slug: string
  name: string
  description: string
  toolkit: { slug: string; name: string; logo: string }
  config: Record<string, unknown>
  requiresConfig: boolean
}

type TriggerListActiveItem = {
  id?: string
  uuid?: string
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
    list: (
      query: { userIds: string[]; cursor?: string },
      options?: { signal?: AbortSignal },
    ) => Promise<{ items: ComposioListedAccount[]; nextCursor?: string | null }>
  }
}

export type ComposioTriggersClient = {
  triggers: {
    listActive: (
      query: {
        connectedAccountIds?: string[]
        triggerNames?: string[]
        triggerIds?: string[]
        showDisabled?: boolean
        cursor?: string
      },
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
const CONFIG_CACHE_TTL_MS = 60 * 1000
const CACHE_MAX_ENTRIES = 200
const CONFIG_CACHE_MAX_ENTRIES = 500
const MAX_TRIGGER_PAGES = 20
const MAX_TOOLKITS_PER_BATCH = 20

const triggerTypesCache = new Map<string, { at: number; value: Promise<ComposioTriggerTypeView[]> }>()
const triggerConfigCache = new Map<string, { at: number; value: Promise<Record<string, unknown> | null> }>()

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function isComposioUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, statusCode, name } = error as { status?: unknown; statusCode?: unknown; name?: unknown }
  const code = typeof status === 'number' ? status : statusCode
  return code === 400 || code === 403 || code === 404 || code === 422
    || name === 'ComposioTriggerTypeNotFoundError'
    || name === 'ValidationError'
}

async function listBoundedComposioPages<T>(
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<{ items: T[]; nextCursor?: string | null }>,
): Promise<T[]> {
  const seenCursors = new Set<string>()
  let pageCount = 0
  return listComposioPages(async cursor => {
    pageCount += 1
    const page = await fetchPage(cursor, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
    const nextCursor = page.nextCursor && pageCount < MAX_TRIGGER_PAGES && !seenCursors.has(page.nextCursor)
      ? page.nextCursor
      : null
    if (nextCursor) seenCursors.add(nextCursor)
    return { items: page.items, nextCursor }
  })
}

function toTriggerTypeView(item: TriggerTypeItem): ComposioTriggerTypeView | null {
  const toolkitSlug = item.toolkit?.slug?.trim().toLowerCase() ?? ''
  const slug = item.slug?.trim() ?? ''
  if (!isComposioToolkitSlug(toolkitSlug) || !COMPOSIO_TRIGGER_SLUG.test(slug)) return null
  const config = isPlainObject(item.config) ? item.config : {}
  return {
    slug,
    name: item.name?.trim() || slug,
    description: item.description?.trim() ?? '',
    toolkit: {
      slug: toolkitSlug,
      name: item.toolkit.name?.trim() || toolkitSlug,
      logo: item.toolkit.logo?.trim() ?? '',
    },
    config,
    requiresConfig: needsConfig({ slug, config }),
  }
}

async function fetchTriggerTypesChunk(
  composio: Pick<ComposioTriggersClient, 'triggers'>,
  toolkits: readonly string[],
): Promise<Map<string, ComposioTriggerTypeView[]>> {
  const items = await listBoundedComposioPages((cursor, signal) =>
    composio.triggers.listTypes({ toolkits: [...toolkits], ...(cursor ? { cursor } : {}) }, { signal }),
  )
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
  const pending = new Map<string, Promise<ComposioTriggerTypeView[]>>()
  const missing: string[] = []
  for (const slug of unique) {
    const hit = triggerTypesCache.get(slug)
    if (hit && now - hit.at < CACHE_TTL_MS) pending.set(slug, hit.value)
    else missing.push(slug)
  }
  for (let offset = 0; offset < missing.length; offset += MAX_TOOLKITS_PER_BATCH) {
    const chunk = missing.slice(offset, offset + MAX_TOOLKITS_PER_BATCH)
    const batchPromise = fetchTriggerTypesChunk(composio, chunk)
    for (const slug of chunk) {
      const value = batchPromise.then(grouped => grouped.get(slug) ?? [])
      pending.set(slug, value)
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
  const pages = await Promise.all(unique.map(slug => pending.get(slug)!))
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

/**
 * Resolve an active Composio trigger instance's `triggerConfig` by `triggerId` with a short TTL cache.
 * Returns `null` when no active instance matches; transient errors propagate and are never cached.
 */
export function resolveComposioTriggerConfig(
  composio: Pick<ComposioTriggersClient, 'triggers'>,
  triggerId: string,
  now = Date.now(),
): Promise<Record<string, unknown> | null> {
  const key = triggerId.trim()
  if (!key) return Promise.resolve(null)
  const hit = triggerConfigCache.get(key)
  if (hit && now - hit.at < CONFIG_CACHE_TTL_MS) return hit.value
  const value = listBoundedComposioPages((cursor, signal) =>
    composio.triggers.listActive(
      { triggerIds: [key], showDisabled: false, ...(cursor ? { cursor } : {}) },
      { signal },
    ),
  ).then(items => {
    const found = items.find(item => item.disabledAt == null && (!item.id || item.id === key || item.uuid === key))
    if (!found) {
      // Do not negatively cache missing instances to avoid racing freshly provisioned triggers.
      if (triggerConfigCache.get(key)?.value === value) triggerConfigCache.delete(key)
      return null
    }
    return isPlainObject(found.triggerConfig) ? found.triggerConfig : {}
  })
  const entry = { at: now, value }
  triggerConfigCache.delete(key)
  triggerConfigCache.set(key, entry)
  if (triggerConfigCache.size > CONFIG_CACHE_MAX_ENTRIES) {
    triggerConfigCache.delete(triggerConfigCache.keys().next().value!)
  }
  value.catch(() => {
    if (triggerConfigCache.get(key) === entry) triggerConfigCache.delete(key)
  })
  return value
}

/** Active, enabled Composio connected accounts for one user (respecting Mikka's needsReconnect & default markers). */
export async function listActiveComposioAccounts(
  composio: ComposioAccountsClient,
  ownerId: string,
  loadRecords?: (userId: string) => Promise<ComposioAccountRecord[]>,
): Promise<ActiveComposioAccount[]> {
  const readRecords = loadRecords ?? (await import('./composio-account-store')).listComposioAccountRecords
  const [items, records] = await Promise.all([
    listBoundedComposioPages((cursor, signal) =>
      composio.connectedAccounts.list({ userIds: [ownerId], ...(cursor ? { cursor } : {}) }, { signal }),
    ),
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
    active = await listBoundedComposioPages((cursor, signal) =>
      composio.triggers.listActive(
        { connectedAccountIds, triggerNames, showDisabled: false, ...(cursor ? { cursor } : {}) },
        { signal },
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
      && stableConfigEqual(item.triggerConfig, expectedConfig),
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
