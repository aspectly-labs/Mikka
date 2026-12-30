import { modesFromTier } from './model-capabilities'
import { apiKeyCapabilities, creditsCapabilities } from './model-capabilities-server'
import type { botModelChoices } from './db/schema'
import 'server-only'
import { z } from 'zod'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { ActionFailureError } from './action-error'
import { hostedModelEnabled } from './enabled-models'
import type { CatalogModel } from './model-catalog'
import type { Pool } from 'pg'
import type { ExecutionSettings, ExecutionSettingsScope } from './execution-settings'
import type { ModelCandidateSnapshot } from './model-order'
import { parseApiKeyOption, creditsOptionId, parseCreditsOption, type BotModelQuota } from './bot-model-menu-view'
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

type PreferenceRow = typeof botModelChoices.$inferSelect

function preferenceFrom(row?: PreferenceRow & { bindingOwned?: boolean }) {
  const chat = {
    modes: { ...modesFromTier(row?.serviceTier), pro: row?.pro === true, daybreak: row?.daybreak === true },
    effort: row?.effort ?? null,
    serviceTier: row?.serviceTier ?? null,
  }
  if (row?.bindingOwned === false) return { chat, unavailable: true }
  if (row?.apiKeyId != null && row.apiKeyModel != null) return { chat, key: { keyId: row.apiKeyId, model: row.apiKeyModel } }
  if (row?.creditsModel) return { chat, selected: creditsOptionId(row.creditsModel) }
  return { chat, selected: row?.bindingId ?? undefined }
}

/** Check ownership independently of connection health so a disconnected account keeps its usual fallback. */
export async function botModelPreference(pool: Pick<Pool, 'query'>, scope: ExecutionSettingsScope, botId: string | null) {
  const { rows: [row] } = await pool.query<PreferenceRow & { bindingOwned: boolean }>(
    `SELECT c.*, c."bindingId" IS NULL OR b.id IS NOT NULL AS "bindingOwned" FROM bot_model_choices c
     LEFT JOIN byos_bindings b ON b.id=c."bindingId" AND b."ownerId"=c."ownerId"
     WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3`,
    [scope.ownerId, scope.workspaceId, botId ?? 'coordinator'],
  )
  return preferenceFrom(row)
}

const firstSubscription = (rows: BotSubscriptionChoice[]) => rows.find(row => row.provider === 'claude') ?? rows[0]

export type TurnModelPreference = { id: string; effort?: import('./model-routing').ModelRoutingEffort }

/** Resolve a single turn against the owner's actual catalogue. A work thread
 * cannot mutate the Bot's preferences or silently spend on a fallback route. */
export async function reserveTurnModelChoice(settings: ExecutionSettings, scope: ExecutionSettingsScope & { botId: string }, pick: TurnModelPreference) {
  if (!await settings.botActive(scope, scope.botId)) throw new ActionFailureError('botNotFound')
  const key = parseApiKeyOption(pick.id)
  if (!key && !parseCreditsOption(pick.id) && !z.uuid().safeParse(pick.id).success)
    throw new ActionFailureError('threadModelUnavailable')
  const preference = preferenceFrom()
  const chat = { ...preference.chat, effort: pick.effort ?? null }
  const choice = await resolveBotModelChoice(settings.pool, settings, scope, scope.botId,
    key ? { chat, key } : { chat, selected: pick.id })
  if (choice.kind === 'none' || choice.fallback || !choice.chosen ||
      (choice.kind === 'subscription' && choice.binding.bindingId !== pick.id)) {
    throw new ActionFailureError('threadModelUnavailable')
  }
  return { choice, chat }
}

/** Only reservation persists the original subscription, before any turn-specific quota fallback. */
export async function reserveBotModelChoice(settings: ExecutionSettings, scope: ExecutionSettingsScope & { botId: string }) {
  const { pool } = settings
  const { botId } = scope
  if (!await settings.botActive(scope, botId)) throw new ActionFailureError('botNotFound')
  let preference = await botModelPreference(pool, scope, botId)
  let rows: BotSubscriptionChoice[] | undefined
  if (!preference.unavailable && !preference.key && !preference.selected) {
    const first = firstSubscription(await settings.chatModels(scope))
    if (first) {
      const bindingId = await settings.bindingForBot(scope, botId, first.bindingId)
      const { rows: [saved] } = await pool.query<PreferenceRow>(
        `INSERT INTO bot_model_choices AS c ("ownerId","workspaceId","botKey","bindingId") VALUES ($1,$2,$3,$4)
         ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET "bindingId"=EXCLUDED."bindingId"
         WHERE c."bindingId" IS NULL AND c."apiKeyId" IS NULL AND c."creditsModel" IS NULL RETURNING *`,
        [scope.ownerId, scope.workspaceId, botId, bindingId],
      )
      // A concurrent explicit pick wins, including its key, effort and serving modes.
      preference = saved ? preferenceFrom(saved) : await botModelPreference(pool, scope, botId)
    } else rows = []
  }
  if (preference.unavailable) throw new SubscriptionRefusal('account_unavailable')
  return { chat: preference.chat, choice: await resolveBotModelChoice(pool, settings, scope, botId, preference, { rows }) }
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
  saved?: ReturnType<typeof preferenceFrom>,
  cached: { rows?: BotSubscriptionChoice[]; keys?: UsableApiKey[]; now?: number; allRows?: ModelCandidateSnapshot['rows']; hosted?: Promise<CatalogModel[]> } = {},
): Promise<BotModelChoice> {
  const preference = saved ?? await botModelPreference(pool, scope, botId)
  if (preference.unavailable) return { kind: 'none', chosen: true }
  const pro = preference.chat.modes.pro
  const now = cached.now ?? Date.now()
  let keys = cached.keys
  const readKeys = async () => keys ??= await usableApiKeys(pool, scope.ownerId, scope.workspaceId)
  if (preference.key) {
    const { keyId, model } = preference.key
    const key = (await readKeys()).find(item => item.id === keyId && apiKeyServesBotModel(item, model))
    if (key) {
      if (pro && !apiKeyCapabilities(key, model).pro) return { kind: 'none', chosen: true }
      return { kind: 'apiKey', key, model, chosen: true }
    }
  }

  const alternative = async (reason: 'preference' | 'points'): Promise<Extract<BotModelChoice, { kind: 'apiKey' | 'subscription' }> | null> => {
    const available = await readKeys()
    const next = await (await import('./points-fallback')).pointsFallback(pool as Pool, scope, { rows: cached.allRows, keys: available })
    if (!next) return null
    if (next.kind === 'api_key') {
      const key = available.find(item => item.id === next.keyId && apiKeyServesBotModel(item, next.model))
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
  const first = selected ?? firstSubscription(cached.rows ?? await settings.chatModels(scope))
  const stale = !selected && (preference.selected || preference.key)
  const preferred = stale || !first ? await alternative('preference') : null
  if (preferred?.kind === 'apiKey') return preferred
  const binding = preferred?.binding ?? first
  const state: ChoiceState = stale || preferred ? { chosen: false, fallback: 'preference' } : { chosen: Boolean(selected) }
  if (!binding) return { kind: 'none', ...state }
  const availability = subscriptionAvailability(binding.quota, binding.modelId, binding.provider === 'codex' ? 'codex' : 'claude', now)
  if (availability.status !== 'exhausted') return { kind: 'subscription', binding, ...state }
  const quota: BotModelQuota = { subscription: binding.provider, plan: binding.plan ?? null,
    resetsAt: availability.resetsAt, fallback: null }
  const { quotaFallbackKey } = await import('./quota-fallback')
  const next = await quotaFallbackKey(pool, scope.ownerId, scope.workspaceId, binding.modelId, keys)
  if (!next) return { kind: 'subscription', binding, ...state, quota }
  quota.fallback = { keyProvider: next.key.provider, keyName: next.key.name, model: next.model }
  return { kind: 'apiKey', key: next.key, model: next.model, chosen: false, fallback: 'quota', quota }
}
