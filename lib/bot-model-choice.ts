import { modesFromTier } from './model-capabilities'
import { apiKeyCapabilities, creditsCapabilities } from './model-capabilities-server'
import { MODEL_ROUTING_EFFORTS, MODEL_SERVICE_TIERS } from './model-routing'
import 'server-only'
import { hostedModelEnabled } from './enabled-models'
import type { CatalogModel } from './model-catalog'
import type { Pool } from 'pg'
import type { ExecutionSettings, ExecutionSettingsScope } from './execution-settings'
import type { ModelCandidateSnapshot } from './model-order'
import { creditsOptionId, parseCreditsOption, type BotModelQuota } from './bot-model-menu-view'
import { apiKeyChatBaseUrl } from './model-api-key-providers'
import { usableApiKeys, type UsableApiKey } from './model-api-keys'
import { subscriptionAvailability } from './subscription-quota'
import { isCloudEdition } from './edition'

type Settings = Pick<ExecutionSettings, 'chatModels' | 'chatBinding'>
export interface BotSubscriptionChoice {
  bindingId: string
  connectionId: string
  ownerId: string
  modelId: string
  provider: string
  accountLabel?: string | null
  plan?: string | null
  quota?: unknown
}
export async function hostedModels(pool: Pick<Pool, 'query'>, ownerId: string) {
  if (!await hostedModelEnabled(pool, ownerId)) return []
  return (await import('./credits-models')).creditsModels()
}

type FallbackReason = 'preference' | 'points' | 'quota'
interface ChoiceState { chosen: boolean; fallback?: FallbackReason }
export type BotModelChoice = ChoiceState & (
  /** Mikka 额度, a catalogue model (`vendor/model`). */
  | { kind: 'hosted'; model: CatalogModel }
  /** Nothing chosen and no subscription or key fills in (decision 2026-11-15-1900). */
  | { kind: 'none' }
  | { kind: 'subscription'; binding: BotSubscriptionChoice; quota?: BotModelQuota }
  | { kind: 'apiKey'; key: UsableApiKey; model: string; quota?: BotModelQuota }
)

function apiKeyServesBotModel(key: UsableApiKey, model: string) {
  return Boolean(key.modelsError !== 'invalid' && apiKeyChatBaseUrl(key) && key.models.includes(model))
}

/** Reads the saved preference without creating a default or cloning a binding. */
export async function botModelPreference(pool: Pick<Pool, 'query'>, scope: ExecutionSettingsScope, botId: string | null) {
  const { rows: [row] } = await pool.query<{ bindingId: string | null; apiKeyId: string | null; apiKeyModel: string | null; creditsModel: string | null; effort: string | null; serviceTier: string | null; pro: boolean; daybreak: boolean }>(
    `SELECT "bindingId","apiKeyId","apiKeyModel","creditsModel",
      to_jsonb(c)->>'effort' AS effort, to_jsonb(c)->>'serviceTier' AS "serviceTier",
      (to_jsonb(c)->'pro' = 'true'::jsonb) AS pro, (to_jsonb(c)->'daybreak' = 'true'::jsonb) AS daybreak
      FROM bot_model_choices c WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3`,
    [scope.ownerId, scope.workspaceId, botId ?? 'coordinator'],
  )
  const chat = {
    modes: { ...modesFromTier(row?.serviceTier), pro: row?.pro === true, daybreak: row?.daybreak === true },
    effort: MODEL_ROUTING_EFFORTS.find(level => level === row?.effort) ?? null,
    serviceTier: MODEL_SERVICE_TIERS.find(tier => tier === row?.serviceTier) ?? null,
  }
  if (row?.apiKeyId != null && row.apiKeyModel != null) return { chat, key: { keyId: row.apiKeyId, model: row.apiKeyModel } }
  if (row?.creditsModel) return { chat, selected: creditsOptionId(row.creditsModel) }
  // A row with none of the three was 「Mikka 默认」, now gone: it reads as no choice.
  return { chat, selected: row?.bindingId ?? undefined }
}

/**
 * The next turn's read-only choice. The menu and reservation use this same
 * order; only reservation clones a binding and freezes its authorization.
 * Reading the menu never replaces the person's saved preference.
 */
export async function resolveBotModelChoice(
  pool: Pick<Pool, 'query'>,
  settings: Settings,
  scope: ExecutionSettingsScope,
  botId: string | null,
  preference: { chat?: { modes: { pro: boolean } }; selected?: string; key?: { keyId: string; model: string } },
  cached: { rows?: BotSubscriptionChoice[]; keys?: UsableApiKey[]; now?: number; fallback?: ModelCandidateSnapshot; hosted?: Promise<CatalogModel[]> } = {},
): Promise<BotModelChoice> {
  const pro = preference.chat?.modes.pro
  const now = cached.now ?? Date.now()
  const keys = cached.keys ?? await usableApiKeys(pool, scope.ownerId, scope.workspaceId)
  if (preference.key) {
    const { keyId, model } = preference.key
    const key = keys.find(item => item.id === keyId && apiKeyServesBotModel(item, model))
    if (key) {
      if (pro && !apiKeyCapabilities(key, model).pro) return { kind: 'none', chosen: true }
      return { kind: 'apiKey', key, model, chosen: true }
    }
  }
  const fallback = preference.key ? 'preference' as const : undefined

  const alternative = async (reason: 'preference' | 'points'): Promise<Extract<BotModelChoice, { kind: 'apiKey' | 'subscription' }> | null> => {
    const next = await (await import('./points-fallback')).pointsFallback(pool as Pool, scope, cached.fallback)
    if (!next) return null
    if (next.kind === 'api_key') {
      const key = keys.find(item => item.id === next.keyId && apiKeyServesBotModel(item, next.model))
      return key ? { kind: 'apiKey', key, model: next.model, chosen: false, fallback: reason } : null
    }
    const binding = await settings.chatBinding(scope, next.bindingId)
    return binding ? { kind: 'subscription', binding, chosen: false, fallback: reason } : null
  }

  const credits = !preference.key && preference.selected ? parseCreditsOption(preference.selected) : null
  if (credits) {
    const model = (await (cached.hosted ?? hostedModels(pool, scope.ownerId))).find(entry => entry.id === credits)
    if (!model || (pro && !creditsCapabilities(model).pro)) return { kind: 'none', chosen: true }
    if (isCloudEdition()) {
      const { hostedPointsRefusal } = await import('./points-fallback')
      if (await hostedPointsRefusal(scope.workspaceId)) {
        if (pro) return { kind: 'none', chosen: true }
        const next = await alternative('points')
        if (next) return next
      }
    }
    return { kind: 'hosted', model, chosen: true }
  }

  // Pro applies only to the exact saved offer, never to a fallback credential.
  if (pro) return { kind: 'none', chosen: true }
  const selected = preference.selected && !preference.key ? await settings.chatBinding(scope, preference.selected) : undefined
  // A valid saved binding is already route-checked; only fallback needs the full catalogue.
  const rows = selected ? [] : cached.rows ?? await settings.chatModels(scope)
  const binding = selected ?? rows.find(row => row.provider === 'claude') ?? rows[0]
  const state: ChoiceState = {
    chosen: Boolean(selected),
    ...(!selected && (preference.selected || fallback) ? { fallback: 'preference' as const } : {}),
  }
  const withQuota = async (binding: BotSubscriptionChoice): Promise<BotModelChoice> => {
    const availability = subscriptionAvailability(binding.quota, binding.modelId, binding.provider === 'codex' ? 'codex' : 'claude', now)
    if (availability.status !== 'exhausted') return { kind: 'subscription', binding, ...state }
    const quota: BotModelQuota = { subscription: binding.provider, plan: binding.plan ?? null,
      resetsAt: availability.resetsAt, fallback: null }
    const { quotaFallbackKey } = await import('./quota-fallback')
    const next = await quotaFallbackKey(pool, scope.ownerId, scope.workspaceId, binding.modelId)
    if (next) {
      quota.fallback = { keyProvider: next.key.provider, keyName: next.key.name, model: next.model }
      return { kind: 'apiKey', key: next.key, model: next.model, chosen: false, fallback: 'quota', quota }
    }
    return { kind: 'subscription', binding, ...state, quota }
  }
  if (!selected && (preference.key || preference.selected)) {
    const next = await alternative('preference')
    if (next) return next.kind === 'subscription' ? withQuota(next.binding) : next
  }
  // A subscription serves its owner only (decision 2026-11-17): only their own is a default.
  if (binding) return withQuota(binding)
  // No silent default (decision 2026-11-15-1900): the person's own 优先使用的模型 may still name one; else they choose.
  const next = await alternative('preference')
  if (next) return next
  return { kind: 'none', ...state }
}
