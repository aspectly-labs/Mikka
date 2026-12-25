import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { bots, coordinatorSessions } from '@/lib/db/schema'
import { ActionFailureError } from '@/lib/action-error'
import { readBotInstructions } from '@/lib/bot-instructions-store'
import { sanitizeStandingInstructions } from '@/lib/coordinator/prompt-parts'
import { formatInstructionLayerSection, mergeInstructionLayers } from '@/lib/instructions/merge'
import { assertContextScopeBoundary } from '@/lib/instructions/context-scope'
import { readCoordinatorPromptPreferences } from '@/lib/preferences'
import { previewApprovedPromptFacts } from '@/lib/profile/memory'
import { taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { loadWorkspaceContext } from '@/lib/workspace-access'

type AuthenticatedReader = Parameters<typeof loadWorkspaceContext>[1] & Parameters<typeof withTaskWorkspace>[0]

export const instructionPreviewInputSchema = z.object({
  workspaceId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
  botId: z.uuid().optional(),
}).strict()

export type InstructionPreviewInput = z.input<typeof instructionPreviewInputSchema>
export type InstructionPreviewLevel = 'workspace' | 'environment' | 'bot' | 'personal' | 'memory'

export interface InstructionPreviewLayer {
  level: InstructionPreviewLevel
  source: InstructionPreviewLevel
  sourceId: string | null
  content: string
  charCount: number
}

export interface InstructionContextPreview {
  workspaceId: string
  environmentId: string | null
  botId: string | null
  layers: InstructionPreviewLayer[]
  mergedPreview: string
}

async function readOptionalWorkspaceInstructions(workspaceId: string): Promise<string> {
  const { rows: [reg] } = await db.execute<{ tableName: string | null }>(
    sql`SELECT to_regclass('public.workspace_instructions')::text AS "tableName"`,
  )
  if (!reg?.tableName) return ''
  const { rows: [row] } = await db.execute<{ instructions: string }>(
    sql`SELECT instructions FROM workspace_instructions WHERE "workspaceId" = ${workspaceId}::uuid LIMIT 1`,
  )
  return row?.instructions ?? ''
}

async function readPreviewMemory(
  reader: AuthenticatedReader,
  userId: string,
  workspaceId: string,
  ownedBotId: string | null,
): Promise<string> {
  const [sessionRows, approvedFacts] = await Promise.all([
    ownedBotId
      ? db.select({ memory: coordinatorSessions.memory }).from(coordinatorSessions)
        .where(and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, ownedBotId))).limit(1)
      : Promise.resolve([]),
    previewApprovedPromptFacts(reader, workspaceId, ownedBotId),
  ])
  const parts: string[] = []
  const sessionMemory = sessionRows[0]?.memory?.trim() ?? ''
  if (sessionMemory) {
    parts.push(`## What the person asked you to remember\n${sessionMemory}`)
  }
  if (approvedFacts) {
    parts.push(approvedFacts)
  }
  return parts.join('\n\n')
}

function formatPreviewSection(level: InstructionPreviewLevel, content: string): string {
  switch (level) {
    case 'workspace':
    case 'environment':
    case 'bot':
      return formatInstructionLayerSection(level, content)
    case 'personal':
      return `## The person's own instructions\n<personal_instructions>\n${content}\n</personal_instructions>`
    case 'memory':
      return content
  }
}

type TaskWorkspaceTx = Parameters<Parameters<typeof withTaskWorkspace>[2]>[1]

async function resolvePreviewWorkspace(
  reader: AuthenticatedReader,
  requestedWorkspaceId: string | undefined,
  botId: string | undefined,
): Promise<{ workspaceId: string; precheckedBotInstructions: string | null }> {
  if (requestedWorkspaceId) {
    const context = await loadWorkspaceContext(requestedWorkspaceId, reader)
    return { workspaceId: context.workspace.id, precheckedBotInstructions: null }
  }
  if (botId) {
    const botView = await readBotInstructions(reader, botId)
    if (botView.archived) throw new ActionFailureError('botNotFound')
    const context = await loadWorkspaceContext(botView.workspaceId, reader)
    return { workspaceId: context.workspace.id, precheckedBotInstructions: botView.instructions }
  }
  const context = await loadWorkspaceContext(undefined, reader)
  return { workspaceId: context.workspace.id, precheckedBotInstructions: null }
}

async function resolveBotPreviewMeta(
  reader: AuthenticatedReader,
  userId: string,
  workspaceId: string,
  botId: string | undefined,
  precheckedBotInstructions: string | null,
): Promise<{ botInstructions: string; botBoundEnvironmentId: string | null; ownedBotId: string | null }> {
  if (!botId) {
    return { botInstructions: '', botBoundEnvironmentId: null, ownedBotId: null }
  }
  let botInstructions = precheckedBotInstructions ?? ''
  if (precheckedBotInstructions === null) {
    const botView = await readBotInstructions(reader, botId, workspaceId)
    if (botView.archived) throw new ActionFailureError('botNotFound')
    botInstructions = botView.instructions
  }
  const [botMeta] = await db.select({
    ownerId: bots.ownerId,
    environmentId: bots.environmentId,
  }).from(bots).where(and(eq(bots.id, botId), eq(bots.workspaceId, workspaceId))).limit(1)
  if (!botMeta) throw new ActionFailureError('botNotFound')
  return {
    botInstructions,
    botBoundEnvironmentId: botMeta.environmentId,
    ownedBotId: botMeta.ownerId === userId ? botId : null,
  }
}

async function resolveEnvironmentPreview(
  tx: TaskWorkspaceTx,
  userId: string,
  workspaceId: string,
  requestedEnvironmentId: string | undefined,
  botBoundEnvironmentId: string | null,
): Promise<{ resolvedEnvironmentId: string | null; environmentInstructions: string }> {
  if (requestedEnvironmentId) {
    const { rows: [env] } = await tx.execute<{ id: string; instructions: string }>(
      sql`SELECT id, instructions FROM workspace_environments
        WHERE id = ${requestedEnvironmentId}::uuid AND "workspaceId" = ${workspaceId}::uuid AND "archivedAt" IS NULL
          AND (scope='workspace' OR "ownerId"=${userId})`,
    )
    if (!env) throw new ActionFailureError('projectEnvironmentUnavailable')
    return { resolvedEnvironmentId: env.id, environmentInstructions: env.instructions ?? '' }
  }
  if (botBoundEnvironmentId) {
    const { rows: [env] } = await tx.execute<{ id: string; instructions: string }>(
      sql`SELECT id, instructions FROM workspace_environments
        WHERE id = ${botBoundEnvironmentId}::uuid AND "workspaceId" = ${workspaceId}::uuid AND "archivedAt" IS NULL AND scope='workspace'`,
    )
    if (env) {
      return { resolvedEnvironmentId: env.id, environmentInstructions: env.instructions ?? '' }
    }
  }
  return { resolvedEnvironmentId: null, environmentInstructions: '' }
}

function buildPreviewLayers(input: {
  workspaceId: string
  environmentId: string | null
  botId: string | null
  userId: string
  ownedBotId: string | null
  workspaceRaw: string
  environmentInstructions: string
  botInstructions: string
  personalInstructions: string
  memoryContent: string
}): { layers: InstructionPreviewLayer[]; mergedPreview: string } {
  const standing = mergeInstructionLayers([
    { layer: 'workspace', sourceId: input.workspaceId, content: input.workspaceRaw },
    { layer: 'environment', sourceId: input.environmentId, content: input.environmentInstructions },
    { layer: 'bot', sourceId: input.botId, content: input.botInstructions },
  ])

  const layers: InstructionPreviewLayer[] = standing.layers.map(layer => ({
    level: layer.layer as InstructionPreviewLevel,
    source: layer.layer as InstructionPreviewLevel,
    sourceId: layer.sourceId,
    content: layer.content,
    charCount: layer.charCount,
  }))

  const personalContent = sanitizeStandingInstructions(input.personalInstructions)
  if (personalContent) {
    layers.push({
      level: 'personal',
      source: 'personal',
      sourceId: input.userId,
      content: personalContent,
      charCount: [...personalContent].length,
    })
  }

  const trimmedMemory = input.memoryContent.trim()
  if (trimmedMemory) {
    assertContextScopeBoundary({
      store: 'memory',
      category: 'user_fact',
      actorId: input.userId,
      ownerId: input.userId,
    })
    layers.push({
      level: 'memory',
      source: 'memory',
      sourceId: input.ownedBotId ?? input.userId,
      content: trimmedMemory,
      charCount: [...trimmedMemory].length,
    })
  }

  const mergedPreview = layers.map(layer => formatPreviewSection(layer.level, layer.content)).join('\n\n')
  return { layers, mergedPreview }
}

/**
 * Resolves the caller's authorized standing instruction layers (`workspace -> environment ->
 * bot -> personal -> memory`) before the first message is sent, omitting internal platform
 * system prompt rules and never leaking another workspace's environment or another user's private Bot.
 */
export async function readInstructionContextPreview(
  reader: AuthenticatedReader,
  raw?: unknown,
): Promise<InstructionContextPreview> {
  const parsed = instructionPreviewInputSchema.safeParse(raw ?? {})
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  const { workspaceId: requestedWorkspaceId, environmentId: requestedEnvironmentId, botId } = parsed.data
  const { userId } = taskReaderScope(reader)
  const { workspaceId: effectiveWorkspaceId, precheckedBotInstructions } = await resolvePreviewWorkspace(
    reader,
    requestedWorkspaceId,
    botId,
  )

  return withTaskWorkspace(reader, effectiveWorkspaceId, async (_workspace, tx) => {
    const { botInstructions, botBoundEnvironmentId, ownedBotId } = await resolveBotPreviewMeta(
      reader,
      userId,
      effectiveWorkspaceId,
      botId,
      precheckedBotInstructions,
    )
    const { resolvedEnvironmentId, environmentInstructions } = await resolveEnvironmentPreview(
      tx,
      userId,
      effectiveWorkspaceId,
      requestedEnvironmentId,
      botBoundEnvironmentId,
    )
    const [workspaceRaw, preferences] = await Promise.all([
      readOptionalWorkspaceInstructions(effectiveWorkspaceId),
      readCoordinatorPromptPreferences(userId),
    ])
    const memoryContent = preferences.memoryEnabled
      ? await readPreviewMemory(reader, userId, effectiveWorkspaceId, ownedBotId)
      : ''
    const { layers, mergedPreview } = buildPreviewLayers({
      workspaceId: effectiveWorkspaceId,
      environmentId: resolvedEnvironmentId,
      botId: botId ?? null,
      userId,
      ownedBotId,
      workspaceRaw,
      environmentInstructions,
      botInstructions,
      personalInstructions: preferences.personalInstructions,
      memoryContent,
    })
    return {
      workspaceId: effectiveWorkspaceId,
      environmentId: resolvedEnvironmentId,
      botId: botId ?? null,
      layers,
      mergedPreview,
    }
  })
}
