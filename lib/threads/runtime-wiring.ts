import { InteropError } from '@/lib/interop/errors'
import { ThreadInvariantError } from './invariants'
import {
  ensureBotHomeThread,
  type ThreadDb,
  type ThreadRecord,
} from './store'

/**
 * Production write path for `POST /api/v1/threads`: ensures the target Bot's
 * canonical `bot_home` first-class Thread exists before waking Eve.
 */
export async function ensureDirectThreadHome(
  db: ThreadDb,
  input: { workspaceId: string; ownerId: string; botId: string; title?: string | null },
  ensureHome = ensureBotHomeThread,
): Promise<ThreadRecord | null> {
  try {
    return await ensureHome(db, input)
  } catch (error) {
    if (error instanceof ThreadInvariantError) throw new InteropError('interop_invalid_request', { cause: error })
    throw error
  }
}
