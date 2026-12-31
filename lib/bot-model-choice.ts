import { modesFromTier } from './model-capabilities'
import { apiKeyCapabilities, creditsCapabilities } from './model-capabilities-server'
import type { botModelChoices } from './db/schema'
import 'server-only'
import { z } from 'zod'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { isCloudEdition } from './edition'
import { ActionFailureError } from './action-error'
import { hostedModelEnabled } from './enabled-models'
import type { CatalogModel } from './model-catalog'
import type { Pool } from 'pg'
import type { ExecutionSettings, ExecutionSettingsScope } from './execution-settings'
import type { ModelCandidateSnapshot } from './model-order'
import { apiKeyOptionId, parseApiKeyOption, creditsOptionId, parseCreditsOption, type BotModelQuota } from './bot-model-menu-view'
import { apiKeyChatBaseUrl } from './model-api-key-providers'
import { usableApiKeys, type UsableApiKey } from './model-api-keys'
import { subscriptionAvailability } from './subscription-quota'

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

interface ChoiceState { chosen: boolean }
export type BotModelChoice = ChoiceState & (
  /** Mikka 额度, a catalogue model (`vendor/model`). */
  | { kind: 'hosted'; model: CatalogModel }
  /** No usable selection. A stored account remains selected even while unavailable. */
  | { kind: 'none' }
  | { kind: 'subscription'; binding: BotSubscriptionChoice; quota?: BotModelQuota }
  | { kind: 'apiKey'; key: UsableApiKey; model: string }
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

/** Losing access must not make a saved choice look like an unconfigured Bot. */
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
  // A concrete pick can be the same route as the saved Bot default. Keep
  // its serving modes only for the same model on the same account.
  const saved = await botModelPreference(settings.pool, scope, scope.botId)
  let same = key ? saved.key?.keyId === key.keyId && saved.key.model === key.model : saved.selected === pick.id
  if (!same && !key && saved.selected && z.uuid().safeParse(saved.selected).success && z.uuid().safeParse(pick.id).success) {
    const current = await settings.chatBinding(scope, saved.selected)
    const selected = await settings.chatBinding(scope, pick.id)
    same = Boolean(current && selected && current.connectionId === selected.connectionId && current.modelId === selected.modelId)
  }
  const base = same ? saved.chat : preferenceFrom().chat
  const chat = { ...base, effort: pick.effort ?? base.effort }
  if (pick.effort && chat.modes.pro) throw new ActionFailureError('threadModelUnavailable')
  const choice = await resolveBotModelChoice(settings.pool, settings, scope, scope.botId,
    key ? { chat, key } : { chat, selected: pick.id })
  if (choice.kind === 'none' || !choice.chosen ||
      (choice.kind === 'subscription' && choice.binding.bindingId !== pick.id)) {
    throw new ActionFailureError('threadModelUnavailable')
  }
  return { choice, chat }
}

/** Save the first displayed default once. The choice survives credential
 * removal and a concurrent, explicit choice always wins. */
export async function reserveBotModelChoice(settings: ExecutionSettings, scope: ExecutionSettingsScope & { botId: string }, expectedId?: string) {
  const { pool } = settings
  const { botId } = scope
  if (!await settings.botActive(scope, botId)) throw new ActionFailureError('botNotFound')
  let preference = await botModelPreference(pool, scope, botId)
  if (!preference.unavailable && !preference.key && !preference.selected) {
    const first = await resolveBotModelChoice(pool, settings, scope, botId, preference)
    if (first.kind === 'none' || first.kind === 'hosted') return { chat: preference.chat, choice: first }
    if (expectedId) await assertBotChoice(settings, scope, first, expectedId)
    const binding = first.kind === 'subscription'
      ? await settings.bindingForBot(scope, botId, first.binding.bindingId) : null
    const { rows: [saved] } = await pool.query<PreferenceRow>(
      `INSERT INTO bot_model_choices AS c ("ownerId","workspaceId","botKey","bindingId","apiKeyId","apiKeyModel")
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET
         "bindingId"=EXCLUDED."bindingId","apiKeyId"=EXCLUDED."apiKeyId","apiKeyModel"=EXCLUDED."apiKeyModel"
       WHERE c."bindingId" IS NULL AND c."apiKeyId" IS NULL AND c."creditsModel" IS NULL RETURNING *`,
      [scope.ownerId, scope.workspaceId, botId, binding, first.kind === 'apiKey' ? first.key.id : null,
        first.kind === 'apiKey' ? first.model : null],
    )
    preference = saved ? preferenceFrom(saved) : await botModelPreference(pool, scope, botId)
    // A different device may have selected an account while this request
    // still displayed the previously unconfigured default.
    if (!saved && !preference.unavailable && (first.kind === 'subscription'
      ? preference.selected !== binding
      : preference.key?.keyId !== first.key.id || preference.key.model !== first.model))
      throw new ActionFailureError('threadModelUnavailable')
  }
  if (preference.unavailable) throw new SubscriptionRefusal('account_unavailable')
  return { chat: preference.chat, choice: await resolveBotModelChoice(pool, settings, scope, botId, preference) }
}

/** Bind the actual account at admission, checking the originating tab when
 * supplied. Only a genuinely unconfigured Bot can record a no-model turn. */
export async function confirmBotModel(settings: ExecutionSettings, scope: ExecutionSettingsScope & { botId: string }, expectedId?: string) {
  const { choice } = await reserveBotModelChoice(settings, scope, expectedId).catch(error => {
    if (error instanceof SubscriptionRefusal) throw new ActionFailureError('threadModelUnavailable')
    throw error
  })
  if (!expectedId && choice.kind === 'none' && !choice.chosen) return null
  return assertBotChoice(settings, scope, choice, expectedId)
}

export async function assertHostedModelCredits(workspaceId: string) {
  if (!isCloudEdition()) return
  const reason = await (await import('./points-fallback')).hostedPointsRefusal(workspaceId)
  if (reason) throw new ActionFailureError('threadModelUnavailable', { reason })
}

async function assertBotChoice(settings: ExecutionSettings, scope: ExecutionSettingsScope, choice: BotModelChoice, expectedId?: string) {
  if (choice.kind === 'subscription' && !choice.quota) {
    if (!expectedId || choice.binding.bindingId === expectedId) return choice.binding.bindingId
    // A subscription option may have a separate per-Bot binding.
    if (z.uuid().safeParse(expectedId).success) {
      const expected = await settings.chatBinding(scope, expectedId)
      if (expected && choice.binding.connectionId === expected.connectionId && choice.binding.modelId === expected.modelId) return expectedId
    }
  }
  if (choice.kind === 'apiKey') {
    const id = apiKeyOptionId(choice.key.id, choice.model)
    if (!expectedId || id === expectedId) return id
  }
  if (choice.kind === 'hosted') {
    const id = creditsOptionId(choice.model.id)
    if (!expectedId || id === expectedId) {
      await assertHostedModelCredits(scope.workspaceId)
      return id
    }
  }
  throw new ActionFailureError('threadModelUnavailable')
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
    if (!key || (pro && !apiKeyCapabilities(key, model).pro)) return { kind: 'none', chosen: true }
    return { kind: 'apiKey', key, model, chosen: true }
  }
  const credits = preference.selected && parseCreditsOption(preference.selected)
  if (credits) {
    const model = (await (cached.hosted ?? hostedModels(pool, scope.ownerId))).find(entry => entry.id === credits)
    if (!model || (pro && !creditsCapabilities(model).pro)) return { kind: 'none', chosen: true }
    return { kind: 'hosted', model, chosen: true }
  }
  if (pro) return { kind: 'none', chosen: true }
  const chosen = Boolean(preference.selected)
  const binding = preference.selected
    ? await settings.chatBinding(scope, preference.selected)
    : firstSubscription(cached.rows ?? await settings.chatModels(scope))
  if (!binding) {
    if (chosen) return { kind: 'none', chosen }
    // A brand new Bot may start on a configured key, following the same
    // order shown in its menu. Never consult this order for an existing pick.
    const keys = await readKeys()
    const initial = await (await import('./points-fallback')).initialBotKey(pool as Pool, scope, { rows: cached.allRows, keys })
    if (initial) {
      const key = keys.find(item => item.id === initial.keyId && apiKeyServesBotModel(item, initial.model))
      if (key) return { kind: 'apiKey', key, model: initial.model, chosen }
    }
    return { kind: 'none', chosen }
  }
  const availability = subscriptionAvailability(binding.quota, binding.modelId, binding.provider === 'codex' ? 'codex' : 'claude', now)
  if (availability.status !== 'exhausted') return { kind: 'subscription', binding, chosen }
  return { kind: 'subscription', binding, chosen, quota: {
    subscription: binding.provider, plan: binding.plan ?? null, resetsAt: availability.resetsAt,
  } }
}
