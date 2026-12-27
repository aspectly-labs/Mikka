import { z } from 'zod'
import { pool } from '@/lib/db'
import { contractedPayer, metronome } from '@/lib/billing/metronome'

async function link() {
  const workspace = z.uuid().parse(process.argv[2]).toLowerCase()
  const { customer, contract } = await contractedPayer(metronome(), workspace, new Date().toISOString())
  const result = await pool.query(
    `UPDATE workspace_billing SET "metronomeCustomerId"=$2,"metronomeContractId"=$3
     WHERE "workspaceId"=$1 AND ("metronomeCustomerId" IS NULL OR "metronomeCustomerId"=$2)`,
    [workspace, customer.id, contract.id])
  if (!result.rowCount) throw new Error('metronome_binding_conflict')
  console.log('Verified Metronome usage contract for workspace', workspace)
}

link().catch(error => {
  console.error('Unable to link Metronome contract', error instanceof Error ? error.name : 'unknown')
  process.exitCode = 1
}).finally(() => pool.end())
