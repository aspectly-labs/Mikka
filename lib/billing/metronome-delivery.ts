import 'server-only'
import type { Pool } from 'pg'
import { APIError, type Metronome } from '@metronome/sdk'
import { settleLockedUsage } from '@/lib/abuse/store-settlement'
import { withExecutionDeadlineTransaction } from '@/lib/db/execution-deadline'
import { metronome, usageEvent, type Dimensions, type MeteredUsage } from './metronome'

interface Pending {
  id: string
  createdAt: Date
  state: string
  costMicroUsd: number | null
  metronomeCustomerId: string
  metronomeContractId: string
  metronomeDimensions: Dimensions
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  machineCompute: { activeSeconds: number; provisionedMs: number; activeVcpuMs: number } | null
}

function quantities(row: Pending): MeteredUsage {
  const dimensions = row.metronomeDimensions
  if ('model' in dimensions) {
    if (dimensions.service_tier === 'native_search') {
      if (!row.costMicroUsd) throw new Error('metronome_missing_receipt')
      return { ...dimensions, receipt_micro_usd: row.costMicroUsd }
    }
    const read = row.cacheReadTokens ?? 0
    const write = row.cacheWriteTokens ?? 0
    if (read + write > row.inputTokens) throw new Error('metronome_invalid_usage')
    return { ...dimensions, input_tokens: row.inputTokens - read - write, output_tokens: row.outputTokens,
      cached_input_tokens: read, cache_write_tokens: write }
  }
  const usage = row.machineCompute
  if (!usage) throw new Error('metronome_missing_measurement')
  return dimensions.provider === 'e2b'
    ? { provider: 'e2b', size: dimensions.size, active_seconds: usage.activeSeconds }
    : { provider: 'cloudflare', size: dimensions.size, provisioned_ms: usage.provisionedMs, active_vcpu_ms: usage.activeVcpuMs }
}

/** Only project the customer's flat, non-collecting usage contract onto the local
 * credit hold. Ingest owns billing. A preview cannot authorize a payment. */
async function quotedUsage(client: Metronome, contract: string, event: ReturnType<typeof usageEvent>) {
  const { customer_id, event_type, timestamp, properties } = event
  const { data } = await client.v1.customers.previewEvents({
    customer_id, mode: 'replace', events: [{ event_type, timestamp, properties }], skip_zero_qty_line_items: true,
  })
  const [invoice] = data
  const required = new Set(Object.entries(properties)
    .filter(([, value]) => typeof value === 'number' && value > 0).map(([key]) => key))
  if (data.length !== 1 || invoice?.contract_id !== contract || invoice.credit_type?.name !== 'USD (cents)' ||
      invoice.total <= 0 || invoice.line_items.length !== required.size ||
      !invoice.line_items.every(item => item.type === 'usage' && required.delete(item.product_custom_fields?.mikka_quantity ?? '')))
    throw new Error('metronome_incomplete_quote')
  return Math.round(invoice.total * 10_000)
}

async function prepareUsage(pool: Pool, client: Metronome, row: Pending) {
  const event = usageEvent(row.id, row.metronomeCustomerId, row.createdAt, quantities(row))
  if (row.state === 'unknown') {
    const cost = await quotedUsage(client, row.metronomeContractId, event)
    // Debit once. After an ambiguous ingest reply the frozen receipt only needs redelivery.
    await withExecutionDeadlineTransaction(pool, 'billingWrite', tx =>
      settleLockedUsage(tx, row.id, cost, row.inputTokens, row.outputTokens, undefined,
        { read: row.cacheReadTokens, write: row.cacheWriteTokens }, undefined, 'metronome'))
  }
  return { id: row.id, event }
}

/** Network calls never hold a database lock. Preview allows eight calls per
 * second. Already priced receipts only need a batched, idempotent ingest. */
export async function deliverMeteredUsage(pool: Pool, supplied?: Metronome) {
  const { rows } = await pool.query<Pending>(`WITH to_quote AS (
    SELECT id FROM hosted_usage WHERE "metronomeDueAt" <= now() AND state='unknown'
      ORDER BY "metronomeDueAt",id LIMIT 8 FOR UPDATE SKIP LOCKED
  ), to_send AS (
    SELECT id FROM hosted_usage WHERE "metronomeDueAt" <= now() AND state='settled'
      ORDER BY "metronomeDueAt",id LIMIT 92 FOR UPDATE SKIP LOCKED
  ), due AS (SELECT id FROM to_quote UNION ALL SELECT id FROM to_send)
  UPDATE hosted_usage u SET "metronomeDueAt"=now()+interval '1 minute'
    FROM due WHERE u.id=due.id RETURNING u.id,u.state,u."costMicroUsd"::float8 AS "costMicroUsd",u."createdAt",
      u."metronomeCustomerId",u."metronomeContractId",u."metronomeDimensions",
      u."inputTokens"::float8 AS "inputTokens",u."outputTokens"::float8 AS "outputTokens",
      u."cacheReadTokens"::float8 AS "cacheReadTokens",u."cacheWriteTokens"::float8 AS "cacheWriteTokens",
      u."machineCompute"`)
  if (!rows.length) return
  const client = supplied ?? metronome()
  const results = await Promise.allSettled(rows.map(row => prepareUsage(pool, client, row)))
  const ready = results.flatMap(result => {
    if (result.status === 'fulfilled') return [result.value]
    console.error('[billing] Metronome receipt pending', { error: result.reason instanceof Error ? result.reason.name : 'unknown' })
    return []
  })
  // A rejected payload belongs to one payer. Keep it for inspection without
  // replaying a permanent error or blocking another customer's delivery.
  const batches = Map.groupBy(ready, item => item.event.customer_id)
  const deliveries = await Promise.allSettled(Array.from(batches.values(), async batch => {
    const ids = batch.map(item => item.id)
    try {
      await client.v1.usage.ingest({ usage: batch.map(item => item.event) })
    } catch (error) {
      if (!(error instanceof APIError) || !error.status || error.status >= 500 || error.status === 429) throw error
      await pool.query(`UPDATE hosted_usage SET "metronomeDueAt"=NULL,"metronomeRejectedStatus"=$2
        WHERE id=ANY($1::text[]) AND "metronomeIngestedAt" IS NULL`, [ids, error.status])
      console.error('[billing] Metronome ingest rejected', { status: error.status, count: ids.length })
      return
    }
    await pool.query(`UPDATE hosted_usage SET "metronomeDueAt"=NULL,"metronomeIngestedAt"=now()
      WHERE id=ANY($1::text[]) AND "metronomeIngestedAt" IS NULL`, [ids])
  }))
  const failed = deliveries.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}
