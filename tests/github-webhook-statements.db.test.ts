// #1212: how many database statements one verified GitHub delivery runs, on a
// real PostgreSQL, per common event. GitHub sends Mikka every pull_request,
// issue_comment and push on the repositories the App is installed on, so these
// budgets are a hard ceiling; raise one only with the reason in the PR.
// The Decisions API is replaced by a judge that gives no answer: what a
// notification costs after a model answers is the model path's own budget.
import assert from 'node:assert/strict'
import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { after, before, mock, test } from 'node:test'
import pg from 'pg'
import { isE2eTarget } from './helpers/e2e-target.mjs'
import { seedFixtureWorkspace } from './helpers/task-workspace'

const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('GitHub webhook statement tests require matching isolated loopback _e2e URLs')

const secret = 'statement-count-webhook-secret'
const originalEdition = process.env.MIKKA_EDITION
after(() => { if (originalEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = originalEdition })
const callbacks: Array<() => unknown> = []
mock.module('@/lib/server-runtime/server', { namedExports: { after: (callback: () => unknown) => { callbacks.push(callback) } } })
mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: {
  decide: async () => null, invokeDecision: async () => null, callDecisionRequest: async () => { throw new Error('no model in this test') },
} })

// Every statement goes through Client.query (pool.query and drizzle alike); `bytes` adds up the JSON of the rows it returned.
let counting = false
const statements: string[] = []
const received = { bytes: 0, matterFields: [] as string[][] }
const query = pg.Client.prototype.query
pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
  if (counting) {
    const text = args[0]
    const statement = String(typeof text === 'string' ? text : (text as { text?: string })?.text ?? '').replace(/\s+/g, ' ')
    statements.push(statement)
    const add = (value: pg.QueryResult) => {
      received.bytes += JSON.stringify(value?.rows ?? []).length
      if (value.command === 'SELECT' && statement.includes('"attention_matters"')) received.matterFields.push(value.fields.map(field => field.name))
    }
    const last = args.length - 1
    // pool.query hands Client.query a callback; drizzle and direct client calls take the promise.
    if (typeof args[last] === 'function') {
      const callback = args[last] as (error: unknown, value: unknown) => void
      args[last] = (error: unknown, value: pg.QueryResult) => { if (!error) add(value); callback(error, value) }
    } else {
      const result = (query as (...a: unknown[]) => unknown).apply(this, args)
      if (result instanceof Promise) void result.then(add, () => {})
      return result
    }
  }
  return (query as (...a: unknown[]) => unknown).apply(this, args)
} as typeof query

let POST: typeof import('../app/api/webhooks/github/route')['POST']
let pool: pg.Pool
before(async () => {
  if (!valid) return
  // This suite measures the official App's existing webhook path. Community
  // installations load their own encrypted App in the manifest DB suite.
  process.env.MIKKA_EDITION = 'cloud'
  process.env.GITHUB_WEBHOOK_SECRET = secret
  ;({ POST } = await import('../app/api/webhooks/github/route'))
  ;({ pool } = await import('../lib/db'))
  // Factory's GitHub access module initializes auth during a merged-PR delivery.
  // Finish that same instance's startup before counting per-delivery statements.
  await (await import('../lib/auth')).auth.$context
})

/** Runs one signed delivery and its background work; returns the statements it sent. */
async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload)
  statements.length = 0
  received.bytes = 0
  received.matterFields.length = 0
  callbacks.length = 0
  counting = true
  try {
    const response = await POST(new Request('https://preview.example.test/mikka/api/webhooks/github', {
      method: 'POST', body, headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
    }))
    assert.ok([202, 204].includes(response.status), `${event}: ${response.status}`)
    for (const callback of callbacks) await callback()
  } finally { counting = false }
  return [...statements]
}

const pullRequest = (url: string, number: number, action: string, extra: Record<string, unknown> = {}) => ({
  action, number, repository: { full_name: 'o/r' }, sender: { id: 1, login: 'someone', type: 'User' },
  pull_request: { number, html_url: url, title: 'Fix the login page', state: 'open', draft: false, merged_at: null, additions: 10, deletions: 2,
    user: { id: 1 }, head: { sha: 'a'.repeat(40) }, merge_commit_sha: null, updated_at: '2026-11-05T00:00:00Z', ...extra },
})

test('one GitHub delivery stays within its statement budget', { skip: !valid, timeout: 120_000 }, async t => {
  const owner = `gh-stmt-${randomUUID()}`
  // The preceding run-publication suite keeps its audit rows and GitHub accounts starting at 800001.
  const githubId = randomInt(1_000_000_000_000, 2_000_000_000_000)
  const issueId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), number = 1000 + Math.floor(Math.random() * 100_000)
  const delivered = `https://github.com/o/r/pull/${number}`, unrelated = `https://github.com/o/r/pull/${number + 1}`
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'O',$2,true,now(),now())`, [owner, `${owner}@example.invalid`])
  const workspaceId = await seedFixtureWorkspace(pool, owner)
  await pool.query(`INSERT INTO account (id,"accountId","providerId","userId","createdAt","updatedAt") VALUES ($1,$2,'github',$3,now(),now())`, [randomUUID(), githubId, owner])
  await pool.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,$2,'Coder','codex')`, [agentId, owner])
  await pool.query(`INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId") VALUES ($1,$2,'Delivered',$3,'review','normal',$4)`,
    [issueId, owner, JSON.stringify({ type: 'doc', attrs: { mikka: { pullRequests: [{ url: delivered, state: 'open' }] } }, content: [] }), workspaceId])
  await pool.query(`INSERT INTO agent_runs (id,"userId","issueId","agentId",status,prompt) VALUES ($1,$2,$3,$4,'succeeded','Fix it')`, [runId, owner, issueId, agentId])
  await pool.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest") VALUES ($1,$2,$3,'https://github.com/o/r','o/r','published',$4)`,
    [runId, owner, issueId, JSON.stringify({ url: delivered, state: 'open' })])
  t.after(async () => {
    for (const table of ['attention_matters', 'suggestions']) await pool.query(`DELETE FROM ${table} WHERE "userId"=$1`, [owner])
    await pool.query('DELETE FROM run_publications WHERE "runId"=$1', [runId])
    await pool.query('DELETE FROM issue_versions WHERE "issueId"=$1', [issueId])
    await pool.query('DELETE FROM agent_runs WHERE id=$1', [runId])
    await pool.query('DELETE FROM issues WHERE id=$1', [issueId])
    await pool.query('DELETE FROM agents WHERE id=$1', [agentId])
    await pool.query('DELETE FROM account WHERE "userId"=$1', [owner])
    await pool.query('DELETE FROM "user" WHERE id=$1', [owner])
    await pool.end()
  })
  const budget = async (label: string, event: string, payload: unknown, most: number) => {
    const sent = await deliver(event, payload)
    t.diagnostic(`${label}: ${sent.length} statements`)
    assert.ok(sent.length <= most, `${label}: ${sent.length} statements, budget ${most}\n${sent.join('\n')}`)
    return sent
  }

  // One more for each PR, issue, comment, review or check delivery that maps to an 自动化 event (decision
  // 2026-11-15-1704): a single indexed read of the active automations with event triggers on that repository.
  await budget('push', 'push', { ref: 'refs/heads/main', repository: { full_name: 'o/r' } }, 0)
  await budget('pull_request labeled', 'pull_request', pullRequest(delivered, number, 'labeled'), 1)
  await budget('pull_request opened, a PR Mikka never delivered', 'pull_request', pullRequest(unrelated, number + 1, 'opened'), 2)
  await budget('pull_request synchronize, new line counts', 'pull_request', pullRequest(delivered, number, 'synchronize'), 3)
  await budget('pull_request synchronize, nothing stored changed', 'pull_request', pullRequest(delivered, number, 'synchronize'), 3)
  const merged = await budget('pull_request closed+merged', 'pull_request',
    pullRequest(delivered, number, 'closed', { state: 'closed', merged: true, merged_at: '2026-11-05T01:00:00Z', merge_commit_sha: 'b'.repeat(40) }), 4)
  assert.ok(merged.some(text => text.includes('factory_tasks')), 'the merge still looks for Factory tasks waiting on the PR')
  const { rows: [publication] } = await pool.query('SELECT "pullRequest" FROM run_publications WHERE "runId"=$1', [runId])
  assert.equal(publication.pullRequest.state, 'merged', 'the delivery shows the merge')
  await pool.query('UPDATE run_publications SET "remoteKey"=$2 WHERE "runId"=$1', [runId, 'v2/github.com/o/r'])
  for (const [event, action] of [['pull_request_review', 'dismissed'], ['pull_request_review_comment', 'edited']]) {
    const reads = await budget(`${event} ${action}`, event, { action, repository: { full_name: 'o/r' },
      pull_request: { number, html_url: delivered }, review: { body: 'private review must not be persisted' },
      comment: { body: 'private comment must not be persisted' } }, 1)
    assert.equal(reads.length, 1)
    assert.ok(!reads[0].includes('private'), 'webhook bodies never become state or query text')
  }
  await budget('review with a mismatched URL', 'pull_request_review', {
    action: 'dismissed', repository: { full_name: 'o/r' }, pull_request: { number, html_url: unrelated },
  }, 0)
  await budget('issue_comment on an issue by someone without Mikka', 'issue_comment',
    { action: 'created', repository: { full_name: 'o/r' }, sender: { id: 2, login: 'other' }, issue: { number, user: { id: 999_999_999 }, title: 'Bug' }, comment: { id: 1, body: 'hi', created_at: '2026-11-05T00:00:00Z' } }, 2)
  // The person's recent matters, each with the evidence a few notices leave (~10 KB).
  const notices = Array.from({ length: 6 }, (_, n) => ({ title: `Notice ${n}`, excerpt: 'x'.repeat(1_500), occurredAt: '2026-11-04T00:00:00Z' }))
  const now = new Date()
  const ids = Array.from({ length: 11 }, () => randomUUID())
  for (let n = ids.length - 1; n >= 0; n--) {
    const key = `github:o/r#${n}`
    const keys = n === 10 ? [key, 'github:o/r#99'] : [key]
    await pool.query(`INSERT INTO attention_matters (id,"userId","matterKey",source,title,level,assessment,evidence,state,"updatedAt")
      VALUES ($1,$2,$3,'github',$4,'normal',$5,$6,'quiet',$7)`, [ids[n], owner, key, `Matter ${n}`,
      JSON.stringify({ cost: true, note: 'y'.repeat(500) }), JSON.stringify({ keys, latest: notices[0], notices }), new Date(now.getTime() - n * 1_000)])
  }
  const commentPayload = { action: 'created', repository: { full_name: 'o/r' }, sender: { id: 2, login: 'other' }, issue: { number, user: { id: githubId }, title: 'Bug' }, comment: { id: githubId, body: 'hi', created_at: '2026-11-05T00:00:00Z' } }
  const { githubWebhookNotifications } = await import('../lib/suggestions/sources')
  const recipients = await githubWebhookNotifications('issue_comment', commentPayload)
  assert.deepEqual(recipients.map(notification => notification.userId), [owner], 'the budget measures a single recipient')
  await budget('issue_comment on the person\'s issue (judge gives no answer)', 'issue_comment', commentPayload, 8)
  t.diagnostic(`issue_comment on the person's issue: ${received.bytes} bytes of rows`)
  assert.ok(received.bytes < 5_000, `${received.bytes} bytes of rows`)
  assert.deepEqual(received.matterFields.map(fields => fields.sort()), [['id', 'isMatch', 'level', 'reason', 'state', 'title']])

  const { judgmentContext } = await import('../lib/attention/store')
  const summary = { level: 'normal', state: 'quiet', reason: null }
  const hit = await judgmentContext(owner, 'github:o/r#0', now)
  assert.deepEqual(hit.same, { ...summary, id: ids[0], title: 'Matter 0' })
  assert.deepEqual(hit.matters, ids.slice(1).map((_, i) => ({ ...summary, id: `m${i + 1}`, title: `Matter ${i + 1}` })))
  assert.deepEqual(hit.matters.map(matter => hit.ids.get(matter.id)), ids.slice(1))
  const miss = await judgmentContext(owner, 'github:o/r#98', now)
  assert.equal(miss.same, null)
  assert.deepEqual([...miss.ids.values()], ids.slice(0, 10))
  assert.deepEqual(await judgmentContext(randomUUID(), 'github:o/r#0', now), { same: null, matters: [], ids: new Map() })

  // Only Matter 0 is still in the inclusive window. The older alias still matches.
  const later = new Date(now.getTime() + 60 * 86_400_000)
  assert.deepEqual(await judgmentContext(owner, 'github:o/r#99', later), {
    same: { ...summary, id: ids[10], title: 'Matter 10' },
    matters: [{ ...summary, id: 'm1', title: 'Matter 0' }],
    ids: new Map([['m1', ids[0]]]),
  })
})
