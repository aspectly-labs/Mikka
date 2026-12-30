import { z } from 'zod'

/** The daemon preserves ordered user content blocks in a fresh native turn. */
export const RUN_INPUT_CONTEXT_HEADER = 'x-mikka-run-input-context'

/** Only the authenticated claim supplies this reference to the server's
 * locked Blueprint attempt. A prompt or a run kind cannot supply one. */
export const blueprintWorkerGrantSchema = z.strictObject({
  taskId: z.uuid(), attemptId: z.uuid(),
  stage: z.enum(['spec', 'execute', 'review']),
  workerId: z.union([z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/), z.uuid()]),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
})

/** Provenance describes the text only. No block grants tools or changes roles. */
export const runInputTextLimit = 500_000
export const runInputBlockSchema = z.strictObject({
  kind: z.enum(['instructions', 'task', 'request', 'brief', 'plan', 'message', 'evidence', 'recovery']),
  text: z.string().min(1).max(runInputTextLimit),
})
export type RunInputBlock = z.infer<typeof runInputBlockSchema>
export const runInputBlockLimit = 256
export const runInputContextSchema = z.array(runInputBlockSchema).max(runInputBlockLimit)
