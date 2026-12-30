import { envString } from '@/lib/env/server'
import type { HostedRuntimeSnapshot } from '@/lib/subscription-model-snapshot'

export const WRITE_PLANNING_MODEL = 'mikka-planning'

/** Write planning requires a managed route provisioned for image input and tools.
 * The optional allocation names a model already admitted by the remote catalog. */
export function supportsWritePlanning(runtime: HostedRuntimeSnapshot): boolean {
  if (runtime.harness !== 'ai_sdk' || runtime.modelSelection !== undefined || !runtime.model) return false
  return runtime.model === WRITE_PLANNING_MODEL || runtime.model === envString('MIKKA_WRITE_PLANNING_MODEL')
}
