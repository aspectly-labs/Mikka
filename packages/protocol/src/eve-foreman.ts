import { z } from 'zod'

export const foremanPath = '/eve/v1/mikka/thread-foreman'
export const foremanRequest = z.strictObject({
  operation: z.enum(['start', 'stop']),
  threadId: z.uuid(),
  attemptId: z.uuid(),
})

export const foremanInput = foremanRequest.omit({ operation: true }).extend({
  ownerId: z.string().min(1),
  workspaceId: z.uuid(),
  botId: z.uuid(),
})

// Eve can ask the host to consider execution. All settings and permissions
// for the task come from the host's admitted attempt.
export const foremanReply = z.strictObject({
  kind: z.enum(['answer', 'question', 'research', 'execution']),
  text: z.string().trim().min(1).max(32_000),
  cards: z.array(z.record(z.string(), z.unknown())).max(4).optional(),
})

export type ThreadForemanInput = z.infer<typeof foremanInput>
export const foremanResultSchema = z.union([foremanReply, z.strictObject({ kind: z.enum(['failed', 'cancelled']), text: z.string().max(0) })])
export type ThreadForemanResult = z.infer<typeof foremanResultSchema>

export const foremanStreamChunkSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('reasoning-delta'), delta: z.string().min(1).max(8_000) }),
  z.strictObject({ type: z.literal('reasoning-end') }),
  z.strictObject({ type: z.literal('text-delta'), delta: z.string().min(1).max(8_000) }),
  z.strictObject({ type: z.literal('text-end') }),
  z.strictObject({ type: z.literal('data-card'), card: z.record(z.string(), z.unknown()) }),
])
export type ForemanStreamChunk = z.infer<typeof foremanStreamChunkSchema>

const sessionId = z.string().min(1).max(256)
const foremanAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read'), sessionId: sessionId.nullable() }),
  z.strictObject({ kind: z.literal('bind'), sessionId }),
  z.strictObject({ kind: z.literal('stream'), sessionId, chunks: z.array(foremanStreamChunkSchema).min(1).max(64) }),
  z.strictObject({ kind: z.literal('finish'), sessionId, result: foremanResultSchema }),
])
export const foremanOperation = foremanRequest.extend({
  operation: z.literal('threadForeman'),
  action: foremanAction,
})
export type ThreadForemanOperation = z.infer<typeof foremanOperation>

export const foremanAutomationSourceSchema = z.enum(['github', 'linear', 'slack', 'composio', 'webhook', 'schedule'])
export const foremanFactoryExecutionSchema = z.strictObject({
  version: z.literal(1),
  entrypoint: z.enum(['thread', 'group_chat', 'automation', 'web_subagent']),
  outcome: z.enum(['answer', 'pull_request', 'deliverable', 'detect']),
  initialStage: z.enum(['clarify', 'spec', 'execute', 'review', 'approval', 'publish']),
  nextStageAfterExecute: z.enum(['clarify', 'spec', 'execute', 'review', 'approval', 'publish']).nullable(),
  skipsReviewAndApproval: z.boolean(),
  githubWriteAllowed: z.boolean(),
  readOnly: z.boolean(),
  workStatus: z.enum(['working', 'waiting', 'needs_you', 'done', 'blocked', 'archived']),
})

// The child can only read, bind, stream and return the daemon's already-admitted job.
export const deviceForemanJob = foremanInput.extend({
  message: z.string().trim().min(1).max(10_000),
  referenceContext: z.string().max(100_000).optional(),
  quote: z.string().max(100_000).optional(),
  previousWork: z.strictObject({
    stage: z.string().max(64), status: z.string().max(64), summary: z.string().max(100_000),
  }).optional(),
  event: z.string().min(1).max(300_000).optional(),
  eventSource: foremanAutomationSourceSchema.optional(),
  codeReview: z.literal(true).optional(),
  readOnly: z.literal(true).optional(),
  factoryExecution: foremanFactoryExecutionSchema.optional(),
})
export const deviceForemanExchange = z.strictObject({
  id: z.uuid(), input: foremanInput, action: foremanAction,
})
