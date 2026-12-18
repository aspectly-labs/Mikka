import 'server-only'
import { createHash } from 'node:crypto'
import { AuthenticationError, NotFoundError, RateLimitError, SandboxNotFoundError, ServiceBusyError } from 'e2b'
import { runtimeEnv } from '@/lib/env/server'
import { byoE2BKeyEnabled, E2BKeyError, type E2BKeyErrorCode } from './flag'
import { cloudTemplateKindSchema, cloudTemplateModels, cloudTemplateOrigin, type CloudTemplateKind } from '../cloud-template-models'
import { e2bTemplateForSize, type E2BMachineSize } from '../cloud-computer/e2b-template-pricing'
import { isCloudEdition } from '../edition'

type Env = Readonly<Record<string, string | undefined>>

export function environmentSnapshotApiKey(env: Env = runtimeEnv()): string {
  const key = env.E2B_API_KEY?.trim()
  if (!key) throw new E2BKeyError('e2b_key_missing', 'Instance E2B API key required')
  return key
}

/** A configured team ID survives credential rotation. Without one, fail closed on a key change. */
export function environmentSnapshotScope(env: Env = runtimeEnv()): string {
  const team = env.E2B_TEAM_ID?.trim()
  if (team) return 'team:' + team
  const key = env.E2B_API_KEY?.trim()
  return key ? 'key:' + createHash('sha256').update(key).digest('hex') : 'unconfigured'
}

/** Credential lookup for callers without an existing provider resource. */
export async function e2bApiKey(ownerId: string, _platformMissing: string, env: Env = runtimeEnv()): Promise<string> {
  if (!byoE2BKeyEnabled(env) || env.E2B_API_KEY?.trim()) return environmentSnapshotApiKey(env)
  return (await import('./e2b')).getUserE2BApiKey(ownerId, env)
}

/**
 * Who owns a sandbox, from its own record (a bot's cloud computer or a thread machine), so a
 * person opening it never lends their key to someone else's sandbox. Null when it is not ours.
 */
export async function sandboxKeyOwner(workspaceId: string, sandboxId: string): Promise<string | null> {
  const { pool } = await import('@/lib/db')
  const { rows } = await pool.query<{ ownerId: string }>(`SELECT "ownerId" FROM cloud_machines WHERE "sandboxId"=$1 AND "workspaceId"=$2
    UNION ALL SELECT "ownerId" FROM thread_machines WHERE "sandboxId"=$1 AND "workspaceId"=$2 LIMIT 1`, [sandboxId, workspaceId])
  return rows[0]?.ownerId ?? null
}

function selectedTemplate(kind: CloudTemplateKind, variable: string, env: Env): string {
  const selected = env[variable] || kind
  if (selected === kind) {
    if (isCloudEdition(env)) throw new E2BKeyError('e2b_template_unavailable', 'Verified additive runtime template required')
    return selected
  }
  const release = cloudTemplateModels(env)?.templates[kind]
  if (!release || release.templateId !== selected || release.baseTemplate !== kind || release.preinstalled !== true)
    throw new E2BKeyError('e2b_template_unavailable', 'Verified additive runtime template required')
  return selected
}

/** New Bot computers use the verified additive official-desktop release. */
export function computerTemplate(env: Env = runtimeEnv()): string {
  return selectedTemplate('desktop', 'E2B_BYO_COMPUTER_TEMPLATE', env)
}

/** Which variable names a task machine's template, by the run's harness (decision 2026-11-01-2335). */
const TASK_TEMPLATE_ENV = { claude_code: 'E2B_CLAUDE_TEMPLATE', codex: 'E2B_CODEX_TEMPLATE' } as const

/** New repository tasks use their harness's verified additive image. */
export function taskTemplate(harness: string, env: Env = runtimeEnv()): string {
  const key = Object.hasOwn(TASK_TEMPLATE_ENV, harness) ? TASK_TEMPLATE_ENV[harness as keyof typeof TASK_TEMPLATE_ENV] : undefined
  if (!key) throw new E2BKeyError('e2b_template_unavailable', 'Official task template required')
  const official = harness === 'codex' ? 'codex' : 'claude'
  return selectedTemplate(official, key, env)
}

/** Hosted and plan-limited task tiers use the verified release inventory. */
export function sizedTaskTemplate(harness: string, size?: E2BMachineSize, env: Env = runtimeEnv(), requireVerifiedHardware = false): string {
  const medium = taskTemplate(harness, env)
  if ((!isCloudEdition(env) && !requireVerifiedHardware) || !size) return medium
  const variant = e2bTemplateForSize(harness === 'codex' ? 'codex' : 'claude', size, env)
  if (!variant || (isCloudEdition(env) && cloudTemplateKindSchema.safeParse(variant).success))
    throw new E2BKeyError('e2b_template_unavailable', 'Verified E2B compute tier required')
  return variant
}

/** Admission check for a template already selected by a caller. Cloud never
 * allocates the mutable official bases as ordinary production machines; their
 * additive release rows are the only verified current templates. Community
 * installations retain the official bases for self-hosted compatibility. */
export function verifiedRuntimeTemplate(templateId: string, env: Env = runtimeEnv()): boolean {
  const origin = cloudTemplateOrigin(templateId, env)
  return origin !== null && (!isCloudEdition(env) || origin.preinstalled)
}

const status = (error: unknown): number | undefined => {
  const value = error && typeof error === 'object' ? (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode : undefined
  return typeof value === 'number' ? value : undefined
}

/** Classifies an E2B SDK error. `creating` = Sandbox.create, where a 404 means the template is not usable by this key. */
export function classifyE2BError(error: unknown, creating: boolean): E2BKeyErrorCode | null {
  if (error instanceof E2BKeyError) return error.code
  const code = status(error)
  if (error instanceof AuthenticationError || code === 401 || code === 403) return 'e2b_key_invalid'
  if (error instanceof RateLimitError || code === 429) return 'e2b_limit_reached'
  if (error instanceof ServiceBusyError || code !== undefined && code >= 500) return 'e2b_unavailable'
  if (creating && !(error instanceof SandboxNotFoundError) && (error instanceof NotFoundError || code === 404)) return 'e2b_template_unavailable'
  return null
}

const CARD_CODE = { e2b_key_invalid: 'invalid', e2b_limit_reached: 'rate_limited', e2b_template_unavailable: 'template_unavailable' } as const

/**
 * Maps key / quota / template failures to E2BKeyError{code} and records the
 * failure on the settings card (lastErrorCode). Never logs the key or the response body.
 * Unclassified failures are rethrown.
 */
export async function withE2BErrors<T>(ownerId: string, creating: boolean, run: () => Promise<T>, _env: Env = runtimeEnv()): Promise<T> {
  try { return await run() } catch (error) {
    if (error instanceof E2BKeyError) throw error
    const code = classifyE2BError(error, creating)
    if (!code) throw error
    if (byoE2BKeyEnabled(_env) && !_env.E2B_API_KEY?.trim() && code in CARD_CODE) await (await import('./e2b')).recordE2BKeyError(ownerId, CARD_CODE[code as keyof typeof CARD_CODE]).catch(() => undefined)
    throw Object.assign(new E2BKeyError(code), { cause: error })
  }
}
