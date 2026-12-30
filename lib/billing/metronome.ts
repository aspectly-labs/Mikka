import 'server-only'
import { createHash } from 'node:crypto'
import Metronome from '@metronome/sdk'
import type { Pool } from 'pg'
import { PaidResourceError } from '@/lib/abuse/policy'
import { parseMachineLedgerLabel } from '@/lib/cloud-computer/machine-pricing'
import { isCatalogId, type CatalogModel } from '@/lib/model-catalog'
import { modelQuote } from '@/lib/model-catalog-server'
import { stripeConfig } from './stripe'

export function metronome(secret = stripeConfig()?.secretKey) {
  if (!secret) throw new Error('billingNotConfigured')
  return new Metronome({ bearerToken: secret, baseURL: 'https://api.metronome.com', timeout: 10_000, logLevel: 'off' })
}

type MeteredTokens = {
  model: string
  provider: string
  context_tier: string
  service_tier: string
  region: string
  input_tokens: number
  cached_input_tokens: number
  cache_write_tokens: number
  output_tokens: number
}
type MeteredCompute =
  | { provider: 'e2b'; size: string; active_seconds: number }
  | { provider: 'cloudflare'; size: string; provisioned_ms: number; active_vcpu_ms: number }

// Native search providers supply one all-inclusive charge. Counting tokens as
// well would bill the same generation twice.
export type MeteredUsage = MeteredTokens | MeteredCompute | (ModelDimensions & { receipt_micro_usd: number })

export function usageEvent(id: string, customerId: string, at: Date, properties: MeteredUsage) {
  return {
    transaction_id: createHash('sha256').update(id).digest('hex'),
    customer_id: customerId,
    timestamp: at.toISOString(),
    event_type: 'receipt_micro_usd' in properties ? 'mikka-native-search' : 'model' in properties ? 'token-billing' : 'mikka-compute',
    properties,
  }
}

type ModelDimensions = Pick<MeteredTokens, 'model' | 'provider' | 'context_tier' | 'service_tier' | 'region'>
export type Dimensions = ModelDimensions | Pick<MeteredCompute, 'provider' | 'size'>
type Meter = { dimensions: Dimensions; readonly roleSelector?: string }
export type MeterTarget = Meter & { customer: string; contract: string }

async function meterFor(offer: CatalogModel | string, tier: string): Promise<Meter & { quantities: string[] }> {
  const machine = typeof offer === 'string' && parseMachineLedgerLabel(offer)
  if (machine) return {
    dimensions: machine,
    quantities: machine.provider === 'e2b' ? ['active_seconds'] : ['provisioned_ms', 'active_vcpu_ms'],
  }
  // Pro is a reasoning mode. It has no verified service-tier rate on this card.
  if (tier === 'pro') throw new PaidResourceError('usage_cost_unavailable')
  const quote = typeof offer === 'string' ? await modelQuote(offer) : { model: offer, roleSelector: undefined }
  const model = quote?.model
  if (!model?.pricing || !isCatalogId(model.id) || model.variableProvider) throw new PaidResourceError('usage_cost_unavailable')
  const service = tier === 'fast' && model.vendor === 'openai' ? 'priority' : tier
  const dimensions = { model: model.id, provider: model.vendor, context_tier: 'standard', service_tier: service, region: 'global' }
  if (tier === 'native_search') return { dimensions, quantities: ['receipt_micro_usd'] }
  // The contract only covers standard context. Prompt length is unknown before dispatch.
  if (model.variableContext) throw new PaidResourceError('usage_cost_unavailable')
  const quantities = ['input_tokens', 'output_tokens']
  if (model.pricing.cacheRead !== undefined) quantities.push('cached_input_tokens')
  if (model.pricing.cacheWrite !== undefined) quantities.push('cache_write_tokens')
  return { dimensions, quantities, roleSelector: quote?.roleSelector }
}

export async function authorizeUsage(
  pool: Pick<Pool, 'query'>, payer: string, label: CatalogModel | string, tier = 'standard', supplied?: Metronome,
): Promise<MeterTarget | null> {
  const { rows: [binding] } = await pool.query<{ customer: string; contract: string }>(
    `SELECT "metronomeCustomerId" AS customer, "metronomeContractId" AS contract
       FROM workspace_billing WHERE "workspaceId"=$1 AND "metronomeContractId" IS NOT NULL`, [payer])
  if (!binding) return null
  try {
    const { quantities, ...meter } = await meterFor(label, tier)
    const client = supplied ?? metronome()
    const rates = await client.v1.contracts.retrieveRateSchedule({
      customer_id: binding.customer, contract_id: binding.contract, at: new Date().toISOString(),
      selectors: [{ pricing_group_values: meter.dimensions }],
    })
    const covered = new Set<string>()
    for (const item of rates.data) {
      const field = item.product_custom_fields.mikka_quantity
      const rate = item.override_rate ?? item.list_rate
      if (!item.entitled || !field || covered.has(field) || rate.rate_type !== 'FLAT' ||
          rate.credit_type?.name !== 'USD (cents)' || rate.price === undefined || rate.price <= 0)
        throw new PaidResourceError('usage_cost_unavailable')
      covered.add(field)
    }
    if (rates.next_page || quantities.some(field => !covered.has(field)))
      throw new PaidResourceError('usage_cost_unavailable')
    return { ...binding, ...meter }
  } catch (cause) {
    if (cause instanceof PaidResourceError) throw cause
    throw new PaidResourceError('usage_cost_unavailable', { cause })
  }
}
