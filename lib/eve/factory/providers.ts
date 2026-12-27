import { z } from 'zod'
import { EVE_FACTORY_PROVIDER_DEFAULT_MODELS } from '../../model-catalog-metadata'
import { eveFactoryRefusal, type EveFactoryDispatchRole } from './contract'

interface EveFactoryProviderDescriptor {
  id: string
  models: readonly string[]
  defaultModel: string
  effort: readonly string[]
  independentReviewer: boolean
  workspaceWrite: boolean
}

const DEFAULT_EFFORT = ['low', 'medium', 'high'] as const
const provider = (id: keyof typeof EVE_FACTORY_PROVIDER_DEFAULT_MODELS): EveFactoryProviderDescriptor => ({
  id, models: ['*'], defaultModel: EVE_FACTORY_PROVIDER_DEFAULT_MODELS[id],
  effort: DEFAULT_EFFORT, independentReviewer: true, workspaceWrite: true,
})

const REGISTERED_PROVIDERS: Record<string, EveFactoryProviderDescriptor> = {
  'vercel-ai-gateway': provider('vercel-ai-gateway'),
  'openrouter': provider('openrouter'),
  'bedrock': provider('bedrock'),
  'vertex-ai': provider('vertex-ai'),
}

export function resolveEveFactoryProvider(name: unknown): EveFactoryProviderDescriptor {
  if (typeof name !== 'string' || !name || name.length > 128) eveFactoryRefusal('eveFactoryProviderUnavailable')
  const descriptor = REGISTERED_PROVIDERS[name]
  if (!descriptor) eveFactoryRefusal('eveFactoryProviderUnavailable')
  return descriptor
}

const eveFactoryProviderSelectionSchema = z.strictObject({
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(500).optional(),
  effort: z.string().min(1).max(64).optional(),
})

export function admitEveFactoryProvider(selection: unknown): {
  descriptor: EveFactoryProviderDescriptor; model: string | null; effort: string | null
} {
  const parsed = eveFactoryProviderSelectionSchema.safeParse(selection)
  if (!parsed.success) eveFactoryRefusal('eveFactoryProviderUnavailable')
  const descriptor = resolveEveFactoryProvider(parsed.data.provider)
  const model = parsed.data.model ?? null
  if (model && !descriptor.models.includes('*') && !descriptor.models.includes(model)) eveFactoryRefusal('eveFactoryProviderUnavailable')
  const effort = parsed.data.effort ?? null
  if (effort && !descriptor.effort.includes(effort)) eveFactoryRefusal('eveFactoryProviderUnavailable')
  return { descriptor, model, effort }
}

/** Role capability assertion. Refuses with the role-appropriate refusal and
 * returns limitation labels the attempt records. */
export function assertEveFactoryRoleCapability(descriptor: EveFactoryProviderDescriptor, role: EveFactoryDispatchRole): string[] {
  const limitations: string[] = descriptor.independentReviewer ? [] : ['independent_vendor_reviewer']
  if (!descriptor.workspaceWrite) { limitations.push('workspace_write'); eveFactoryRefusal('eveFactoryComputeUnavailable') }
  if (role === 'reviewer' && !descriptor.independentReviewer) eveFactoryRefusal('eveFactoryReviewerUnavailable')
  return limitations
}
