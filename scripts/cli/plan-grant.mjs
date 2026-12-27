#!/usr/bin/env node
// node --import tsx scripts/cli/plan-grant.mjs <workspace|organization> [--apply] < grant.json
import { Pool } from 'pg'
import { directDatabaseURL } from '../postgres-connection.mjs'
import { provisionPlan } from '../../lib/governance/provisioning.ts'
import { GovernanceError } from '../../lib/governance/errors.ts'

async function main() {
  const [target, flag, ...extra] = process.argv.slice(2)
  if (!['workspace', 'organization'].includes(target) || extra.length || (flag !== undefined && flag !== '--apply')) {
    throw new Error('invalid_arguments')
  }
  if (!process.env.DATABASE_URL) throw new Error('database_required')
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk
    if (Buffer.byteLength(input) > 16_384) throw new Error('input_too_large')
  }
  const pool = new Pool({ connectionString: directDatabaseURL(process.env.DATABASE_URL), max: 1, connectionTimeoutMillis: 10_000 })
  try { console.log(JSON.stringify(await provisionPlan(pool, target, JSON.parse(input), { apply: flag === '--apply' }))) }
  finally { await pool.end() }
}
main().catch(error => {
  // Never expose parser input or a database error from an operator session.
  console.error('plan_grant_failed', error instanceof GovernanceError ? error.detail : 'invalid_operation')
  process.exitCode = 1
})
