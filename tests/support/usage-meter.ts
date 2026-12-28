import type { TestContext } from 'node:test'
import type { Pool } from 'pg'
import { parseMachineLedgerLabel } from '../../lib/cloud-computer/machine-pricing'

export function useTestUsageContract(t: TestContext) {
  t.mock.module(new URL('../../lib/billing/metronome.ts', import.meta.url).href, { namedExports: {
    authorizeUsage: async (db: Pool, payer: string, label: string) => {
      const { rows: [target] } = await db.query(`INSERT INTO workspace_billing ("workspaceId","metronomeCustomerId","metronomeContractId")
        VALUES ($1,gen_random_uuid(),gen_random_uuid()) ON CONFLICT ("workspaceId") DO UPDATE SET "workspaceId"=$1
        RETURNING "metronomeCustomerId" AS customer,"metronomeContractId" AS contract`, [payer])
      const dimensions = label.startsWith('machine/') ? parseMachineLedgerLabel(label) : {
        model: label, provider: 'fixture', context_tier: 'standard', service_tier: 'standard', region: 'global',
      }
      return { ...target, dimensions }
    },
  } })
}
