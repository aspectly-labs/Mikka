import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('inventory neither guesses Thread IDs nor turns historical custody into access', { skip: !disposableDatabase() }, async () => {
  const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL })
  try {
    const alice = await seedUser(pool, 'inventory-owner'), bob = await seedUser(pool, 'inventory-other')
    const workspace = await seedWorkspace(pool, alice, [{ userId: alice, role: 'admin' }])
    const agentId = await seedAgent(pool, alice), issueId = await seedIssue(pool, alice, workspace.id)
    const query = await readFile(new URL('../scripts/ops/publication-thread-inventory.sql', import.meta.url), 'utf8')
    const published = async (opts: { owner?: string; linked?: boolean; tie?: boolean; archived?: boolean; spoof?: boolean } = {}) => {
      const runId = await seedRun(pool, { userId: alice, agentId, issueId, workspaceId: workspace.id })
      // Explicitly test the legacy root-ID collision: same UUID does not constitute a link.
      const threadId = opts.tie ? runId : randomUUID()
      await pool.query('INSERT INTO threads (id,workspace_id,owner_id,issue_id,archived_at) VALUES ($1,$2,$3,$4,$5)',
        [threadId, workspace.id, opts.owner ?? alice, opts.linked === false ? null : issueId, opts.archived ? new Date() : null])
      if (!opts.tie) await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=$1', [runId, threadId])
      await pool.query('INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey") VALUES ($1,$2,$3,$4,$5)',
        [runId, opts.spoof ? bob : alice, issueId, 'https://github.com/example/repo.git', 'v2/github.com/example/repo'])
      return { runId, threadId }
    }
    const archived = await published({ archived: true }), foreign = await published({ owner: bob })
    const unbound = await published({ tie: true }), detached = await published({ linked: false }), mismatch = await published({ spoof: true })
    const check = async () => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN READ ONLY')
        return (await client.query(query)).rows
      } finally { await client.query('ROLLBACK'); client.release() }
    }
    const rows = await check()
    for (const [row, disposition] of [[archived,'direct_match'],[foreign,'thread_owner_unproven'],
      [unbound,'no_recorded_thread'],[detached,'task_link_changed'],[mismatch,'run_owner_unproven']] as const) {
      const matching = rows.filter(r => r.run_id === row.runId)
      assert.equal(matching.length, 1)
      assert.deepEqual(matching[0], { run_id: row.runId, candidate_thread_id: row === archived ? row.threadId : null, attribution: disposition })
    }
  } finally { await pool.end() }
})
