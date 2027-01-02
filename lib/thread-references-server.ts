import 'server-only'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { bots, issues, runPublications } from '@/lib/db/schema'
import { readEnv } from '@/lib/env/server'
import { safeErrorSummary } from './primitives/cleanup'

const dialect = new PgDialect()

/** #2941 item 2: a typed reference the composer attaches to a message. `id` is
 * the type's natural key — task: issue uuid, pr: the pull url, thread: thread
 * or legacy run uuid, bot: bot uuid, file: coding_workspace_mentions id — and `offset` is
 * the composer's caret anchor for UI round-trips only. */
const threadReference = z.object({
  type: z.enum(['file', 'task', 'pr', 'thread', 'bot']),
  id: z.string().min(1).max(2048),
  offset: z.number().int().min(0).optional(),
}).strict()
type ThreadReference = z.infer<typeof threadReference>

type ResolvedReference = ThreadReference & {
  state: 'ok' | 'broken'
  title: string | null
  detail: string | null
}

const broken = (ref: ThreadReference): ResolvedReference => ({ ...ref, state: 'broken', title: null, detail: null })

/** Resolve each reference against the person's own workspace data. Anything
 * deleted, out of scope or unreachable is 'broken' — never throws, so the
 * composer can show the marker and the send still decides what to do.
 * @internal */
export async function resolveThreadReferences(database: Pick<Pool, 'query'>,
  ownerId: string, workspaceId: string | null, refs: readonly ThreadReference[]): Promise<ResolvedReference[]> {
  const ids = refs.flatMap(ref => ref.type === 'thread' && z.guid().safeParse(ref.id).success ? [ref.id] : [])
  const threads = workspaceId && ids.length ? import('./conversation-directory').then(
    ({ directoryThreadReferences }) => directoryThreadReferences(database, ownerId, workspaceId, ids),
  ) : null
  return Promise.all(refs.map(async ref => {
    try {
      switch (ref.type) {
        case 'task': {
          if (!workspaceId) return broken(ref)
          const { rows: [row] } = await database.query<{ title: string; status: string; identifier: string | null }>(
            `SELECT title,status,"issuedIdentifier" AS identifier FROM issues WHERE id=$1 AND "workspaceId"=$2 AND content->'attrs'->'mikka'->>'deletedAt' IS NULL`, [ref.id, workspaceId])
          return row ? { ...ref, state: 'ok', title: row.title, detail: `${row.identifier ?? ''} ${row.status}`.trim() } : broken(ref)
        }
        case 'pr': {
          const stmt = dialect.sqlToQuery(sql`SELECT p."pullRequest"->>'title' AS title,p."pullRequest"->>'state' AS state FROM ${runPublications} p
            JOIN ${issues} i ON i.id=p."issueId"
            WHERE p."userId"=${ownerId} AND p."pullRequest"->>'url'=${ref.id} AND i."workspaceId"=${workspaceId} LIMIT 1`)
          const { rows: [row] } = await database.query<{ title: string | null; state: string | null }>(stmt.sql, stmt.params)
          return row ? { ...ref, state: 'ok', title: row.title, detail: row.state } : broken(ref)
        }
        case 'thread': {
          const row = (await threads)?.get(ref.id.toLowerCase())
          return row ? { ...ref, state: 'ok', title: row.title, detail: row.status } : broken(ref)
        }
        case 'bot': {
          if (!workspaceId || !z.guid().safeParse(ref.id).success) return broken(ref)
          const { withConversationWorkspace } = await import('./conversation-workspace')
          const stmt = dialect.sqlToQuery(sql`SELECT name,"archivedAt" FROM ${bots} WHERE id=${ref.id} AND "workspaceId"=${workspaceId} AND "ownerId"=${ownerId}`)
          const result = await withConversationWorkspace(ownerId, workspaceId, () => database.query<{ name: string; archivedAt: Date | null }>(stmt.sql, stmt.params))
          const bot = result?.rows[0]
          return bot ? { ...ref, state: 'ok', title: bot.name, detail: bot.archivedAt ? 'archived' : 'active' } : broken(ref)
        }
        case 'file': {
          const { rows: [row] } = await database.query<{ files: { path?: string; range?: { startLine?: number; endLine?: number } }[] }>(
            `SELECT files FROM coding_workspace_mentions WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "expiresAt">clock_timestamp()`,
            [ref.id, ownerId, workspaceId])
          if (!row) return broken(ref)
          const file = row.files?.[ref.offset ?? 0] ?? row.files?.[0]
          if (!file?.path) return broken(ref)
          const range = file.range?.startLine != null ? `:${file.range.startLine}${file.range.endLine != null ? `-${file.range.endLine}` : ''}` : ''
          return { ...ref, state: 'ok', title: `${file.path}${range}`, detail: `${row.files.length} file${row.files.length === 1 ? '' : 's'}` }
        }
      }
    } catch {
      return broken(ref)
    }
  }))
}

export type ResolvedStructuredMention = {
  kind: import('@mikka/protocol/slash-commands').StructuredMentionKind
  id: string
  state: 'ok' | 'broken'
  title: string | null
  detail: string | null
}

async function resolvePathMention(
  database: Pick<Pool, 'query'>,
  ownerId: string,
  workspaceId: string | null,
  { kind, id, label }: { kind: 'file' | 'folder'; id: string; label?: string },
): Promise<ResolvedStructuredMention | null> {
  const clean = id.trim()
  if (kind === 'file' && z.guid().safeParse(clean).success) {
    const [res] = await resolveThreadReferences(database, ownerId, workspaceId, [{ type: 'file', id }])
    return res?.state === 'ok' ? { kind, id, state: 'ok', title: res.title, detail: res.detail } : null
  }
  if (!clean || clean.startsWith('/') || clean.includes('..') || clean.includes('\0')) return null
  return { kind, id: clean, state: 'ok', title: label ?? clean, detail: kind }
}

async function loadVerifiedSlackChannels(
  ownerId: string,
  workspaceId: string | null,
): Promise<readonly { id: string; name: string }[] | null> {
  try {
    const app = readEnv('SLACK_APP_ID')?.trim()
    if (!app || !workspaceId) return null
    const { slackInstallationChannels } = await import('@/lib/slack/automation-channels')
    return await slackInstallationChannels(app, ownerId, workspaceId)
  } catch (error) {
    console.warn('[thread-references] slack channel lookup failed', safeErrorSummary(error))
    return null
  }
}

/**
 * Resolve typed `mentions[]` sent alongside composer text (#3333).
 * Never throws per mention; unavailable or cross-tenant entities stay `'broken'`.
 */
export async function resolveStructuredMentions(
  database: Pick<Pool, 'query'>,
  ownerId: string,
  workspaceId: string | null,
  mentions: readonly import('@mikka/protocol/slash-commands').StructuredMention[],
  options?: {
    slackChannels?: readonly { id: string; name: string }[] | null
    runtimeSkills?: readonly { name: string; description?: string }[]
  },
): Promise<ResolvedStructuredMention[]> {
  const unique = mentions.filter(
    (m, idx, arr) => arr.findIndex(o => o.kind === m.kind && o.id === m.id) === idx,
  )
  let slackChannelsPromise: Promise<readonly { id: string; name: string }[] | null> | null = null
  const readVerifiedSlackChannels = () => {
    if (options && 'slackChannels' in options) return Promise.resolve(options.slackChannels ?? null)
    slackChannelsPromise ??= loadVerifiedSlackChannels(ownerId, workspaceId)
    return slackChannelsPromise
  }
  const runtimeSkillByLower = new Map<string, { name: string; description?: string }>()
  for (const skill of options?.runtimeSkills ?? []) {
    const normalized = skill.name.trim().replace(/^\/+/, '').toLowerCase()
    if (normalized) runtimeSkillByLower.set(normalized, skill)
  }
  return Promise.all(unique.map(async (m): Promise<ResolvedStructuredMention> => {
    const fail: ResolvedStructuredMention = { kind: m.kind, id: m.id, state: 'broken', title: m.label ?? null, detail: null }
    try {
      switch (m.kind) {
        case 'task': {
          if (!workspaceId) return fail
          const { resolveMessageReferences } = await import('@/lib/message-references')
          const [resolvedTask] = await resolveMessageReferences({ userId: ownerId, workspaceId }, `[[issue:${m.id}]]`)
          if (!resolvedTask || resolvedTask.unavailable) return fail
          return {
            kind: 'task',
            id: m.id,
            state: 'ok',
            title: resolvedTask.title ?? m.label ?? m.id,
            detail: `${resolvedTask.identifier ?? ''} ${resolvedTask.status ?? ''}`.trim() || null,
          }
        }
        case 'pr':
        case 'thread':
        case 'bot': {
          const [res] = await resolveThreadReferences(database, ownerId, workspaceId, [{ type: m.kind, id: m.id }])
          if (m.kind === 'bot' && res?.detail !== 'active') return fail
          return res ? { kind: m.kind, id: m.id, state: res.state, title: res.title, detail: res.detail } : fail
        }
        case 'file':
        case 'folder':
          return await resolvePathMention(database, ownerId, workspaceId, { kind: m.kind, id: m.id, label: m.label }) ?? fail
        case 'chat': {
          if (!workspaceId) return fail
          const { rows: [row] } = await database.query<{ title: string | null }>(
            `SELECT c.title FROM conversations c JOIN conversation_members cm ON cm."conversationId"=c.id
             WHERE c.id=$1 AND c."workspaceId"=$2 AND cm."memberType"='user' AND cm."memberId"=$3 AND cm."leftAt" IS NULL LIMIT 1`,
            [m.id, workspaceId, ownerId],
          )
          return row ? { kind: 'chat', id: m.id, state: 'ok', title: row.title ?? m.label ?? m.id, detail: 'chat' } : fail
        }
        case 'person': {
          if (!workspaceId) return fail
          const { rows: [row] } = await database.query<{ name: string | null }>(
            `SELECT u.name FROM member mem JOIN "user" u ON u.id=mem."userId" WHERE mem."organizationId"=$1 AND u.id=$2 LIMIT 1`,
            [workspaceId, m.id],
          )
          return row ? { kind: 'person', id: m.id, state: 'ok', title: row.name ?? m.label ?? m.id, detail: 'member' } : fail
        }
        case 'device': {
          const { rows: [row] } = await database.query<{ name: string; kind: string }>(
            `SELECT name, kind FROM devices WHERE id=$1 AND "ownerId"=$2 AND "removedAt" IS NULL LIMIT 1`,
            [m.id, ownerId],
          )
          return row ? { kind: 'device', id: m.id, state: 'ok', title: row.name, detail: row.kind } : fail
        }
        case 'subagent': {
          const { rows: [row] } = await database.query<{ name: string | null; title: string | null; status: string }>(
            `SELECT name, title, status FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "threadRelation"='subagent' AND "deletedAt" IS NULL LIMIT 1`,
            [m.id, ownerId],
          )
          return row ? { kind: 'subagent', id: m.id, state: 'ok', title: row.name ?? row.title ?? m.label ?? m.id, detail: row.status } : fail
        }
        case 'plugin':
        case 'skill': {
          const { rows: [row] } = await database.query<{ name: string; slug: string; source: string }>(
            `SELECT name, slug, source FROM personal_skills WHERE user_id=$1 AND enabled=true AND (id::text=$2 OR lower(slug)=lower($2) OR lower(name)=lower($2)) LIMIT 1`,
            [ownerId, m.id],
          )
          if (row) return { kind: m.kind, id: m.id, state: 'ok', title: row.name, detail: row.slug }
          if (m.kind === 'skill') {
            const runtimeSkill = runtimeSkillByLower.get(m.id.trim().replace(/^\/+/, '').toLowerCase())
            if (runtimeSkill) {
              return { kind: 'skill', id: runtimeSkill.name, state: 'ok', title: runtimeSkill.name, detail: runtimeSkill.description || 'skill' }
            }
          }
          return fail
        }
        case 'slack_channel': {
          const channels = await readVerifiedSlackChannels()
          const matched = channels?.find(c => c.id === m.id)
          if (!matched) return fail
          const name = matched.name.replace(/^#/, '')
          return { kind: 'slack_channel', id: matched.id, state: 'ok', title: `#${name}`, detail: `channel ${matched.id}` }
        }
      }
    } catch {
      return fail
    }
  }))
}

/** Format resolved structured mentions as a concise context block. */
export function expandStructuredMentions(resolved: readonly ResolvedStructuredMention[]): string {
  if (!resolved.length) return ''
  const lines = resolved.map(r => r.state === 'ok'
    ? `- [${r.kind}] ${r.title ?? r.id}${r.detail ? ` (${r.detail})` : ''}`
    : `- [${r.kind}] <unavailable>`)
  return `<mentions>\n${lines.join('\n')}\n</mentions>\n\n`
}
