import { z } from 'zod'

/** Names for an execution identity's references (lib/execution-identity-labels.ts); allowlisted for the browser. */
export const executionIdentityLabelsSchema = z.object({
  workspace: z.object({ name: z.string().max(200) }).nullable(),
  people: z.record(z.string(), z.object({ name: z.string().max(200), image: z.string().max(200_000).nullable(), you: z.boolean() })),
  devices: z.record(z.string(), z.object({ name: z.string().max(200), kind: z.enum(['cloud', 'laptop', 'server']) })),
  subscriptions: z.record(z.string(), z.object({ provider: z.enum(['claude', 'codex']), account: z.string().max(320).nullable(), mine: z.boolean() })),
  apiKeys: z.record(z.string(), z.object({ provider: z.string().max(40), name: z.string().max(200).nullable(), last4: z.string().max(8).nullable(), mine: z.boolean() })),
  mcp: z.record(z.string(), z.object({ name: z.string().max(200) })),
  e2b: z.object({ last4: z.string().max(8) }).nullable(),
})
export type ExecutionIdentityLabels = z.infer<typeof executionIdentityLabelsSchema>
