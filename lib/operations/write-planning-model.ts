import type { HostedRuntimeSnapshot } from '@/lib/subscription-model-snapshot'
import { LEGACY_WRITE_PLANNING_SNAPSHOT } from '@/lib/model-catalog-metadata'

export const WRITE_PLANNING_MODEL = 'mikka-planning'

/** The managed planner is configured for both image input and tool use.
 * This is a capability admission check, not evidence that any image was sent
 * or that a particular inference understood one. Unverified routes fail closed. */
export function supportsWritePlanning(runtime: HostedRuntimeSnapshot): boolean {
  return runtime.harness === 'ai_sdk' && (runtime.model === WRITE_PLANNING_MODEL || runtime.model === LEGACY_WRITE_PLANNING_SNAPSHOT) && runtime.modelSelection === undefined
}
