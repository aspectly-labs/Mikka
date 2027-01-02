import 'server-only'
import { randomUUID } from 'node:crypto'
import { ActionFailureError } from '../action-error'
import { pool } from '../db'
import { factoryEventId } from '../factory/event-id'
import { projectRepositoryKey } from '../project-resources/contracts'
import { effectiveRequestWorkspace, type RequestWorkspaceUser } from '../request-workspace'
import { readLatestThreadRepositories } from '../tenant-data/thread-context'
import { startFactoryThread } from './foreman-intake'
import type { ForemanModel } from './foreman-input'
import {
  readThreadTranscript,
  type ThreadTimelineAnchor,
  type ThreadTimelineEntry,
} from './thread-context'

const MAX_BRANCH_ENTRIES = 40
const MAX_BRANCH_SOURCE_CHARS = 32_000
const MAX_BRANCH_TRANSCRIPT_CHARS = 64_000
const OMITTED_PREFIX = '[Earlier conversation omitted]\n\n'
const TRUNCATED_SUFFIX = '\n[Truncated]'

const ROLE_LABELS: Record<ThreadTimelineEntry['role'], string> = {
  user: 'User',
  assistant: 'Assistant',
  system: 'System',
}

function normalizeAnchor(anchor: ThreadTimelineAnchor): ThreadTimelineAnchor {
  if (anchor.kind === 'foreman_turn') return { kind: 'foreman_turn', attemptId: anchor.attemptId.toLowerCase() }
  if (anchor.kind === 'worker_message') return { kind: 'worker_message', messageId: anchor.messageId.toLowerCase() }
  return { kind: 'worker_run', runId: anchor.runId.toLowerCase() }
}

/** Slice a UTF-16 string to at most `limit` code units without splitting a surrogate pair. */
function safeSliceUtf16(value: string, limit: number): string {
  if (value.length <= limit) return value
  if (limit <= 0) return ''
  const code = value.charCodeAt(limit - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit
  return value.slice(0, end)
}

/**
 * Formats an authorized chronological Thread transcript slice for branch context injection.
 * Always bounded to `<= 64_000` characters to satisfy `foremanBranchContext`.
 * @internal
 */
export function formatBranchTranscript(
  entries: readonly ThreadTimelineEntry[],
  truncated: boolean,
): string {
  const blocks = entries
    .map(entry => {
      const body = entry.text.trim()
      return body ? `${ROLE_LABELS[entry.role]}: ${body}` : null
    })
    .filter((block): block is string => block !== null)
  if (!blocks.length) return ''

  let didTruncate = truncated
  const render = () => `${didTruncate ? OMITTED_PREFIX : ''}${blocks.join('\n\n')}`
  let formatted = render()

  while (formatted.length > MAX_BRANCH_TRANSCRIPT_CHARS && blocks.length > 1) {
    blocks.shift()
    didTruncate = true
    formatted = render()
  }

  if (formatted.length > MAX_BRANCH_TRANSCRIPT_CHARS) {
    const prefix = didTruncate ? OMITTED_PREFIX : ''
    const budget = MAX_BRANCH_TRANSCRIPT_CHARS - prefix.length - TRUNCATED_SUFFIX.length
    return `${prefix}${safeSliceUtf16(blocks[0], budget)}${TRUNCATED_SUFFIX}`
  }
  return formatted
}

export interface ThreadBranchResult {
  threadId: string
  duplicate: boolean
  sourceThreadId: string
  inheritedEntries: number
  truncated: boolean
}

export interface BranchThreadInput {
  anchor: ThreadTimelineAnchor
  message: string
  foremanModel?: ForemanModel
  idempotencyKey?: string
}

/**
 * Creates a new full-capability work Thread branched from an authorized anchor point
 * in an existing Thread, inheriting secret-masked conversation context and pinned
 * repository scope under the active Factory's Bot and Environment.
 */
export async function branchThreadFromAnchor(
  user: RequestWorkspaceUser,
  threadId: string,
  input: BranchThreadInput,
): Promise<ThreadBranchResult | null> {
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return null

  const anchor = normalizeAnchor(input.anchor)
  const snapshot = await readThreadTranscript(
    pool,
    { ownerId: user.id, workspaceId },
    threadId,
    { anchor, maxEntries: MAX_BRANCH_ENTRIES, maxChars: MAX_BRANCH_SOURCE_CHARS },
  )
  if (!snapshot || !snapshot.entries.length) return null

  const { scope } = snapshot
  if (!scope.environmentId || (scope.kind !== 'work' && scope.kind !== 'bot_home')) {
    throw new ActionFailureError('botEnvironmentUnavailable')
  }

  const transcript = formatBranchTranscript(snapshot.entries, snapshot.truncated)
  if (!transcript) return null
  const truncated = snapshot.truncated || transcript.startsWith(OMITTED_PREFIX) || transcript.endsWith(TRUNCATED_SUFFIX)

  const parsedRepoKey = scope.kind === 'work' && scope.repositoryKey ? projectRepositoryKey.safeParse(scope.repositoryKey) : undefined
  const repositoryKey = parsedRepoKey?.success ? parsedRepoKey.data : undefined
  const storedRepoKeys = scope.kind === 'work' ? await readLatestThreadRepositories(pool, scope) : []
  const repositoryKeys = storedRepoKeys.length
    ? [...new Set(repositoryKey ? [repositoryKey, ...storedRepoKeys] : storedRepoKeys)].slice(0, 100)
    : undefined

  const owner = { ownerId: user.id, workspaceId }
  const requestId = input.idempotencyKey
    ? factoryEventId('thread-branch', JSON.stringify([user.id, workspaceId, input.idempotencyKey]))
    : randomUUID()

  const startPayload = {
    expectedOwnerId: user.id,
    expectedWorkspaceId: workspaceId,
    requestId,
    botId: scope.botId,
    environmentId: scope.environmentId,
    message: input.message,
    ...(input.foremanModel ? { foremanModel: input.foremanModel } : {}),
    ...(repositoryKey ? { repositoryKey } : {}),
    ...(repositoryKeys ? { repositoryKeys } : {}),
  }

  const created = await startFactoryThread(owner, startPayload, {
    branchContext: {
      sourceThreadId: scope.threadId,
      anchor,
      transcript,
      truncated,
      entryCount: snapshot.entries.length,
    },
  })

  return {
    threadId: created.threadId,
    duplicate: created.duplicate,
    sourceThreadId: scope.threadId,
    inheritedEntries: snapshot.entries.length,
    truncated,
  }
}
