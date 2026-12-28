import 'server-only'
import { pool } from '@/lib/db'
import { installationCredential } from './installation-store'

type SlackChannelOption = { id: string; name: string; private: boolean }
const PAGES = 5

/**
 * 自动化 Slack triggers: the channels the workspace's Slack installation can see (public ones and the private ones the
 * Bot was invited to), for a person who is a member of that installation; null when they are not, or nothing is installed.
 * Slack itself unreachable throws.
 */
export async function slackInstallationChannels(app: string, owner: string, workspace: string, send: typeof fetch = fetch, team?: string): Promise<SlackChannelOption[] | null> {
  let token: string
  try { token = await installationCredential(pool, { app, owner, workspace, team }, { settings: true }) }
  catch (error) { if (error instanceof Error && error.message === 'slackInstallNotAuthorized') return null; throw error }
  const channels: SlackChannelOption[] = []
  let cursor = ''
  for (let page = 0; page < PAGES; page++) {
    const url = new URL('https://slack.com/api/conversations.list')
    url.search = new URLSearchParams({ types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) }).toString()
    const response = await send(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
    const body = await response.json() as { ok?: boolean; error?: string; channels?: { id?: unknown; name?: unknown; is_private?: unknown }[]; response_metadata?: { next_cursor?: string } }
    if (!response.ok || !body.ok) throw new Error(`slackChannelsUnavailable:${body.error ?? response.status}`)
    for (const channel of body.channels ?? []) {
      if (typeof channel.id === 'string' && typeof channel.name === 'string') channels.push({ id: channel.id, name: channel.name, private: channel.is_private === true })
    }
    cursor = body.response_metadata?.next_cursor ?? ''
    if (!cursor) break
  }
  return channels.sort((a, b) => a.name.localeCompare(b.name))
}
