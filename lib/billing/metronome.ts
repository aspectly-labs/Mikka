import 'server-only'
import { createHash } from 'node:crypto'
import Metronome from '@metronome/sdk'
import type { Pool } from 'pg'
import { PaidResourceError } from '@/lib/abuse/policy'
import { parseMachineLedgerLabel } from '@/lib/cloud-computer/machine-pricing'
import { isCatalogId } from '@/lib/model-catalog'
import { modelCatalog } from '@/lib/model-catalog-server'
import { gatewayLiteLlm } from '@/lib/model-gateway/config'
import { stripeConfig } from './stripe'

export function metronome(secret = stripeConfig()?.secretKey) {
  if (!secret) throw new Error('billingNotConfigured')
  return new Metronome({ bearerToken: secret, baseURL: 'https://api.metronome.com', timeout: 10_000, logLevel: 'off' })
}

export const workspaceIngestAlias = (workspaceId: string) => `mikka:workspace:${workspaceId}`

/** Only a currently contracted payer can use the hosted rate card. */
export async function contractedPayer(client: Metronome, workspaceId: string, at: string) {
  const alias = workspaceIngestAlias(workspaceId)
  const customers = await client.v1.customers.list({ ingest_alias: alias })
  const [customer] = customers.data
  if (customers.data.length !== 1 || customers.hasNextPage() || !customer) throw new Error('metronome_payer_missing')
  const contracts = await client.v2.contracts.list({ customer_id: customer.id, covering_date: at })
  const [contract] = contracts.data
  if (!contract?.rate_card_id || contracts.data.length !== 1 || contracts.hasNextPage() ||
      contract.billing_provider_configuration_schedule?.length || contract.customer_billing_provider_configuration ||
      contract.commits.length || contract.credits?.length || contract.recurring_credits?.length ||
      contract.recurring_commits?.length || contract.discounts?.length ||
      contract.scheduled_charges.length || contract.subscriptions?.length || contract.usage_filter.length)
    throw new Error('metronome_contract_missing')
  const { data: card } = await client.v1.contracts.rateCards.retrieve({ id: contract.rate_card_id })
  if (!card.aliases?.some(item => item.name === 'mikka-hosted-usage') || card.fiat_credit_type?.name !== 'USD (cents)')
    throw new Error('metronome_rate_card_missing')
  return { customer, contract, card }
}

export type MeteredTokens = {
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
export type MeteredCompute =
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
export type MeterTarget = { customer: string; contract: string; dimensions: Dimensions }

/** Resolve internal services on the same LiteLLM instance that will execute the call. */
async function resolveAlias(alias: string) {
  const gateway = gatewayLiteLlm()
  if (!gateway) throw new PaidResourceError('usage_cost_unavailable')
  const response = await fetch(gateway.url + '/v1/model/info', {
    headers: { authorization: 'Bearer ' + gateway.masterKey }, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new PaidResourceError('usage_cost_unavailable')
  const { data } = await response.json() as { data: { model_name: string; litellm_params: { model: string } }[] }
  const targets = data.filter(item => item.model_name === alias)
  if (targets.length !== 1) throw new PaidResourceError('usage_cost_unavailable')
  const target = targets[0].litellm_params.model
  return target.slice(target.indexOf('/') + 1)
}

async function meterFor(label: string, tier: string): Promise<{ dimensions: Dimensions; quantities: string[] }> {
  const machine = parseMachineLedgerLabel(label)
  if (machine) return {
    dimensions: machine,
    quantities: machine.provider === 'e2b' ? ['active_seconds'] : ['provisioned_ms', 'active_vcpu_ms'],
  }
  // Pro is a reasoning mode. It has no verified service-tier rate on this card.
  if (tier === 'pro') throw new PaidResourceError('usage_cost_unavailable')
  const id = isCatalogId(label) ? label : await resolveAlias(label)
  const model = (await modelCatalog()).find(entry => entry.id === id)
  if (!model?.pricing || model.variableProvider) throw new PaidResourceError('usage_cost_unavailable')
  const service = tier === 'fast' && model.vendor === 'openai' ? 'priority' : tier
  const dimensions = { model: id, provider: model.vendor, context_tier: 'standard', service_tier: service, region: 'global' }
  if (tier === 'native_search') return { dimensions, quantities: ['receipt_micro_usd'] }
  // The contract only covers standard context. Prompt length is unknown before dispatch.
  if (model.variableContext) throw new PaidResourceError('usage_cost_unavailable')
  const quantities = ['input_tokens', 'output_tokens']
  if (model.pricing.cacheRead !== undefined) quantities.push('cached_input_tokens')
  if (model.pricing.cacheWrite !== undefined) quantities.push('cache_write_tokens')
  return { dimensions, quantities }
}

export async function authorizeUsage(
  pool: Pick<Pool, 'query'>, payer: string, label: string, tier = 'standard', supplied?: Metronome,
): Promise<MeterTarget | null> {
  const { rows: [binding] } = await pool.query<{ customer: string; contract: string }>(
    `SELECT "metronomeCustomerId" AS customer, "metronomeContractId" AS contract
       FROM workspace_billing WHERE "workspaceId"=$1 AND "metronomeContractId" IS NOT NULL`, [payer])
  if (!binding) return null
  try {
    const { dimensions, quantities } = await meterFor(label, tier)
    const client = supplied ?? metronome()
    const rates = await client.v1.contracts.retrieveRateSchedule({
      customer_id: binding.customer, contract_id: binding.contract, at: new Date().toISOString(),
      selectors: [{ pricing_group_values: dimensions }],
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
    return { ...binding, dimensions }
  } catch (cause) {
    if (cause instanceof PaidResourceError) throw cause
    throw new PaidResourceError('usage_cost_unavailable', { cause })
  }
}
