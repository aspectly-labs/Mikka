import 'server-only'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { afterJob } from '@/lib/background'
import { ActionFailureError } from '@/lib/action-error'
import { db } from '@/lib/db'
import {
  personalSubmissionRecorded,
  recordPersonalSubmission,
  SubmissionConflictError,
} from '@/lib/coordinator-submission'
import { coordinatorEnabled, wakeCoordinator } from '@/lib/coordinator/wake'
import { suggestionInboxChanged } from '@/lib/inbox/live'
import { suggestionMessage } from './card'
import { claimSuggestion, readClaimedSuggestion } from './store'

// A replay must match the original card and its stored Coordinator bot.
export async function handoffSuggestionToCoordinator(
  userId: string,
  suggestionId: string,
): Promise<{ queued: true }> {
  const id = z.uuid().safeParse(suggestionId)
  if (!id.success) throw new ActionFailureError('validationGeneric')
  try {
    await db.transaction(async tx => {
      const claimed = await claimSuggestion(userId, id.data, tx)
      const item = claimed ?? (await readClaimedSuggestion(userId, id.data, tx))
      if (!item) throw new ActionFailureError('suggestionNotFound')
      if (!item.botId || await (await import('@/lib/threads/device-models')).hasDeviceForeman(userId, item.botId)
        || !(await coordinatorEnabled(userId, item.botId))) {
        throw new ActionFailureError('coordinatorUnavailable')
      }
      const message = suggestionMessage(item)
      if (claimed) {
        const { admitHostedBotMessage, botChatLockSql } = await import('@/lib/eve/submission')
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${botChatLockSql(userId, item.botId)},0))`)
        const { rows: [bot] } = await tx.execute<{ workspaceId: string }>(sql`SELECT "workspaceId" FROM bots
          WHERE id=${item.botId} AND "ownerId"=${userId} AND "archivedAt" IS NULL`)
        if (!bot) throw new ActionFailureError('coordinatorUnavailable')
        const event = await recordPersonalSubmission(tx, userId, message.text, { submissionId: item.id, botId: item.botId, suggestion: message.suggestion })
        if (!event.duplicate) await admitHostedBotMessage(tx, { ownerId: userId, workspaceId: bot.workspaceId, botId: item.botId }, event.eventId)
        await suggestionInboxChanged(tx, userId, item.botId)
      } else if (!(await personalSubmissionRecorded(tx, userId, message, item.id, item.botId))) {
        throw new ActionFailureError('suggestionNotFound')
      }
    })
  } catch (error) {
    if (error instanceof SubmissionConflictError) {
      throw new ActionFailureError('submissionConflict', undefined, undefined, { cause: error })
    }
    throw error
  }
  afterJob('after:coordinator-wake', () => wakeCoordinator(userId))
  return { queued: true }
}
