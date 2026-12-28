import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { B64URL_43, loopbackReturn } from './loopback'

/**
 * Plugins (Composio) from the desktop app: like the GitHub link
 * (lib/github/connect-intent.ts), the authorization runs in the system
 * browser and the app takes the return on its own loopback listener
 * (RFC 8252 §7.3). The one-time token names the app's account and where to
 * return, so the browser's own session no longer decides anything. It is
 * single use, lives ten minutes, and is stored only as a hash. Composio keeps
 * the credentials; the intent carries none.
 */
const COMPOSIO_INTENT_TTL_MS = 10 * 60_000
const TOKEN = /^coi_[A-Za-z0-9_-]{43}$/
const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const isComposioIntentToken = (value: unknown): value is string => typeof value === 'string' && TOKEN.test(value)

type Query = Pick<Pool, 'query'>

export type ComposioIntent = {
  tokenHash: string
  userId: string
  toolkit: string
  replaceAccountId: string | null
  returnTo: string
  returnState: string | null
  authConfigId: string | null
  linkId: string | null
  providerUrl: string | null
}

/** A desktop app that can take the return on its loopback: where to return and the state its listener expects. */
export function composioLoopback(value: unknown): { returnTo: string; returnState: string } | null {
  if (!value || typeof value !== 'object') return null
  const { returnTo, returnState } = value as Record<string, unknown>
  const to = loopbackReturn(returnTo)
  if (!to || typeof returnState !== 'string' || !B64URL_43.test(returnState)) return null
  return { returnTo: to, returnState }
}

/** A new token for the signed-in app's own account and one link: a toolkit to connect, or an account to reconnect. */
export async function createComposioConnectIntent(
  query: Query,
  input: { userId: string; toolkit: string; replaceAccountId: string | null; returnTo: string; returnState: string | null; authConfigId?: string | null },
  now = new Date(),
) {
  const token = `coi_${randomBytes(32).toString('base64url')}`
  await query.query('DELETE FROM composio_connect_intents WHERE "userId"=$1 AND "expiresAt" < $2', [input.userId, now])
  await query.query(
    'INSERT INTO composio_connect_intents ("tokenHash","userId","toolkit","replaceAccountId","returnTo","returnState","expiresAt","authConfigId") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [hash(token), input.userId, input.toolkit, input.replaceAccountId, input.returnTo, input.returnState, new Date(now.getTime() + COMPOSIO_INTENT_TTL_MS), input.authConfigId ?? null],
  )
  return { token }
}

/** The browser opened the link: the intent it names, however stale — its returnTo can still say why it failed. */
export async function readComposioConnectIntent(query: Query, token: unknown): Promise<ComposioIntent | null> {
  if (!isComposioIntentToken(token)) return null
  const { rows: [row] } = await query.query<ComposioIntent>(
    'SELECT "tokenHash","userId","toolkit","replaceAccountId","returnTo","returnState","authConfigId","linkId","providerUrl" FROM composio_connect_intents WHERE "tokenHash"=$1',
    [hash(token)],
  )
  return row ?? null
}

/** Starts the link exactly once while the token lives; null when it is spent or dead. */
export async function claimComposioConnectIntent(query: Query, token: unknown, now = new Date()): Promise<ComposioIntent | null> {
  if (!isComposioIntentToken(token)) return null
  const { rows: [row] } = await query.query<ComposioIntent>(
    'UPDATE composio_connect_intents SET "usedAt"=$2 WHERE "tokenHash"=$1 AND "usedAt" IS NULL AND "expiresAt" > $2 RETURNING "tokenHash","userId","toolkit","replaceAccountId","returnTo","returnState","authConfigId","linkId","providerUrl"',
    [hash(token), now],
  )
  return row ?? null
}

/** Composio's connect page gave the link's connected account id; the shared callback looks the intent up by it. The provider's
 * own redirect is kept as well: a duplicated browser navigation to the connect URL (a sign-in round trip travels two ways
 * at once) re-reads it instead of burning the single-use intent on a spent-token failure. */
export async function linkComposioConnectIntent(query: Query, tokenHash: string, linkId: string, providerUrl: string): Promise<void> {
  await query.query('UPDATE composio_connect_intents SET "linkId"=$2,"providerUrl"=$3 WHERE "tokenHash"=$1', [tokenHash, linkId, providerUrl])
}

/** A request that lost the claim to its own duplicate waits a beat for the winner to record the provider's redirect.
 * Only an intent claimed moments ago can still have a twin in flight; after that the token is spent and answers failed. */
export async function linkedComposioConnectIntent(query: Query, tokenHash: string, now = new Date()): Promise<ComposioIntent | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 300))
    const { rows: [row] } = await query.query<ComposioIntent>(
      'SELECT "tokenHash","userId","toolkit","replaceAccountId","returnTo","returnState","authConfigId","linkId","providerUrl" FROM composio_connect_intents WHERE "tokenHash"=$1 AND "linkId" IS NOT NULL AND "providerUrl" IS NOT NULL AND "usedAt" > $2',
      [tokenHash, new Date(now.getTime() - 60_000)],
    )
    if (row) return row
  }
  return null
}

/** The callback names the connected account it completed: the live intent it belongs to, if any. */
export async function composioConnectIntentByLink(query: Query, linkId: string, now = new Date()): Promise<ComposioIntent | null> {
  const { rows: [row] } = await query.query<ComposioIntent>(
    'SELECT "tokenHash","userId","toolkit","replaceAccountId","returnTo","returnState","authConfigId","linkId","providerUrl" FROM composio_connect_intents WHERE "linkId"=$1 AND "usedAt" IS NOT NULL AND "expiresAt" > $2',
    [linkId, now],
  )
  return row ?? null
}

/** Claim the verified provider account once, before any default/name or old account changes. */
export async function consumeHostedComposioIntent(query: Query, token: string, userId: string, accountId: string, now = new Date()) {
  if (!isComposioIntentToken(token)) return false
  const result = await query.query('DELETE FROM composio_connect_intents WHERE "tokenHash"=$1 AND "userId"=$2 AND "linkId"=$3 AND "authConfigId" IS NOT NULL AND "usedAt" IS NOT NULL AND "expiresAt">$4', [hash(token), userId, accountId, now])
  return result.rowCount === 1
}

/** The browser target is a fixed in-app Settings page. Only the native path receives a loopback state. */
export function composioIntentReturn(intent: Pick<ComposioIntent, 'returnTo'|'returnState'>, result: string, page: string) {
  const target = intent.returnState === null ? new URL(page) : new URL(intent.returnTo)
  if (intent.returnState === null) target.searchParams.set('composio', result)
  else {
    target.searchParams.set('state', intent.returnState)
    target.searchParams.set('result', result)
  }
  return target
}
