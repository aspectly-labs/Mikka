import { z } from 'zod'
import { eveFactoryRefusal, type EveFactoryDispatchRole } from './contract'

interface EveFactoryProviderDescriptor {
  id: string
  independentReviewer: boolean
  workspaceWrite: boolean
}

const registeredProvider = z.enum(['vercel-ai-gateway', 'openrouter', 'bedrock', 'vertex-ai'])
  .transform((id): EveFactoryProviderDescriptor => ({ id, independentReviewer: true, workspaceWrite: true }))

export function resolveEveFactoryProvider(name: unknown) {
  const parsed = registeredProvider.safeParse(name)
  if (!parsed.success) eveFactoryRefusal('eveFactoryProviderUnavailable')
  return parsed.data
}

const eveFactoryProviderSelectionSchema = z.strictObject({
  provider: registeredProvider,
  model: z.string().trim().min(1).max(500),
  effort: z.enum(['low', 'medium', 'high']).nullish(),
})

export function admitEveFactoryProvider(selection: unknown) {
  const parsed = eveFactoryProviderSelectionSchema.safeParse(selection)
  if (!parsed.success) eveFactoryRefusal('eveFactoryProviderUnavailable')
  const { provider: descriptor, model, effort } = parsed.data
  return { descriptor, model, effort: effort ?? null }
}

/** Role capability assertion. Refuses with the role-appropriate refusal and
 * returns limitation labels the attempt records. */
export function assertEveFactoryRoleCapability(descriptor: EveFactoryProviderDescriptor, role: EveFactoryDispatchRole): string[] {
  const limitations: string[] = descriptor.independentReviewer ? [] : ['independent_vendor_reviewer']
  if (!descriptor.workspaceWrite) { limitations.push('workspace_write'); eveFactoryRefusal('eveFactoryComputeUnavailable') }
  if (role === 'reviewer' && !descriptor.independentReviewer) eveFactoryRefusal('eveFactoryReviewerUnavailable')
  return limitations
}
