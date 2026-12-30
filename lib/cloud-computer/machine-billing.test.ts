import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MACHINE_SIZE,
  MACHINE_CHUNK_MS,
  e2bAwakeSecondsMicroUsd,
  machineHourlyUsd,
  machineLedgerLabel,
  machineListUsageMicroUsd,
  machineSkuGeometry,
  machineSkuListPrice,
  prepaidMachineMicroUsd,
  selectableE2BMachineSizeOptions,
} from './machine-pricing'
import { machineChunkId } from './machine-billing'

const LIST_PRICE_START = '2026-11-26T00:00:00.000Z'

test('machines are priced by memory at USD 0.025 per GiB-hour; standard-3 is the default', () => {
  assert.deepEqual(['standard-1', 'standard-2', 'standard-3', 'standard-4', 'standard-4-16'].map(size => machineHourlyUsd(size as never)), [0.1, 0.15, 0.2, 0.3, 0.4])
  assert.equal(DEFAULT_MACHINE_SIZE, 'standard-3')
  assert.equal(MACHINE_CHUNK_MS, 300_000)
})

test('provider quotes use effective dates, exact resource prices and five-minute fixed-point rounding', () => {
  const start = Date.parse(LIST_PRICE_START)
  assert.equal(machineSkuListPrice({ provider: 'e2b', size: 'medium' }, start - 1), null)
  assert.equal(machineSkuListPrice({ provider: 'e2b', size: 'medium' }, Number.NaN), null)
  const e2b = machineSkuListPrice({ provider: 'e2b', size: 'medium' }, start)
  assert.deepEqual(e2b, { version: '2026-11-26', effectiveFrom: LIST_PRICE_START, effectiveUntil: null,
    minimumPrepaidSeconds: 300, basis: 'provisioned_hour', hourlyMicroUsd: 230_400 })
  const cloudflare = { provider: 'cloudflare', size: 'standard-3' } as const
  assert.deepEqual(machineSkuGeometry(cloudflare), { vcpu: 2, ramGib: 8 })
  assert.deepEqual(machineSkuGeometry({ provider: 'e2b', size: 'medium' }), { vcpu: 2, ramGib: 8 })
  assert.deepEqual(machineSkuListPrice(cloudflare, start), { version: '2026-11-26', effectiveFrom: LIST_PRICE_START,
    effectiveUntil: null, minimumPrepaidSeconds: 300, basis: 'active_cpu', fixedHourlyMicroUsd: 76_032,
    activeVcpuHourlyMicroUsd: 72_000 })
  const cfRate = machineSkuListPrice(cloudflare, start)!
  assert.equal(machineListUsageMicroUsd(cfRate, 3_600_000), null, 'provisioned vCPU is not evidence of active CPU')
  assert.equal(machineListUsageMicroUsd(cfRate, 3_600_000, 0), 76_032)
  assert.equal(machineListUsageMicroUsd(cfRate, 3_600_000, 1_800_000), 112_032)
  assert.equal(machineListUsageMicroUsd(e2b!, 1_000), 64)
  assert.equal(machineListUsageMicroUsd(e2b!, 1_001), 65)
  assert.equal(machineSkuListPrice({ provider: 'cloudflare', size: 'standard-4-16' }, start), null)
  assert.equal(prepaidMachineMicroUsd(230_400), 19_200)
  assert.equal(prepaidMachineMicroUsd(230_401), 19_201)
  assert.equal(machineLedgerLabel(cloudflare), 'machine/cloudflare-standard-3')
  assert.equal(machineLedgerLabel({ provider: 'e2b', size: 'medium' }), 'machine/e2b-medium')
  assert.equal(machineChunkId({ provider: 'e2b', runId: 'run', operationId: 'op', index: 2 }), 'machine:e2b:op:2')
})

test('E2B tiers price at-cost per awake second with zero cost when paused', () => {
  const options = selectableE2BMachineSizeOptions()
  assert.deepEqual(
    options.map(option => ({
      id: option.id,
      vcpu: option.vcpu,
      ramGib: option.ramGib,
      hourlyRateCents: option.hourlyRateCents,
      perSecondMicroUsd: option.perSecondMicroUsd,
      isDefault: option.isDefault,
    })),
    [
      { id: 'small', vcpu: 1, ramGib: 4, hourlyRateCents: 12, perSecondMicroUsd: 32, isDefault: false },
      { id: 'medium', vcpu: 2, ramGib: 8, hourlyRateCents: 23, perSecondMicroUsd: 64, isDefault: true },
      { id: 'large', vcpu: 4, ramGib: 16, hourlyRateCents: 46, perSecondMicroUsd: 128, isDefault: false },
      { id: 'ultra', vcpu: 8, ramGib: 32, hourlyRateCents: 92, perSecondMicroUsd: 256, isDefault: false },
    ],
  )
  const smallPrice = machineSkuListPrice({ provider: 'e2b', size: 'small' })!
  const mediumPrice = machineSkuListPrice({ provider: 'e2b', size: 'medium' })!
  assert.equal(smallPrice.basis, 'provisioned_hour')
  assert.equal(mediumPrice.basis, 'provisioned_hour')
  assert.equal(e2bAwakeSecondsMicroUsd(smallPrice.hourlyMicroUsd, 0), 0)
  assert.equal(e2bAwakeSecondsMicroUsd(smallPrice.hourlyMicroUsd, 60), 1_920)
  assert.equal(e2bAwakeSecondsMicroUsd(mediumPrice.hourlyMicroUsd, 300), 19_200)
})
