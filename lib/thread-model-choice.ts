import { z } from 'zod'
import { MODEL_ROUTING_EFFORTS, type ModelRoutingEffort } from './model-routing'

/** A concrete model account for a Worker or an explicit thread selection. */
export const modelCredentialSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subscription'), connectionId: z.uuid() }),
  z.strictObject({ kind: z.literal('api_key'), keyId: z.uuid() }),
  z.strictObject({ kind: z.literal('local_cli') }),
])

/** The model and exact funding source the owner selected for a new continuation. */
export const threadModelChoice = z.strictObject({ model: z.string().trim().min(1).max(128),
  source: modelCredentialSource,
  effort: z.enum(MODEL_ROUTING_EFFORTS).optional(),
})
export type ThreadModelChoice = z.infer<typeof threadModelChoice>

export type ThreadModelMenu = {
  current: { model: string; source: ThreadModelChoice['source'] | null; effort: ModelRoutingEffort | null }
  options: Array<{
    model: string; source: ThreadModelChoice['source']; provider: string; label: string
    efforts: ModelRoutingEffort[]; defaultEffort: ModelRoutingEffort | null
  }>
}

/** Profile admission reconstructs this credential identity from its target.
 * The submission separately binds the requested effort. */
export function threadModelKey(choice: ThreadModelChoice) {
  return JSON.stringify([choice.model, choice.source.kind,
    choice.source.kind === 'subscription' ? choice.source.connectionId : choice.source.kind === 'api_key' ? choice.source.keyId : null])
}
