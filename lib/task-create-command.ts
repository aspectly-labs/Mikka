import { taskRunSettingsSchema } from './task-run-settings-schema'
import { z } from 'zod'

/** The Agent a dispatched task runs on (decision 2026-11-17-1800): the task keeps it for life. */
export const taskAgentSchema = z.enum(['claude_code', 'codex'])
export type TaskAgent = z.infer<typeof taskAgentSchema>

/** A host-owned automation command. Human chat context cannot supply it. */
export const dispatchTaskIntent = z.strictObject({
  version: z.literal(1), intent: z.literal('create_and_dispatch'), teamId: z.uuid().optional(), projectId: z.uuid().optional(), description: z.string().trim().min(1).max(10_000),
  /** Required to dispatch: a command without it is refused with agentRequired. Optional here so stored commands still parse. */
  agent: taskAgentSchema.optional(),
  /** How the new thread is set up (an automation's Environment, model and effort, machine size, pin). */
  run: taskRunSettingsSchema.optional(),
})
export type DispatchTaskIntent = z.infer<typeof dispatchTaskIntent>
