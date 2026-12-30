import { z } from 'zod'

/** A host-owned automation command. Human chat context cannot supply it. */
export const dispatchTaskIntent = z.strictObject({
  version: z.literal(1), intent: z.literal('create_and_dispatch'), teamId: z.uuid().optional(), projectId: z.uuid().optional(), description: z.string().trim().min(1).max(10_000),
})
export type DispatchTaskIntent = z.infer<typeof dispatchTaskIntent>
