import { z } from 'zod'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { queryWorkspaceBalance } from '@/lib/abuse/store-queries'
import { metronome } from '@/lib/billing/metronome'

async function link() {
  const workspace = z.uuid().parse(process.argv[2]).toLowerCase()
  const exists = await workspacePool.query('SELECT 1 FROM mikka_workspaces WHERE id=$1', [workspace])
  if (!exists.rowCount) throw new Error('metronome_unknown_workspace')
  const { free, plan, purchased } = await queryWorkspaceBalance(pool, workspace)
  if (free + plan + purchased <= 0) throw new Error('metronome_no_funded_balance')

  const client = metronome()
  const customers = await client.v1.customers.list({ ingest_alias: `mikka:workspace:${workspace}` })
  const [customer] = customers.data
  if (customers.data.length !== 1 || customers.hasNextPage()) throw new Error('metronome_payer_missing')
  const contracts = await client.v2.contracts.list({ customer_id: customer.id, covering_date: new Date().toISOString() })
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

  const result = await pool.query(
    `INSERT INTO workspace_billing ("workspaceId","metronomeCustomerId","metronomeContractId") VALUES ($1,$2,$3)
     ON CONFLICT ("workspaceId") DO UPDATE SET "metronomeCustomerId"=$2,"metronomeContractId"=$3
     WHERE workspace_billing."metronomeCustomerId" IS NULL OR workspace_billing."metronomeCustomerId"=$2`,
    [workspace, customer.id, contract.id])
  if (!result.rowCount) throw new Error('metronome_binding_conflict')
  console.log('Verified Metronome usage contract for workspace', workspace)
}

link().catch(error => {
  console.error('Unable to link Metronome contract', error instanceof Error ? error.name : 'unknown')
  process.exitCode = 1
}).finally(() => Promise.all([pool.end(), workspacePool.end()]))
