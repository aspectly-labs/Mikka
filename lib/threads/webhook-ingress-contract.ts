import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * Canonical external webhook-to-Thread ingress & idempotency contract (Mikka #4075).
 *
 * Unifies GitHub, Slack, Linear, and Telegram external events into Thread-first
 * ingress (`new_thread` or `reuse_thread`) with:
 * - Zero implicit `Task` creation (`createsImplicitTask: false`).
 * - Zero internal `Run` exposure (`exposesRun: false`).
 * - Fail-closed signature verification, bot self-loop suppression, Environment
 *   immutability checks, deterministic deduplication keys, and untrusted-data tagging.
 */
export const WEBHOOK_INGRESS_PROVIDERS = ['github', 'slack', 'linear', 'telegram'] as const
export type WebhookIngressProvider = (typeof WEBHOOK_INGRESS_PROVIDERS)[number]
export const webhookIngressProviderSchema = z.enum(WEBHOOK_INGRESS_PROVIDERS)

export const WEBHOOK_THREAD_MODES = ['new_thread', 'reuse_thread'] as const
export type WebhookThreadMode = (typeof WEBHOOK_THREAD_MODES)[number]
export const webhookThreadModeSchema = z.enum(WEBHOOK_THREAD_MODES)

export const WEBHOOK_INGRESS_DEDUP_PREFIX = 'thread_webhook_ingress:v1:'
export const MAX_WEBHOOK_EXCERPT_CHARS = 2000

const SAFE_SEGMENT_RE = /^[\x21-\x7e]{1,200}$/
const safeIdSchema = z.string().trim().min(1).max(200).regex(SAFE_SEGMENT_RE)
const sha256HexSchema = z.string().trim().toLowerCase().regex(/^[a-f0-9]{64}$/)

const baseIngressFields = {
  workspaceId: safeIdSchema,
  botId: safeIdSchema.nullable().optional(),
  environmentId: safeIdSchema.nullable().optional(),
  targetThreadId: safeIdSchema.nullable().optional(),
  targetThreadEnvironmentId: safeIdSchema.nullable().optional(),
  threadMode: webhookThreadModeSchema,
  signatureVerified: z.boolean(),
  receivedAtMs: z.number().int().nonnegative(),
}

const githubIngressSchema = z.object({
  ...baseIngressFields,
  provider: z.literal('github'),
  repository: safeIdSchema,
  eventName: safeIdSchema,
  deliveryId: safeIdSchema.optional(),
  payloadDigest: sha256HexSchema.optional(),
  senderType: z.enum(['User', 'Bot', 'Organization']).default('User'),
  actorName: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(300),
  excerpt: z.string().max(10_000).nullable().optional(),
  url: z.string().trim().max(500).nullable().optional(),
}).strict()

const slackIngressSchema = z.object({
  ...baseIngressFields,
  provider: z.literal('slack'),
  teamId: safeIdSchema,
  channelId: safeIdSchema,
  eventId: safeIdSchema,
  slackThreadTs: safeIdSchema.nullable().optional(),
  senderIsBot: z.boolean().default(false),
  actorName: z.string().trim().min(1).max(120),
  text: z.string().max(10_000),
}).strict()

const linearIngressSchema = z.object({
  ...baseIngressFields,
  provider: z.literal('linear'),
  organizationId: safeIdSchema,
  webhookId: safeIdSchema,
  deliveryId: safeIdSchema,
  entityType: safeIdSchema,
  entityId: safeIdSchema,
  action: safeIdSchema,
  senderIsBot: z.boolean().default(false),
  actorName: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(10_000),
}).strict()

const telegramIngressSchema = z.object({
  ...baseIngressFields,
  provider: z.literal('telegram'),
  chatId: safeIdSchema,
  messageId: z.number().int().positive(),
  senderUserId: safeIdSchema,
  senderIsBot: z.boolean().default(false),
  text: z.string().max(10_000),
}).strict()

export const webhookThreadIngressSchema = z.discriminatedUnion('provider', [
  githubIngressSchema,
  slackIngressSchema,
  linearIngressSchema,
  telegramIngressSchema,
])

export type WebhookThreadIngressInput = z.input<typeof webhookThreadIngressSchema>

export type WebhookIngressRejectionCode =
  | 'invalid_input'
  | 'unverified_signature'
  | 'missing_delivery_identity'
  | 'ignored_self_bot_event'
  | 'target_thread_required'
  | 'environment_mismatch'

export interface NormalizedWebhookThreadEvent {
  readonly provider: WebhookIngressProvider
  readonly workspaceId: string
  readonly botId: string | null
  readonly environmentId: string | null
  readonly threadMode: WebhookThreadMode
  readonly targetThreadId: string | null
  readonly dedupeKey: string
  readonly payloadFingerprint: string
  readonly scopeRef: string
  readonly actorName: string
  readonly summary: string
  readonly payloadTrust: 'untrusted_external_data'
  readonly createsImplicitTask: false
  readonly exposesRun: false
  readonly receivedAtMs: number
}

export type WebhookIngressNormalizationResult =
  | { readonly ok: true; readonly event: NormalizedWebhookThreadEvent }
  | { readonly ok: false; readonly code: WebhookIngressRejectionCode; readonly reason: string }

function sha256Tuple(parts: readonly (string | number | null)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function truncateExcerpt(text: string | null | undefined): string {
  if (!text) return ''
  return text.trim().slice(0, MAX_WEBHOOK_EXCERPT_CHARS)
}

/**
 * Normalize and validate an external webhook event (GitHub, Slack, Linear, or Telegram)
 * into a canonical Thread-first ingress envelope with deterministic deduplication key.
 */
export function normalizeWebhookThreadIngress(raw: unknown): WebhookIngressNormalizationResult {
  const parsed = webhookThreadIngressSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      reason: 'Webhook ingress payload failed schema validation or contained forbidden fields.',
    }
  }

  const input = parsed.data
  if (input.signatureVerified !== true) {
    return {
      ok: false,
      code: 'unverified_signature',
      reason: 'Webhook delivery signature must be verified before Thread ingress.',
    }
  }

  if (input.threadMode === 'reuse_thread' && !input.targetThreadId) {
    return {
      ok: false,
      code: 'target_thread_required',
      reason: 'threadMode="reuse_thread" requires a non-empty targetThreadId.',
    }
  }

  if (
    input.environmentId
    && input.targetThreadEnvironmentId
    && input.environmentId !== input.targetThreadEnvironmentId
  ) {
    return {
      ok: false,
      code: 'environment_mismatch',
      reason: 'Webhook ingress cannot cross or mutate a target Thread Environment.',
    }
  }

  const targetThreadId = input.threadMode === 'reuse_thread' ? (input.targetThreadId ?? null) : null
  const environmentId = input.targetThreadEnvironmentId ?? input.environmentId ?? null

  let scopeRef: string
  let deliveryIdentity: string
  let actorName: string
  let summary: string

  switch (input.provider) {
    case 'github': {
      if (input.senderType === 'Bot') {
        return {
          ok: false,
          code: 'ignored_self_bot_event',
          reason: 'Bot-authored GitHub webhook events are suppressed to prevent automation loops.',
        }
      }
      if (!input.deliveryId && !input.payloadDigest) {
        return {
          ok: false,
          code: 'missing_delivery_identity',
          reason: 'GitHub webhook ingress requires either deliveryId or payloadDigest.',
        }
      }
      scopeRef = `${input.repository.toLowerCase()}:${input.eventName.toLowerCase()}`
      deliveryIdentity = input.deliveryId ? `delivery:${input.deliveryId}` : `digest:${input.payloadDigest!}`
      actorName = input.actorName
      summary = truncateExcerpt(input.excerpt ? `${input.subject}\n${input.excerpt}` : input.subject)
      break
    }
    case 'slack': {
      if (input.senderIsBot) {
        return {
          ok: false,
          code: 'ignored_self_bot_event',
          reason: 'Bot-authored Slack events are suppressed to prevent automation loops.',
        }
      }
      scopeRef = `${input.teamId}:${input.channelId}${input.slackThreadTs ? `:${input.slackThreadTs}` : ''}`
      deliveryIdentity = `event:${input.eventId}`
      actorName = input.actorName
      summary = truncateExcerpt(input.text)
      break
    }
    case 'linear': {
      if (input.senderIsBot) {
        return {
          ok: false,
          code: 'ignored_self_bot_event',
          reason: 'Bot-authored Linear events are suppressed to prevent automation loops.',
        }
      }
      scopeRef = `${input.organizationId}:${input.webhookId}:${input.entityType}:${input.entityId}`
      deliveryIdentity = `delivery:${input.deliveryId}:${input.action}`
      actorName = input.actorName
      summary = truncateExcerpt(input.summary)
      break
    }
    case 'telegram': {
      if (input.senderIsBot) {
        return {
          ok: false,
          code: 'ignored_self_bot_event',
          reason: 'Bot-authored Telegram messages are suppressed to prevent automation loops.',
        }
      }
      scopeRef = `${input.chatId}`
      deliveryIdentity = `msg:${input.chatId}:${input.messageId}`
      actorName = input.senderUserId
      summary = truncateExcerpt(input.text)
      break
    }
  }

  const dedupeDigest = sha256Tuple([
    input.provider,
    input.workspaceId,
    scopeRef,
    deliveryIdentity,
    input.threadMode,
    targetThreadId,
  ])
  const dedupeKey = `${WEBHOOK_INGRESS_DEDUP_PREFIX}${input.provider}:${dedupeDigest}`
  const payloadFingerprint = sha256Tuple([
    input.provider,
    input.workspaceId,
    scopeRef,
    actorName,
    summary,
  ])

  return {
    ok: true,
    event: {
      provider: input.provider,
      workspaceId: input.workspaceId,
      botId: input.botId ?? null,
      environmentId,
      threadMode: input.threadMode,
      targetThreadId,
      dedupeKey,
      payloadFingerprint,
      scopeRef,
      actorName,
      summary,
      payloadTrust: 'untrusted_external_data',
      createsImplicitTask: false,
      exposesRun: false,
      receivedAtMs: input.receivedAtMs,
    },
  }
}

export interface WebhookIngressReceipt {
  readonly workspaceId: string
  readonly dedupeKey: string
  readonly payloadFingerprint: string
}

export type WebhookIngressReplayDecision =
  | { readonly action: 'accept_and_route'; readonly reason: 'new_delivery' }
  | { readonly action: 'suppress_duplicate'; readonly reason: 'duplicate_delivery' }
  | { readonly action: 'reject_conflict'; readonly reason: 'payload_or_workspace_mismatch' }

/**
 * Decide whether a normalized webhook event should be routed to its Thread,
 * suppressed as an idempotent redelivery, or rejected on payload/workspace conflict.
 */
export function evaluateWebhookIngressReplay(
  incoming: Pick<NormalizedWebhookThreadEvent, 'workspaceId' | 'dedupeKey' | 'payloadFingerprint'>,
  existing: WebhookIngressReceipt | null | undefined,
): WebhookIngressReplayDecision {
  if (!existing) {
    return { action: 'accept_and_route', reason: 'new_delivery' }
  }
  if (
    existing.dedupeKey !== incoming.dedupeKey
    || existing.workspaceId !== incoming.workspaceId
    || existing.payloadFingerprint !== incoming.payloadFingerprint
  ) {
    return { action: 'reject_conflict', reason: 'payload_or_workspace_mismatch' }
  }
  return { action: 'suppress_duplicate', reason: 'duplicate_delivery' }
}
