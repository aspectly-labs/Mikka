import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

// The hourly backfill against stubbed Composio and storage: one person's revoked
// provider token must not fail the run or stop the people after them.
const NOTION_401 = '{"object":"error","status":401,"code":"unauthorized","message":"API token is invalid.","additional_data":{"reason":"token_invalid"}}'
const people = ['person-revoked', 'person-ok']
// A person whose connected-apps read never answers (a stalled provider call or database connection).
const stalled = new Set<string>()
const limits: unknown[] = []
const missingClaims = new Map<string, boolean>()
const attemptedClaims: string[] = []
const checkedExisting: string[] = []
const lostLeases = new Set<string>()
let expireDuring: 'notion-page' | 'clear' | 'account-page' | null = null
const accountPages: string[] = []
let failure: (userId: string) => string | null = () => null
let githubSweep: (options: { deadline?: number }) => Promise<unknown> = async () => null
let composioLookups = 0
const ingested: unknown[][] = []
const marked: unknown[][] = []
const cleared: unknown[][] = []
const notionCalls: { userId: string; input: { page_size?: number; start_cursor?: string } }[] = []
const stamps: { reconciledAt: unknown }[] = []
const notionPages: Record<string, number> = {}
// Which page a person's failure lands on (default 1 = the read fails outright).
const failAfter: Record<string, number> = {}
const page = (id: string) => ({ object: 'page', id, url: `https://www.notion.so/${id}`, last_edited_time: new Date().toISOString(), properties: { title: { type: 'title', title: [{ plain_text: 'Plan' }] } } })

let reconcile: typeof import('./reconcile')
before(async () => {
  mock.module('./github-redelivery', { namedExports: { redeliverFailedGitHubWebhooks: (options: { deadline?: number }) => githubSweep(options) } })
  mock.module('./sources', { namedExports: { ensureComposioTriggers: async (owner: string) => { checkedExisting.push(owner) }, linearWebhookNotifications: async () => [] } })
  mock.module('./reconcile-people', { namedExports: { dueReconcilePeople: async (_pool: unknown, _now: Date, _interval: number, count: number) => {
    limits.push(count)
    return people.map(userId => ({ userId, missing: missingClaims.has(userId) }))
  }, claimReconcilePerson: async (_pool: unknown, owner: { userId: string; missing: boolean }) => {
    attemptedClaims.push(owner.userId)
    return owner.missing && !missingClaims.get(owner.userId) ? null : 'synthetic-test-lease'
  }, holdsReconcilePerson: async (_pool: unknown, owner: string) => !lostLeases.has(owner), finishReconcilePerson: async (_pool: unknown, _id: string, _lease: string, success: boolean, now: Date) => {
    stamps.push({ reconciledAt: success ? now : null }); return true
  } } })
  mock.module('./store', { namedExports: { ingestNotifications: async (notifications: unknown[]) => { ingested.push(notifications) } } })
  mock.module('@/lib/composio-account-store', { namedExports: {
    markComposioNeedsReconnect: async (u: string, provider: string, id: string) => { marked.push([u, provider, id]) },
    clearComposioNeedsReconnect: async (u: string, id: string) => { cleared.push([u, id]); if (expireDuring === 'clear') lostLeases.add(u) },
  } })
  // The per-owner read of already-ingested Notion pages is distinct from the scheduled selector above.
  mock.module('@/lib/db', { namedExports: { db: { transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute: async () => ({ rowCount: 1 }) }), select: () => ({ from: () => ({ where: async () => [] }) }),
    update: () => ({ set: (value: unknown) => { stamps.push(value as { reconciledAt: unknown }); return { where: async () => [] } } }),
  }, pool: null } })
  mock.module('@/lib/composio', { namedExports: {
    getComposio: () => {
      composioLookups++
      return { connectedAccounts: { list: async ({ userIds, cursor }: { userIds: string[]; cursor?: string }) => {
        const owner = userIds[0]
        if (stalled.has(owner)) return new Promise(() => {})
        if (expireDuring === 'account-page') { accountPages.push(owner); lostLeases.add(owner) }
        return { items: [{ id: `acct-${owner}`, status: 'ACTIVE', isDisabled: false, toolkit: { slug: expireDuring === 'clear' ? 'gmail' : 'notion' } }],
          nextCursor: expireDuring === 'account-page' && !cursor ? 'second' : null }
      } } }
    },
    runComposioAction: async (userId: string, action?: string, input?: { page_size?: number; start_cursor?: string }) => {
      const error = failure(userId)
      if (action === 'list_recent_notion_pages') {
        notionCalls.push({ userId, input: input ?? {} })
        if (expireDuring === 'notion-page') lostLeases.add(userId)
        const seen = (notionPages[userId] = (notionPages[userId] ?? 0) + 1)
        if (error && seen >= (failAfter[userId] ?? 1)) return { error, accountId: `acct-${userId}` }
        // The first answer says more pages exist; the follow-up must carry its cursor.
        return seen === 1
          ? { data: { results: [page(`${userId}-page`)], has_more: true, next_cursor: 'cursor-2' }, accountId: `acct-${userId}` }
          : { data: { results: [page(`${userId}-page2`)], has_more: false }, accountId: `acct-${userId}` }
      }
      if (error) return { error, accountId: `acct-${userId}` }
      return { data: { results: [] }, accountId: `acct-${userId}` }
    },
  } })
  reconcile = await import('./reconcile')
})
beforeEach(() => {
  ingested.length = 0; marked.length = 0; cleared.length = 0; notionCalls.length = 0; stamps.length = 0; limits.length = 0
  lostLeases.clear(); accountPages.length = 0; expireDuring = null
  stalled.clear(); missingClaims.clear(); attemptedClaims.length = 0; checkedExisting.length = 0
  for (const key of Object.keys(notionPages)) delete notionPages[key]
  for (const key of Object.keys(failAfter)) delete failAfter[key]
  failure = () => null
  githubSweep = async () => null
  composioLookups = 0
})

test('GitHub failure preserves its deadline and does not skip remaining provider work within budget', async () => {
  const deadline = Date.now() + 5000
  let observedDeadline: number | undefined
  githubSweep = async options => {
    observedDeadline = options.deadline
    throw new Error('synthetic-private-provider-detail')
  }
  const errors = mock.method(console, 'error', () => {})
  try {
    const result = await reconcile.reconcileSuggestions({ deadline })
    assert.equal(observedDeadline, deadline)
    assert.deepEqual(result.failed, { github: 1 })
    assert.equal(result.people, 2)
    assert.equal(result.read.notion, 4)
    assert.equal(stamps.length, 2)
    assert.ok(errors.mock.calls.every(call => !JSON.stringify(call.arguments).includes('synthetic-private-provider-detail')))
  } finally { errors.mock.restore() }
})

test('an exhausted GitHub deadline starts no new Composio lookup or people query', async () => {
  const deadline = Date.now() - 1
  let observedDeadline: number | undefined
  githubSweep = async options => {
    observedDeadline = options.deadline
    throw new DOMException('Request deadline exceeded', 'TimeoutError')
  }
  const errors = mock.method(console, 'error', () => {})
  try {
    const result = await reconcile.reconcileSuggestions({ deadline })
    assert.equal(observedDeadline, deadline)
    assert.deepEqual(result.failed, { github: 1 })
    assert.equal(composioLookups, 0)
    assert.deepEqual(limits, [])
    assert.deepEqual(notionCalls, [])
    assert.deepEqual(stamps, [])
  } finally { errors.mock.restore() }
})

test('a revoked provider token skips that person as needing reconnecting; the run goes on and does not fail', async () => {
  failure = userId => userId === 'person-revoked' ? NOTION_401 : null
  const warnings = mock.method(console, 'warn', () => {})
  const errors = mock.method(console, 'error', () => {})
  try {
    const result = await reconcile.reconcileSuggestions()
    assert.equal(result.people, 2)
    assert.deepEqual(result.failed, {}, 'not a failed run')
    assert.deepEqual(result.reconnect, { notion: 1 })
    assert.equal(result.read.notion, 2, 'the next person is still read, both pages')
    assert.equal(errors.mock.callCount(), 0)
    assert.equal(stamps.length, 2, 'both people were stamped')
    assert.ok(stamps.every(value => value.reconciledAt instanceof Date), 'clean passes stamp the reconcile time')
    // The refused account is marked for the person to reconnect; the one that read fine is cleared.
    assert.deepEqual(marked, [['person-revoked', 'notion', 'acct-person-revoked']])
    assert.deepEqual(cleared, [['person-ok', 'acct-person-ok']])
    // The provider's answer concerns the person's credentials and is not logged.
    assert.ok(warnings.mock.calls.every(call => !JSON.stringify(call.arguments).includes('API token is invalid')))
  } finally { warnings.mock.restore(); errors.mock.restore() }
})

test('any other provider failure is still a failed read', async () => {
  failure = userId => userId === 'person-revoked' ? '{"object":"error","status":502,"code":"service_unavailable"}' : null
  const errors = mock.method(console, 'error', () => {})
  try {
    const result = await reconcile.reconcileSuggestions()
    assert.deepEqual(result.failed, { notion: 1 })
    assert.deepEqual(result.reconnect, {})
    assert.equal(result.read.notion, 2)
    assert.deepEqual(marked, [], 'a provider outage is not the person\'s to reconnect')
    assert.ok(stamps.some(value => value.reconciledAt === null), 'the failed pass stays due')
    assert.ok(stamps.some(value => value.reconciledAt instanceof Date), 'the clean pass is stamped')
  } finally { errors.mock.restore() }
})

test('a failed later Notion page keeps the fetched pages and stays due', async () => {
  failAfter['person-revoked'] = 2
  failure = userId => userId === 'person-revoked' ? '{"status":502}' : null
  const errors = mock.method(console, 'error', () => {})
  try {
    const result = await reconcile.reconcileSuggestions()
    assert.equal(result.failed.notion, 1, 'the broken tail counts as a failed read')
    assert.ok(ingested.some(notifications => notifications.length > 0), 'the first page\'s edits were ingested')
    assert.ok(stamps.some(value => value.reconciledAt === null), 'the partial pass stays due')
    assert.ok(stamps.some(value => value.reconciledAt instanceof Date), 'the clean pass is stamped')
    assert.ok(errors.mock.calls.every(call => !JSON.stringify(call.arguments).includes('502')), 'only the error name is logged')
  } finally { errors.mock.restore() }
})

test('the Notion read follows the cursor its first answer gave', async () => {
  await reconcile.reconcileSuggestions()
  const okCalls = notionCalls.filter(call => call.userId === 'person-ok')
  assert.equal(okCalls.length, 2, 'has_more keeps the read going')
  assert.equal(okCalls[1].input.start_cursor, 'cursor-2')
})

test('scheduled discovery repairs a claimed missing owner, not a lost claim or a list read', async () => {
  missingClaims.set('person-revoked', false)
  missingClaims.set('person-ok', true)
  const result = await reconcile.reconcileSuggestions()
  assert.deepEqual([...attemptedClaims].sort(), [...people].sort())
  assert.deepEqual(checkedExisting, ['person-ok'], 'only the winner runs the provider check')
  assert.equal(result.people, 1)
  assert.equal(stamps.length, 1)
  assert.ok(notionCalls.length > 0 && notionCalls.every(call => call.userId === 'person-ok'))
})

test('one run reads a bounded number of people, least recently checked first', async () => {
  const result = await reconcile.reconcileSuggestions()
  assert.deepEqual(limits, [reconcile.PEOPLE_PER_RUN], 'the people read carries a LIMIT')
  assert.ok(reconcile.PEOPLE_PER_RUN > 0 && reconcile.PEOPLE_PER_RUN <= 200)
  assert.equal(result.overran, undefined)
})

test('a pass that never answers does not hold the run past its deadline', async () => {
  stalled.add('person-revoked')
  const warnings = mock.method(console, 'warn', () => {})
  try {
    const started = Date.now()
    const result = await reconcile.reconcileSuggestions({ deadline: started + 200 })
    assert.ok(Date.now() - started < 2_000, 'the run answers at its deadline')
    assert.equal(result.overran, 1, 'the stalled pass is reported')
    assert.equal(result.deferred, 1, 'and left for the next run')
    assert.equal(result.people, 1, 'the other person in the batch still finished')
    assert.equal(stamps.length, 1, 'only the finished pass was stamped')
    assert.deepEqual(result.failed, {}, 'stopping at the deadline is not a failed read')
  } finally { warnings.mock.restore() }
})

test('needsReconnect recognises refused authorization only', () => {
  for (const message of [NOTION_401, '{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', 'Request failed with status code 401: Unauthorized', 'invalid_token'])
    assert.equal(reconcile.needsReconnect(message), true, message)
  for (const message of ['{"status":500,"code":"internal_server_error"}', 'fetch failed', 'integrationActionFailed', 'rate_limited', '{"status":429}'])
    assert.equal(reconcile.needsReconnect(message), false, message)
})

test('a lost claim cannot request another Notion or account-list page', async () => {
  expireDuring = 'notion-page'
  await reconcile.reconcileSuggestions()
  assert.equal(notionCalls.length, people.length)
  assert.ok(notionCalls.every(call => !call.input.start_cursor))
  assert.equal(ingested.length, 0)
  lostLeases.clear()
  expireDuring = 'account-page'
  await reconcile.reconcileSuggestions()
  assert.deepEqual(accountPages.sort(), [...people].sort(), 'only the initial account page per owner was requested')
})

test('Gmail scoring does not start if ownership is lost while clearing a reconnect flag', async () => {
  expireDuring = 'clear'
  await reconcile.reconcileSuggestions()
  assert.equal(cleared.length, people.length)
  assert.equal(ingested.length, 0)
  assert.ok(stamps.every(value => value.reconciledAt === null))
})
