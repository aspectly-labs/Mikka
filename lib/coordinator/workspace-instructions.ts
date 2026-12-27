import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { bots } from '@/lib/db/schema'
import { workspaceEnvironments } from '@/lib/db/workspace-schema'
import { ActionFailureError } from '@/lib/action-error'
import { withTaskWorkspace, type TaskWorkspace } from '@/lib/task-workspace'
import { workspaceInstructions } from '@/lib/settings/schema'

async function workspaceText(workspace: TaskWorkspace) {
  const [row] = await db.select({ instructions: workspaceInstructions.instructions }).from(workspaceInstructions)
    .where(eq(workspaceInstructions.workspaceId, workspace.id)).limit(1)
  return row?.instructions ?? ''
}

/** Slack receives workspace rules only. Do not load private Bot or Environment instructions. */
export async function readWorkspaceInstructionsForBot(userId: string, botId: string): Promise<string> {
  const [bot] = await db.select({ workspaceId: bots.workspaceId }).from(bots)
    .where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1)
  if (!bot) throw new ActionFailureError('botNotFound')
  return withTaskWorkspace(userId, bot.workspaceId, workspaceText)
}

/** Read all standing rules for one owned Bot under one current membership lease. */
export async function readScopedPromptInstructionsForBot(userId: string, botId: string) {
  const [bot] = await db.select({
    name: bots.name,
    workspaceId: bots.workspaceId,
    environmentId: bots.environmentId,
    instructions: bots.instructions,
    archivedAt: bots.archivedAt,
  }).from(bots).where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1)
  // Pre-Bot previews have no shared or private Bot context. Admission errors still propagate.
  if (!bot) return undefined
  return withTaskWorkspace(userId, bot.workspaceId, async (workspace, tx) => {
    const [rules, [environment]] = await Promise.all([
      workspaceText(workspace),
      bot.environmentId ? tx.select({ id: workspaceEnvironments.id, instructions: workspaceEnvironments.instructions })
        .from(workspaceEnvironments).where(and(
          eq(workspaceEnvironments.id, bot.environmentId),
          eq(workspaceEnvironments.workspaceId, workspace.id),
          eq(workspaceEnvironments.scope, 'workspace'),
          isNull(workspaceEnvironments.archivedAt),
        )).limit(1) : [],
    ])
    return {
      name: bot.name,
      workspaceInstructions: rules,
      environmentId: environment?.id ?? null,
      environmentInstructions: environment?.instructions ?? '',
      botInstructions: bot.archivedAt ? '' : bot.instructions,
    }
  })
}
