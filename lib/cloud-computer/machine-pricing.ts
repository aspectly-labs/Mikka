import e2bSizes from '../../scripts/e2b/machine-sizes.json'
import { TASK_MACHINE_SIZES } from '@mikka/protocol/task-machine-grant'

export const MACHINE_SIZES = TASK_MACHINE_SIZES
export type MachineSize = keyof typeof MACHINE_SIZES
export const E2B_MACHINE_SIZES = Object.keys(e2bSizes) as E2BMachineSize[]
export type E2BMachineSize = keyof typeof e2bSizes
export type MachineProvider = 'cloudflare' | 'e2b'
export type MachineSku = { provider: 'cloudflare'; size: MachineSize } | { provider: 'e2b'; size: E2BMachineSize }
export type MachineGeometry = { vcpu: number; ramGib: number }
export const E2B_MICRO_USD_PER_VCPU_SECOND = 14
export const E2B_MICRO_USD_PER_GIB_SECOND = 4.5
export const DEFAULT_E2B_MACHINE_SIZE: E2BMachineSize = 'medium'
export const MACHINE_CHUNK_MS = 5 * 60_000
const MACHINE_LIST_PRICE_VERSION = '2026-11-26'
export const MACHINE_LIST_PRICE_START = '2026-11-26T00:00:00.000Z'

type MachinePriceTerm = { version: string; effectiveFrom: string; effectiveUntil: string | null; minimumPrepaidSeconds: number }
export type MachineListPrice = MachinePriceTerm & (
  | { basis: 'provisioned_hour'; hourlyMicroUsd: number }
  | { basis: 'active_cpu'; fixedHourlyMicroUsd: number; activeVcpuHourlyMicroUsd: number }
)
const machinePriceTerm: MachinePriceTerm = {
  version: MACHINE_LIST_PRICE_VERSION, effectiveFrom: MACHINE_LIST_PRICE_START, effectiveUntil: null, minimumPrepaidSeconds: MACHINE_CHUNK_MS / 1_000,
}
export function machinePriceIsEffective(term: Pick<MachinePriceTerm, 'effectiveFrom' | 'effectiveUntil'>, asOf: number) {
  return Number.isFinite(asOf) && asOf >= Date.parse(term.effectiveFrom) &&
    (term.effectiveUntil === null || asOf < Date.parse(term.effectiveUntil))
}

const cloudflareDiskGb: Partial<Record<MachineSize, number>> = { 'standard-1': 8, 'standard-2': 12, 'standard-3': 16, 'standard-4': 20 }
const cloudflareActiveVcpuHourlyMicroUsd = 72_000
export const machineSkuGeometry = (sku: MachineSku): MachineGeometry => sku.provider === 'cloudflare'
  ? { vcpu: MACHINE_SIZES[sku.size].vcpu, ramGib: MACHINE_SIZES[sku.size].gib }
  : { vcpu: e2bSizes[sku.size].cpuCount, ramGib: e2bSizes[sku.size].memoryMB / 1_024 }

export function machineSkuListPrice(sku: MachineSku, asOf = Date.now()): MachineListPrice | null {
  if (!machinePriceIsEffective(machinePriceTerm, asOf)) return null
  if (sku.provider === 'e2b') return { ...machinePriceTerm, basis: 'provisioned_hour', hourlyMicroUsd: e2bSizes[sku.size].hourlyMicroUsd }
  const diskGb = cloudflareDiskGb[sku.size]
  if (diskGb === undefined) return null
  return { ...machinePriceTerm, basis: 'active_cpu', fixedHourlyMicroUsd: MACHINE_SIZES[sku.size].gib * 9_000 + diskGb * 252,
    activeVcpuHourlyMicroUsd: cloudflareActiveVcpuHourlyMicroUsd }
}

export function parseMachineSku(provider: unknown, size: unknown): MachineSku | null {
  if (provider === 'cloudflare' && isMachineSize(size)) return { provider, size }
  if (provider === 'e2b' && typeof size === 'string' && Object.hasOwn(e2bSizes, size)) return { provider, size: size as E2BMachineSize }
  return null
}

export const machineLedgerLabel = (sku: MachineSku) => `machine/${sku.provider}-${sku.size}`

export function parseMachineLedgerLabel(label: string): { provider: MachineProvider; size: string } | null {
  const match = /^machine\/(cloudflare|e2b)-(.+)$/.exec(label)
  return match ? { provider: match[1] as MachineProvider, size: match[2] } : null
}

export const DEFAULT_MACHINE_SIZE: MachineSize = 'standard-3'
export const QUOTA_GATED_SIZES: ReadonlySet<MachineSize> = new Set<MachineSize>(['standard-4-16'])
export const LARGEST_DEFAULT_QUOTA_SIZE: MachineSize = 'standard-4'

type ProvisionedMachineSize = { readonly requested: MachineSize; readonly size: MachineSize; readonly adjusted: 'provider_quota_unverified' | null }

export const provisionableMachineSize = (requested: MachineSize, verifiedQuota: boolean): ProvisionedMachineSize =>
  QUOTA_GATED_SIZES.has(requested) && !verifiedQuota
    ? { requested, size: LARGEST_DEFAULT_QUOTA_SIZE, adjusted: 'provider_quota_unverified' }
    : { requested, size: requested, adjusted: null }

export const CLOUDFLARE_LEGACY_PRICE_VERSION = 'cloudflare-legacy-memory-2026-11-15'
const MICRO_USD_PER_GIB_HOUR = 25_000
export const MACHINE_RENEW_BEFORE_MS = 60_000
export const MACHINE_GRACE_MS = 10 * 60_000

export const machineHourlyMicroUsd = (size: MachineSize) => MACHINE_SIZES[size].gib * MICRO_USD_PER_GIB_HOUR
const MILLIS_PER_HOUR = 3_600_000n
function integerHourCost(units: bigint) {
  const result = Number((units + MILLIS_PER_HOUR - 1n) / MILLIS_PER_HOUR)
  if (!Number.isSafeInteger(result)) throw new RangeError('Machine charge exceeds integer precision')
  return result
}

export const prepaidMachineMicroUsd = (hourlyMicroUsd: number) => integerHourCost(BigInt(hourlyMicroUsd) * BigInt(MACHINE_CHUNK_MS))

export function machineListUsageMicroUsd(price: MachineListPrice, provisionedMs: number, activeVcpuMs?: number): number | null {
  if (!Number.isSafeInteger(provisionedMs) || provisionedMs < 0) return null
  if (price.basis === 'provisioned_hour') return integerHourCost(BigInt(price.hourlyMicroUsd) * BigInt(provisionedMs))
  if (activeVcpuMs === undefined || !Number.isSafeInteger(activeVcpuMs) || activeVcpuMs < 0) return null
  return integerHourCost(BigInt(price.fixedHourlyMicroUsd) * BigInt(provisionedMs) + BigInt(price.activeVcpuHourlyMicroUsd) * BigInt(activeVcpuMs))
}

export const machineChunkMicroUsd = (size: MachineSize) => prepaidMachineMicroUsd(machineHourlyMicroUsd(size))
export const machineHourlyUsd = (size: MachineSize) => machineHourlyMicroUsd(size) / 1_000_000
export const isMachineSize = (value: unknown): value is MachineSize => typeof value === 'string' && Object.hasOwn(MACHINE_SIZES, value)

interface MachineSizeOption {
  readonly id: MachineSize; readonly vcpu: number; readonly ramGib: number; readonly hourlyUsd: number; readonly isDefault: boolean
}

export const SELECTABLE_MACHINE_SIZES: readonly MachineSize[] = (Object.keys(MACHINE_SIZES) as MachineSize[]).filter(size => !QUOTA_GATED_SIZES.has(size))

export const selectableMachineSizeOptions = (): readonly MachineSizeOption[] =>
  SELECTABLE_MACHINE_SIZES.map(id => ({
    id, vcpu: MACHINE_SIZES[id].vcpu, ramGib: MACHINE_SIZES[id].gib, hourlyUsd: machineHourlyUsd(id), isDefault: id === DEFAULT_MACHINE_SIZE,
  }))

export function filterMachineSizeOptionsByPlan(
  options: readonly MachineSizeOption[], planLimit: MachineGeometry | null | undefined,
): readonly MachineSizeOption[] {
  if (planLimit === undefined) return options
  if (planLimit === null) return []
  return options.filter(option => option.vcpu <= planLimit.vcpu && option.ramGib <= planLimit.ramGib)
}

export const e2bPerSecondMicroUsd = (size: E2BMachineSize): number =>
  e2bSizes[size].cpuCount * E2B_MICRO_USD_PER_VCPU_SECOND + (e2bSizes[size].memoryMB / 1_024) * E2B_MICRO_USD_PER_GIB_SECOND

export const e2bHourlyMicroUsd = (size: E2BMachineSize): number => e2bSizes[size].hourlyMicroUsd
const e2bHourlyUsd = (size: E2BMachineSize): number => e2bHourlyMicroUsd(size) / 1_000_000
export const e2bHourlyRateCents = (size: E2BMachineSize): number => Math.round(e2bHourlyUsd(size) * 100)

export function e2bAwakeSecondsMicroUsd(hourlyMicroUsd: number, awakeSeconds: number): number {
  if (!Number.isFinite(awakeSeconds) || awakeSeconds <= 0 || hourlyMicroUsd <= 0) return 0
  return integerHourCost(BigInt(Math.round(hourlyMicroUsd)) * BigInt(Math.floor(awakeSeconds)) * 1_000n)
}

interface E2BMachineSizeOption {
  readonly id: E2BMachineSize; readonly vcpu: number; readonly ramGib: number
  readonly hourlyUsd: number; readonly hourlyRateCents: number; readonly perSecondMicroUsd: number; readonly isDefault: boolean
}

export const selectableE2BMachineSizeOptions = (): readonly E2BMachineSizeOption[] =>
  E2B_MACHINE_SIZES.map(id => ({
    id, vcpu: e2bSizes[id].cpuCount, ramGib: e2bSizes[id].memoryMB / 1_024,
    hourlyUsd: e2bHourlyUsd(id), hourlyRateCents: e2bHourlyRateCents(id),
    perSecondMicroUsd: e2bPerSecondMicroUsd(id), isDefault: id === DEFAULT_E2B_MACHINE_SIZE,
  }))
