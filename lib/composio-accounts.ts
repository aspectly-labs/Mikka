import { z } from 'zod'

// What the plugins page shows for a Composio connected account, and the few
// rules around it, kept free of the SDK so they can be tested on their own.

// Which apps exist is Composio's live toolkit list (lib/plugins/catalog.ts);
// nothing here names the apps a person may list, connect, govern or call.

/**
 * Composio statuses that are not an account the person has: a link that was
 * opened and never finished (INITIALIZING, INITIATED) or one that was already
 * disconnected (REVOKED).
 */
const HIDDEN_STATUSES = new Set(['INITIALIZING', 'INITIATED', 'REVOKED'])

export type ConnectedAccountView<Toolkit extends string = string> = {
  id: string
  toolkit: Toolkit
  /** Composio status: ACTIVE, INACTIVE, EXPIRED or FAILED once hidden ones are dropped. */
  status: string
  /** Composio's own switch (`isDisabled`). Disabled accounts are skipped by actions and triggers. */
  enabled: boolean
  alias: string | null
  createdAt: string
  /** The provider's email, read once when the account was connected. */
  email: string | null
  /** The account bots use for this toolkit (see `pickDefaultAccountId`). */
  isDefault: boolean
}

export type ComposioListedAccount = {
  id: string
  status: string
  isDisabled: boolean
  alias?: string | null
  createdAt: string
  toolkit: { slug: string }
}

/** A Composio toolkit slug as the catalog lists them (lower case, digits, `_`). */
export const TOOLKIT_SLUG = /^[a-z][a-z0-9_]{0,63}$/
export const isToolkitSlug = (value: unknown): value is string => typeof value === 'string' && TOOLKIT_SLUG.test(value)
/** Mikka's own integrations whose accounts and tools never go through Composio. */
export const OWN_INTEGRATIONS: ReadonlySet<string> = new Set(['github', 'linear', 'telegram'])
/**
 * Integrations with a dedicated primary row on Settings › Integrations.
 * Includes `slack`, which pairs Mikka's native workspace Slack bot with optional
 * Composio Slack OAuth accounts shown inside the Slack sub-view.
 */
export const NATIVE_INTEGRATION_ROWS: ReadonlySet<string> = new Set([...OWN_INTEGRATIONS, 'slack'])
/** Any Composio toolkit Mikka reaches through Composio: a well-formed slug that is not one of Mikka's own integrations. */
export const isComposioToolkitSlug = (value: unknown): value is string => isToolkitSlug(value) && !OWN_INTEGRATIONS.has(value)
/** Connected Composio apps shown in secondary connected-app lists (excludes primary native rows including Slack). */
export const isSecondaryConnectedApp = (value: unknown): value is string => isToolkitSlug(value) && !NATIVE_INTEGRATION_ROWS.has(value)

/**
 * The account as the page shows it, or null when its toolkit is malformed or
 * one of Mikka's own integrations, or it is not a real account yet. Only these fields leave the server; credentials in
 * `state` and `data` never do.
 */
export function toConnectedAccountView(account: ComposioListedAccount): ConnectedAccountView<string> | null {
  if (!isComposioToolkitSlug(account.toolkit.slug) || HIDDEN_STATUSES.has(account.status)) return null
  const alias = account.alias?.trim() || null
  return { id: account.id, toolkit: account.toolkit.slug, status: account.status, enabled: !account.isDisabled, alias, createdAt: account.createdAt, email: null, isDefault: false }
}

type DefaultCandidate = Pick<ComposioListedAccount, 'id' | 'status' | 'isDisabled'>

/**
 * The account bots use for one toolkit: the one the person chose with 设为默认
 * while it is usable (ACTIVE and on). With no choice, a sole usable account
 * is unambiguous; otherwise require a selection rather than changing identity.
 */
export function pickDefaultAccountId(accounts: DefaultCandidate[], chosenId: string | null | undefined) {
  const usable = accounts.filter(account => account.status === 'ACTIVE' && !account.isDisabled)
  if (chosenId) return usable.some(account => account.id === chosenId) ? chosenId : null
  return usable.length === 1 ? usable[0].id : null
}

export type ComposioAccountRecord = {
  accountId: string
  toolkit?: string
  email: string | null
  /** The provider was asked for the email (found or not), so it is not asked again. */
  emailChecked: boolean
  /** The last time the provider was asked, final answer or not; null when never. */
  lastAttemptAt: Date | null
  isDefault: boolean
  /** The provider refused the person's authorization while Composio still lists the account as ACTIVE. */
  needsReconnect?: boolean
}

// Older records have only an account ID. Keep the first matching choice even
// when it is no longer usable, so another connection never takes its place.
export function effectiveDefault(toolkit: string, own: DefaultCandidate[], records: ComposioAccountRecord[]) {
  const chosen = records.find(record => record.isDefault && (record.toolkit === toolkit || own.some(item => item.id === record.accountId)))
  return pickDefaultAccountId(own, chosen?.accountId)
}

/**
 * Adds what Mikka stores (email, chosen default) to the accounts Composio
 * listed. An account the provider refused shows as Composio's own EXPIRED,
 * so the list offers the same reconnect it gives an expired one.
 */
export function withAccountRecords(accounts: ConnectedAccountView<string>[], records: ComposioAccountRecord[]): ConnectedAccountView<string>[] {
  const byId = new Map(records.map(record => [record.accountId, record]))
  const defaults = new Map<string, string | null>()
  for (const [toolkit, group] of Map.groupBy(accounts, account => account.toolkit)) {
    const candidates = group.map(({ id, status, enabled }) => ({ id, status, isDisabled: !enabled }))
    defaults.set(toolkit, effectiveDefault(toolkit, candidates, records))
  }
  return accounts.map(account => ({
    ...account,
    ...(account.status === 'ACTIVE' && byId.get(account.id)?.needsReconnect ? { status: 'EXPIRED' } : {}),
    email: byId.get(account.id)?.email ?? null,
    isDefault: defaults.get(account.toolkit) === account.id,
  }))
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

/** A plain, lower-cased email address, or null for anything else. */
export function sanitizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && EMAIL.test(email) ? email : null
}

function field(value: unknown, ...path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

export type ProviderIdentity = { endpoint: string; headers?: Record<string, string>; email: (data: unknown) => unknown }

/**
 * Where a provider says who the account is, read through Composio's proxy
 * with the account's own token. An optional enhancement for the apps below
 * (the account list shows their email); every other toolkit connects and
 * works the same without one. Slack needs two calls: auth.test for the user
 * id, then users.info for that user's email (needs users:read.email).
 */
export const PROVIDER_IDENTITY: Readonly<Record<string, ProviderIdentity>> = {
  googledrive: { endpoint: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', email: data => field(data, 'user', 'emailAddress') },
  gmail: { endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile', email: data => field(data, 'emailAddress') },
  // The primary calendar's id is the account's email address.
  googlecalendar: { endpoint: 'https://www.googleapis.com/calendar/v3/calendars/primary', email: data => field(data, 'id') },
  notion: { endpoint: 'https://api.notion.com/v1/users/me', headers: { 'Notion-Version': '2022-06-28' }, email: data => field(data, 'bot', 'owner', 'user', 'person', 'email') },
  slack: { endpoint: 'https://slack.com/api/auth.test', email: data => field(data, 'user_id') },
}

/** The provider's identity lookup for a toolkit, or null when Mikka has none for it. */
export const providerIdentity = (toolkit: string): ProviderIdentity | null => Object.hasOwn(PROVIDER_IDENTITY, toolkit) ? PROVIDER_IDENTITY[toolkit] : null

/** The provider could not give a final answer (429, 5xx, 401…); ask again later. */
export class ComposioEmailLookupError extends Error {
  constructor(readonly status: number) {
    super(`Provider answered ${status}`)
    this.name = 'ComposioEmailLookupError'
  }
}

/**
 * Only a successful HTTP response is a final answer. In particular, Google
 * also uses 403 for temporary quota failures, so it cannot mean "no email".
 * Failures are retried after the caller's cooldown.
 */
export function providerAnswer(status: number, data: unknown): unknown {
  if (status >= 200 && status < 300) return data
  throw new ComposioEmailLookupError(status)
}

/** Slack reports API errors inside HTTP 200. Never cache one as "no email". */
export function slackAnswer(data: unknown): unknown {
  if (field(data, 'ok') !== true) throw new ComposioEmailLookupError(200)
  return data
}

export const SLACK_USER_INFO = 'https://slack.com/api/users.info'
export const slackUserEmail = (data: unknown) => field(data, 'user', 'profile', 'email')
export const slackUserId = (value: unknown) => typeof value === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(value) ? value : null

/**
 * A path in this app to come back to after Composio's connect page, without
 * the base path: same origin, not an API route, at most 512 characters.
 * Hash dropped. Null when the value is anything else.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || [...value].some(char => char.charCodeAt(0) < 0x20)) return null
  const url = URL.parse(value, 'https://mikka.invalid')
  if (url?.origin !== 'https://mikka.invalid' || /^\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?api(?:\/|$)/.test(url.pathname)) return null
  return `${url.pathname}${url.search}`
}

/** Connect and reconnect both go to Composio's hosted connect page, over HTTPS. */
export function composioConnectRedirect(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'connect.composio.dev' ? url : null
  } catch {
    return null
  }
}

const accountAliasSchema = z.string().trim().min(1).max(60)

export const accountUpdateSchema = z.union([
  z.object({ accountId: z.string().trim().min(1).max(255), enabled: z.boolean() }).strict(),
  z.object({ accountId: z.string().trim().min(1).max(255), alias: accountAliasSchema }).strict(),
  z.object({ accountId: z.string().trim().min(1).max(255), default: z.literal(true) }).strict(),
])

/** Composio refuses an alias another of the person's accounts on that toolkit already has. */
export function isDuplicateAliasError(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const { status, message } = error as { status?: unknown; message?: unknown }
  return status === 409 || (typeof message === 'string' && /alias/i.test(message) && /(unique|already|exist|duplicate|taken|conflict)/i.test(message))
}

/** Complete the person's explicit disconnect before forgetting local metadata.
 * No HTTP-status-based fallback may choose another destructive operation. */
export async function disconnectAndForgetAccount(deps: {
  disconnect: () => Promise<unknown>
  forget: () => Promise<unknown>
}) {
  await deps.disconnect()
  await deps.forget()
}
