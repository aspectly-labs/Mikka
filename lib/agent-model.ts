import { z } from 'zod'

export const agentModelSourceSchema = z.object({
  type: z.literal('subscription'),
  bindingId: z.uuid(),
}).strict()
