import { z } from 'zod'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { queryWorkspaceBalance } from '@/lib/abuse/store-queries'
import { contractedPayer, metronome } from '@/lib/billing/metronome'

async function link() {
  const workspace = z.uuid().parse(process.argv[2]).toLowerCase()
  const exists = await workspacePool.query('SELECT 1 FROM mikka_workspaces WHERE id=$1', [workspace])
  if (!exists.rowCount) throw new Error('metronome_unknown_workspace')
  const { free, plan, purchased } = await queryWorkspaceBalance(pool, workspace)
  if (free + plan + purchased <= 0) throw new Error('metronome_no_funded_balance')
  const { customer, contract } = await contractedPayer(metronome(), workspace, new Date().toISOString())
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
