import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { formatBlueprintsError, readWorkspaceBlueprints } from './blueprint-http'
import { OPEN_FACTORY_SPEC_VERSION } from './blueprint-spec'
import { factorySourceAllowed } from './public-flow'

test('readWorkspaceBlueprints enforces ACL/deleted/cancelled SQL filters, computes humanReviewCount, and caps recentRuns', async () => {
  const workspaceId = randomUUID()
  const ownerId = 'owner-bp-1'
  const queries: Array<{ sql: string; values: unknown[] }> = []
  const now = new Date('2026-12-28T22:00:00.000Z')

  const recentRows = Array.from({ length: 25 }, (_, i) => ({
    id: randomUUID(),
    issueId: randomUUID(),
    threadId: i % 2 === 0 ? randomUUID() : null,
    title: `Task ${i + 1}`,
    stage: i === 0 ? 'publish' : 'execute',
    status: i === 0 ? 'pending' : 'running',
    flowVersion: 2 as const,
    outcome: 'pull_request',
    blueprintId: 'core',
    workerId: i === 0 ? null : 'implementer',
    hasPendingQuestion: false,
    merged: false,
    accepted: false,
    updatedAt: now.toISOString(),
  }))

  const pool = {
    query: async (sql: string, values: unknown[]) => {
      queries.push({ sql, values })
      return {
        rows: [
          {
            stageRows: [
              // 2 running implement tasks
              { stage: 'execute', status: 'running', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: false, merged: false, accepted: false, cnt: 2 },
              // 1 spec task passed awaiting spec_approval gate -> waiting + humanReviewCount
              { stage: 'spec', status: 'passed', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: false, merged: false, accepted: false, cnt: 1 },
              // 1 publish task awaiting handoff human_review -> waiting + humanReviewCount
              { stage: 'publish', status: 'pending', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: false, merged: false, accepted: false, cnt: 1 },
              // 1 failed review task -> failed + humanReviewCount
              { stage: 'review', status: 'failed', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: false, merged: false, accepted: false, cnt: 1 },
              // 1 execute task with a pending question -> waiting + humanReviewCount
              { stage: 'execute', status: 'waiting', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: true, merged: false, accepted: false, cnt: 1 },
              // 3 completed answer tasks -> total only, NOT active/waiting/failed/humanReviewCount
              { stage: 'execute', status: 'passed', flowVersion: 2, outcome: 'answer', blueprintId: null, hasPendingQuestion: false, merged: false, accepted: false, cnt: 3 },
              // 2 merged approval tasks -> total only, NOT waiting/humanReviewCount
              { stage: 'approval', status: 'passed', flowVersion: 2, outcome: 'pull_request', blueprintId: null, hasPendingQuestion: false, merged: true, accepted: false, cnt: 2 },
            ],
            recentRows,
          },
        ],
      }
    },
  }

  const result = await readWorkspaceBlueprints(pool as never, { ownerId, workspaceId })
  assert.equal(queries.length, 1)
  assert.deepEqual(queries[0].values, [ownerId, workspaceId])

  const sql = queries[0].sql
  // Verify SQL never selects prompt, content, or rationale columns directly, and enforces ACL + visibility filters.
  assert.equal(/\br\.prompt\b|\bt\.reason\b/.test(sql), false)
  assert.ok(sql.includes('INNER JOIN issues i ON i.id = t."issueId" AND i."workspaceId" = t."workspaceId" AND i."ownershipState" = \'bound\''))
  assert.ok(sql.includes("t.status NOT IN ('cancelled', 'revoked')"))
  assert.ok(sql.includes("coalesce(i.content->'attrs'->'mikka', i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL"))
  assert.ok(sql.includes("i.status NOT IN ('done', 'canceled', 'duplicate')"))
  assert.ok(sql.includes("mikka_resource_acl_allowed('account', $1, i.\"workspaceId\", 'task', i.id, 'canReadContent')"))
  assert.ok(sql.includes(factorySourceAllowed))
  assert.ok(sql.includes('r."deletedAt" IS NULL'))
  assert.ok(sql.includes('q."candidateId" IS NOT DISTINCT FROM t."candidateId"'))
  assert.ok(sql.includes('q."answerId" IS NULL'))
  assert.ok(sql.includes('(q."expiresAt" IS NULL OR q."expiresAt" > now())'))

  assert.equal(result.version, 1)
  assert.equal(result.specVersion, OPEN_FACTORY_SPEC_VERSION)
  assert.equal(result.activeBlueprintId, 'core')
  assert.equal(result.blueprints.length, 1)
  assert.match(result.blueprints[0].digest, /^[a-f0-9]{64}$/)
  assert.ok(result.blueprints[0].yaml.includes('id: core'))

  assert.deepEqual(Object.keys(result.stageCounts), ['triage', 'spec', 'implement', 'review', 'handoff'])
  assert.deepEqual(result.stageCounts.triage, { active: 0, waiting: 0, failed: 0, total: 0 })
  assert.deepEqual(result.stageCounts.spec, { active: 0, waiting: 1, failed: 0, total: 1 })
  assert.deepEqual(result.stageCounts.implement, { active: 2, waiting: 1, failed: 0, total: 6 })
  assert.deepEqual(result.stageCounts.review, { active: 0, waiting: 0, failed: 1, total: 1 })
  assert.deepEqual(result.stageCounts.handoff, { active: 0, waiting: 1, failed: 0, total: 3 })
  assert.equal(result.humanReviewCount, 4)

  assert.equal(result.recentRuns.length, 25)
  assert.equal(result.recentRuns[0].stage, 'handoff')
  assert.equal(result.recentRuns[0].workerId, null)
  assert.equal(result.recentRuns[1].stage, 'implement')
  assert.equal(result.recentRuns[1].workerId, 'implementer')
  assert.equal('prompt' in result.recentRuns[0], false)
  assert.equal('route' in result.recentRuns[0], false)
})

test('formatBlueprintsError maps only scope validation errors to 400 and lets DB row parse errors propagate as 500', async () => {
  const emptyPool = {
    query: async () => ({ rows: [{ stageRows: [], recentRows: [] }] }),
  }
  const ok = await readWorkspaceBlueprints(emptyPool as never, { ownerId: 'owner-1', workspaceId: randomUUID() })
  assert.equal(ok.activeBlueprintId, 'core')
  assert.equal(ok.humanReviewCount, 0)

  let scopeError: unknown
  try {
    await readWorkspaceBlueprints(emptyPool as never, { ownerId: 'owner-1', workspaceId: 'not-a-uuid' })
  } catch (error) {
    scopeError = error
  }
  const bad = formatBlueprintsError(scopeError, 'req_test_bp_2')
  assert.equal(bad.status, 400)
  assert.equal(bad.headers.get('x-request-id'), 'req_test_bp_2')
  const errBody = await bad.json() as { error: { code: string; param: string; requestId: string } }
  assert.equal(errBody.error.code, 'VALIDATION_ERROR')
  assert.equal(errBody.error.param, 'workspaceId')
  assert.equal(errBody.error.requestId, 'req_test_bp_2')

  // Corrupted DB row ZodError must NOT be downgraded to 400 VALIDATION_ERROR!
  const corruptedPool = {
    query: async () => ({ rows: [{ stageRows: [{ stage: 'corrupted_stage' }], recentRows: [] }] }),
  }
  let dbParseError: unknown
  try {
    await readWorkspaceBlueprints(corruptedPool as never, { ownerId: 'owner-1', workspaceId: randomUUID() })
  } catch (error) {
    dbParseError = error
  }
  assert.throws(() => formatBlueprintsError(dbParseError, 'req_test_bp_db'))
})
