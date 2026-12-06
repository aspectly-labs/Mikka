import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { agentRuns, bots } from '@/lib/db/schema'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import {
  evaluateThreadReparent,
  type ThreadReparentCredentialPolicy,
  type ThreadReparentRejectionCode,
} from './thread-reparenting-contract'

export const reparentThreadInputSchema = z.object({
  threadId: z.uuid(),
  targetBotId: z.uuid().nullable(),
})

export type ReparentThreadResult =
  | {
    ok: true
    threadId: string
    previousBotId: string | null
    botId: string | null
    environmentId: string | null
    changed: boolean
    credentialPolicy: ThreadReparentCredentialPolicy
  }
  | {
    ok: false
    code: ThreadReparentRejectionCode | 'runNotFound' | 'validationGeneric'
  }

/**
 * Reparent a work Thread within the same Environment (or detach/attach standalone)
 * without mutating its immutable Environment, history, machine, model, or any
 * personal MCP / API key credentials (ADR 2026-12-06-1325, ADR 2026-11-27-1700,
 * ADR 2026-11-27-1740).
 */
export async function reparentThread(
  actor: { ownerId: string; workspaceId: string },
  rawInput: z.input<typeof reparentThreadInputSchema>,
): Promise<ReparentThreadResult> {
  const parsed = reparentThreadInputSchema.safeParse(rawInput)
  if (!parsed.success) return { ok: false, code: 'validationGeneric' }
  const { threadId, targetBotId } = parsed.data

  const outcome = await db.transaction(async tx => {
    const [root] = await tx
      .select({
        id: agentRuns.id,
        userId: agentRuns.userId,
        workspaceId: agentRuns.workspaceId,
        kind: agentRuns.kind,
        threadRelation: agentRuns.threadRelation,
        botId: agentRuns.botId,
        agentDefinition: agentRuns.agentDefinition,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, threadId), isNull(agentRuns.deletedAt)))
      .limit(1)
      .for('update')

    if (!root) return { ok: false as const, code: 'runNotFound' as const }

    let targetBot = null
    if (targetBotId !== null) {
      const [bot] = await tx
        .select({
          id: bots.id,
          workspaceId: bots.workspaceId,
          ownerId: bots.ownerId,
          environmentId: bots.environmentId,
          archivedAt: bots.archivedAt,
        })
        .from(bots)
        .where(eq(bots.id, targetBotId))
        .limit(1)
        .for('share')

      if (!bot) return { ok: false as const, code: 'targetBotUnavailable' as const }
      targetBot = bot
    }

    const threadEnvironmentId = root.agentDefinition?.projectExecution?.environment?.id ?? null
    const decision = evaluateThreadReparent({
      actorUserId: actor.ownerId,
      actorWorkspaceId: actor.workspaceId,
      thread: {
        id: root.id,
        ownerId: root.userId,
        workspaceId: root.workspaceId,
        kind: root.kind,
        threadRelation: root.threadRelation,
        currentBotId: root.botId,
        environmentId: threadEnvironmentId,
      },
      targetBot,
    })

    if (!decision.allowed) return { ok: false as const, code: decision.code }

    if (decision.changed) {
      // Update management ownership (`botId`) ONLY — never touch agentDefinition,
      // Environment binding, personal MCP credentials, or personal API keys.
      await tx
        .update(agentRuns)
        .set({ botId: decision.nextBotId, updatedAt: new Date() })
        .where(and(
          eq(agentRuns.id, root.id),
          eq(agentRuns.userId, actor.ownerId),
          eq(agentRuns.workspaceId, actor.workspaceId),
        ))
    }

    return {
      ok: true as const,
      threadId: root.id,
      previousBotId: decision.previousBotId,
      botId: decision.nextBotId,
      environmentId: decision.environmentId,
      changed: decision.changed,
      credentialPolicy: decision.credentialPolicy,
    }
  })

  if (outcome.ok && outcome.changed) {
    await runChanged(db, outcome.threadId)
    await runListChanged(db, outcome.threadId)
  }

  return outcome
}
