import 'server-only'
import type { Pool } from 'pg'
import { readOwnedThread } from './thread-lifecycle-owner'
import { readThreadMachinePlacement } from './thread-machine-view'

/** A recent sample of the live sandbox's load, read without waking it (as the review's machine-metrics route). */
export type ThreadMachineMetrics = { at: string; cpuCount: number; cpuUsedPct: number; memUsed: number; memTotal: number; diskUsed: number; diskTotal: number }

/**
 * The latest sample of the live run's E2B sandbox over the last five minutes, or null when the thread is not the
 * owner's, runs elsewhere (a computer, a Cloudflare task machine), or has no running sandbox. It reads the provider's
 * recorded metrics and never connects to or wakes the sandbox.
 */
export async function readThreadMachineMetrics(
  pool: Pick<Pool, 'query'>,
  input: { ownerId: string; workspaceId: string; runId: string },
  read: (ownerId: string, sandboxId: string, start: Date, end: Date) => Promise<readonly unknown[]>,
): Promise<ThreadMachineMetrics | null> {
  const chain = await readOwnedThread(pool, input)
  if (!chain) return null
  const placement = await readThreadMachinePlacement(pool, input.ownerId, chain.attempts.map(attempt => attempt.runId))
  const cloud = placement?.machine.kind === 'cloud' ? placement.machine.cloud : null
  const { hostedSnapshot } = await import('./cloud-computer/sponsored-task')
  if (!cloud || placement?.machine.state !== 'running' || cloud.template === hostedSnapshot) return null
  const end = new Date()
  const start = new Date(Math.max(end.getTime() - 5 * 60_000, Date.parse(cloud.createdAt) || end.getTime()))
  if (start >= end) return null
  let latest: ThreadMachineMetrics | null = null
  for (const row of await read(input.ownerId, cloud.sandboxId, start, end)) {
    const sample = metricSample(row)
    if (sample && (!latest || sample.at > latest.at)) latest = sample
  }
  return latest
}

function metricSample(row: unknown): ThreadMachineMetrics | null {
  if (!row || typeof row !== 'object') return null
  const value = row as Record<string, unknown>
  const count = (key: string) => typeof value[key] === 'number' && Number.isFinite(value[key]) && (value[key] as number) >= 0 ? value[key] as number : null
  const at = value.timestamp instanceof Date ? value.timestamp : typeof value.timestamp === 'string' ? new Date(value.timestamp) : null
  const fields = { cpuCount: count('cpuCount'), cpuUsedPct: count('cpuUsedPct'), memUsed: count('memUsed'), memTotal: count('memTotal'), diskUsed: count('diskUsed'), diskTotal: count('diskTotal') }
  if (!at || Number.isNaN(at.getTime()) || Object.values(fields).some(field => field === null)) return null
  return { at: at.toISOString(), ...fields as { [K in keyof typeof fields]: number } }
}

export type BotChatUpload = { id: string; name: string; mediaType: string; size: number; createdAt: string }

/**
 * The files the person sent in their chat with a Bot, newest first, for the Files tab's Uploads view in a Bot's chat
 * (which has no machine of its own: each thread it dispatches gets one). Null when the Bot is not in `workspaceId`;
 * only the person's own uploads are read, so a teammate's chat with the same Bot stays theirs.
 */
export async function readBotChatUploads(
  pool: Pick<Pool, 'query'>,
  input: { ownerId: string; workspaceId: string; botId: string },
): Promise<BotChatUpload[] | null> {
  const { rows: [bot] } = await pool.query<{ id: string }>('SELECT id FROM bots WHERE id=$1 AND "workspaceId"=$2', [input.botId, input.workspaceId])
  if (!bot) return null
  const { rows } = await pool.query<{ id: string; name: string; mediaType: string; size: number; createdAt: Date }>(
    `SELECT id::text,name,"mediaType",size,"createdAt" FROM chat_attachments
      WHERE "botId"=$1 AND "userId"=$2 AND "foremanDraftId" IS NULL AND state='ready' AND "removedAt" IS NULL AND "usedAt" IS NOT NULL
      ORDER BY "createdAt" DESC,id LIMIT 200`, [input.botId, input.ownerId])
  return rows.map(row => ({ id: row.id, name: row.name, mediaType: row.mediaType, size: row.size, createdAt: row.createdAt.toISOString() }))
}
