import 'server-only'
import { z } from 'zod'
import { getNodeEnv } from '@/lib/env/public'
import { readEnv, runtimeEnv } from '@/lib/env/server'
import { ComputerError } from '../computer/store'
import { isCloudEdition } from '../edition'
import { productionFlagDefault, taskProviderFlag } from '../feature-flags'
import type { Plan } from '../governance/policy'
import { posthogConfig } from '../posthog-config'
import { serverTaskProviderVariant } from '../posthog-server'
import { DEFAULT_MACHINE_SIZE, E2B_MACHINE_SIZES, MACHINE_SIZES, machineSkuGeometry, provisionableMachineSize, type E2BMachineSize, type MachineGeometry, type MachineProvider, type MachineSize, type MachineSku } from './machine-pricing'

export const taskProviderUnavailableMessage = (provider: MachineProvider) =>
  `${provider === 'cloudflare' ? 'Cloudflare' : 'E2B'} coding task unavailable. Retry the run.`

export class TaskProviderAdmissionUnavailable extends ComputerError {
  constructor(readonly provider: MachineProvider, readonly allowLocalRecovery = false, options?: ErrorOptions) {
    super(503, taskProviderUnavailableMessage(provider))
    this.cause = options?.cause
  }
}

const legacyCloudflareWorkspace = (workspaceId: string) =>
  readEnv('MIKKA_CLOUDFLARE_TASK_WORKSPACES')?.split(/[,\s]+/).includes(workspaceId) === true

export function taskProviderSelectionConfigured(workspaceId: string) {
  const nodeEnv = getNodeEnv()
  const localConfiguration = (nodeEnv === 'development' || nodeEnv === 'test') && Boolean(readEnv('MIKKA_FLAG_OVERRIDES'))
  return Boolean(posthogConfig.token) || localConfiguration || productionFlagDefault(taskProviderFlag) === 'cloudflare' || legacyCloudflareWorkspace(workspaceId)
}

export async function selectTaskProvider(
  actor: { userId: string; workspaceId: string }, explicitCloudflare: boolean, previous?: MachineProvider,
): Promise<{ provider: MachineProvider; source: 'remote' | 'legacy_workspace' | 'legacy_explicit' | 'previous' | 'default' }> {
  const remote = await serverTaskProviderVariant(actor.userId, actor.workspaceId)
  if (remote) return { provider: remote, source: 'remote' }
  if (explicitCloudflare) return { provider: 'cloudflare', source: 'legacy_explicit' }
  if (legacyCloudflareWorkspace(actor.workspaceId)) return { provider: 'cloudflare', source: 'legacy_workspace' }
  if (previous) return { provider: previous, source: 'previous' }
  const fallback = productionFlagDefault(taskProviderFlag)
  return { provider: fallback === 'cloudflare' ? fallback : 'e2b', source: 'default' }
}

const cloudflareSizes = Object.keys(MACHINE_SIZES) as MachineSize[]
const hardwareLimit = z.strictObject({ vcpu: z.number().positive(), ramGib: z.number().positive() })
const hardwareLimitsByPlan = z.strictObject({
  free: hardwareLimit.nullable().optional(),
  pro: hardwareLimit.nullable().optional(),
  enterprise: hardwareLimit.nullable().optional(),
})

export const DEFAULT_CLOUD_TASK_MACHINE_PLAN_LIMITS: Readonly<Record<Plan, MachineGeometry | null>> = {
  free: null, pro: { vcpu: 4, ramGib: 16 }, enterprise: { vcpu: 8, ramGib: 32 },
}

export function configuredTaskMachinePlanLimits(
  env: Readonly<Record<string, string | undefined>> = runtimeEnv(),
): Partial<Record<Plan, MachineGeometry | null>> | null {
  const configured = env.MIKKA_TASK_MACHINE_PLAN_LIMITS?.trim()
  if (configured) {
    let limits: unknown
    try { limits = JSON.parse(configured) }
    catch (cause) { throw new Error('Invalid task machine plan limits', { cause }) }
    const parsed = hardwareLimitsByPlan.parse(limits)
    return isCloudEdition(env) ? { ...DEFAULT_CLOUD_TASK_MACHINE_PLAN_LIMITS, ...parsed } : parsed
  }
  return isCloudEdition(env) ? DEFAULT_CLOUD_TASK_MACHINE_PLAN_LIMITS : null
}

export async function taskMachinePlanLimit(workspaceId: string): Promise<MachineGeometry | null | undefined> {
  const limitsByPlan = configuredTaskMachinePlanLimits()
  if (!limitsByPlan) return undefined
  const lease = await (await import('../governance/hosted-quota')).acquireHostedQuota(workspaceId)
  try { return limitsByPlan[lease.cloudMachinePlan] } finally { await lease.close() }
}

function chooseSku(catalog: MachineSku[], requested: MachineSku | undefined, fallback: MachineSku) {
  if (!requested) return fallback
  const target = machineSkuGeometry(requested)
  return catalog.find(sku => {
    const hardware = machineSkuGeometry(sku)
    return hardware.vcpu >= target.vcpu && hardware.ramGib >= target.ramGib
  }) ?? catalog.at(-1)!
}

export function taskComputeSku(provider: MachineProvider, requested: { cloudflare?: MachineSize; e2b?: E2BMachineSize },
  verifiedQuota: boolean, max?: MachineGeometry | null): MachineSku | null {
  if (max === null) return null
  const cloudflare = requested.cloudflare ? { provider: 'cloudflare' as const, size: requested.cloudflare } : undefined
  const e2b = requested.e2b ? { provider: 'e2b' as const, size: requested.e2b } : undefined
  const catalog: MachineSku[] = provider === 'cloudflare'
    ? cloudflareSizes.filter(size => provisionableMachineSize(size, verifiedQuota).size === size).map(size => ({ provider, size }))
    : E2B_MACHINE_SIZES.map(size => ({ provider, size }))
  const intended = provider === 'cloudflare'
    ? cloudflare ? { provider, size: provisionableMachineSize(cloudflare.size, verifiedQuota).size }
      : chooseSku(catalog, e2b, { provider, size: DEFAULT_MACHINE_SIZE })
    : e2b ?? chooseSku(catalog, cloudflare, { provider, size: 'medium' })
  if (!max) return intended
  const target = machineSkuGeometry(intended)
  return catalog.findLast(sku => {
    const hardware = machineSkuGeometry(sku)
    return hardware.vcpu <= Math.min(max.vcpu, target.vcpu) && hardware.ramGib <= Math.min(max.ramGib, target.ramGib)
  }) ?? null
}
