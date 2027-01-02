import 'server-only'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { bots as botsTable } from '@/lib/db/schema'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { messageReferences, type MessageReference } from '@/lib/composer-references'

/**
 * What a typed reference in a person's message points at, as the reader may see
 * it (#2941). Tasks and threads resolve through the Coordinator's citation reader
 * (lib/coordinator/store.ts citationSources), which applies task visibility and
 * run ownership in the message's workspace; an independent chat needs an active
 * membership in it. A pull request is its URL and is never looked up here.
 */
export type ResolvedReference = MessageReference & {
  /** Deleted, outside this workspace, or not readable by the sender. */
  unavailable?: true
  title?: string
  identifier?: string | null
  status?: string
}

export type ReferenceReader = { userId: string; workspaceId: string }

/** Matches visibleRuns' 100-row ceiling so large delivery batches never drop readable threads. */
export const CITATION_BATCH_CHUNK = 100

export async function resolveMessageReferencesBatch(
  reader: ReferenceReader,
  texts: readonly string[],
): Promise<ResolvedReference[][]> {
  const parsed = texts.map(text => messageReferences(text))
  const flat = parsed.flat()
  if (!flat.length) return parsed.map(() => [])
  const cited = [...new Map(
    flat
      .filter(item => item.type === 'task' || item.type === 'thread')
      .map(item => [`${item.type}:${item.id}`, item] as const),
  ).values()]
  const chats = [...new Set(flat.filter(item => item.type === 'chat').map(item => item.id))]
  const bots = [...new Set(flat.filter(item => item.type === 'bot').map(item => item.id))]
  const [{ citationSources }, members, names] = await Promise.all([
    import('@/lib/coordinator/store'),
    chats.length ? pool.query<{ id: string; title: string | null }>(`SELECT c.id, c.title FROM conversations c
      JOIN conversation_members m ON m."conversationId"=c.id AND m."memberType"='user' AND m."memberId"=$2 AND m."leftAt" IS NULL
      WHERE c.id=ANY($1::uuid[]) AND c."workspaceId"=$3`, [chats, reader.userId, reader.workspaceId]) : null,
    bots.length ? import('./conversation-workspace').then(({ withConversationWorkspace }) =>
      withConversationWorkspace(reader.userId, reader.workspaceId, () => db.select({ id: botsTable.id, name: botsTable.name })
        .from(botsTable)
        .where(and(
          inArray(botsTable.id, bots),
          eq(botsTable.ownerId, reader.userId),
          eq(botsTable.workspaceId, reader.workspaceId),
          isNull(botsTable.archivedAt),
        )))) : null,
  ])
  const citationTokens = cited.map(item => item.type === 'task' ? `[[issue:${item.id}]]` : `[[run:${item.id}]]`)
  const sources: Awaited<ReturnType<typeof citationSources>> = {}
  if (citationTokens.length) {
    const chunks: string[][] = []
    for (let i = 0; i < citationTokens.length; i += CITATION_BATCH_CHUNK) {
      chunks.push(citationTokens.slice(i, i + CITATION_BATCH_CHUNK))
    }
    const resolvedChunks = await Promise.all(
      chunks.map(chunk => citationSources({ id: reader.userId, [tokenWorkspace]: reader.workspaceId }, chunk, [], { includeReview: false })),
    )
    for (const chunk of resolvedChunks) Object.assign(sources, chunk)
  }
  const { threadTitle } = await import('@/lib/short-title')
  const botNames = new Map(names?.map(row => [row.id, row.name]) ?? [])
  const chatTitles = new Map(members?.rows.map(row => [row.id, row.title]) ?? [])
  return parsed.map(references => references.map((reference): ResolvedReference => {
    if (reference.type === 'pr') return reference
    if (reference.type === 'bot') return botNames.has(reference.id)
      ? { ...reference, title: botNames.get(reference.id) }
      : { ...reference, unavailable: true }
    if (reference.type === 'chat') return chatTitles.has(reference.id)
      ? { ...reference, ...(chatTitles.get(reference.id) ? { title: chatTitles.get(reference.id)! } : {}) }
      : { ...reference, unavailable: true }
    const source = sources[reference.id]
    if (reference.type === 'task' && source?.kind === 'issue') return { ...reference, title: source.title, identifier: source.identifier, status: source.status }
    if (reference.type === 'thread' && source?.kind === 'run') return { ...reference, title: threadTitle(source), status: source.status }
    return { ...reference, unavailable: true }
  }))
}

export async function resolveMessageReferences(reader: ReferenceReader, text: string): Promise<ResolvedReference[]> {
  const [resolved] = await resolveMessageReferencesBatch(reader, [text])
  return resolved ?? []
}

/** The references a sender may not send: deleted, from another workspace, or not readable by them. */
export async function unavailableReferences(reader: ReferenceReader, text: string): Promise<ResolvedReference[]> {
  return (await resolveMessageReferences(reader, text)).filter(item => item.unavailable)
}
