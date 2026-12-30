import test from 'node:test'
import assert from 'node:assert/strict'
import { createApprovedWriteDiscovery } from './write-discovery'
import { approvedWriteHandler } from './write-http'
import { createPersonalWriteRoute } from './write-route'
import { projectApprovedWriteView, type StoredWriteProposal } from './approved-writes'
import type { OperationRecord } from './ledger'
import { WRITE_ACTIONS, writeTarget } from './write-contract'
import { snapshotDigest } from './write-target'

const actor = { userId: 'owner', sessionId: 'session' }, now = '2026-10-27T12:00:01.000001Z'
type Row = StoredWriteProposal & { cursorCreatedAt: string; aliasCount: string; execution: (OperationRecord & { invokedAt: string | null }) | null }
const id = (n: number) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0')
function row(n: number, at = '2026-10-27T12:00:00.000009Z'): Row {
  const action = WRITE_ACTIONS[n % 3], input = action === 'send_slack_message' ? { channel: 'C12345678', text: 'Literal fixture' } : action === 'append_notion_paragraph' ? { page_id: id(n), text: 'Paragraph' } : { event_id: 'synthetic-event', send_updates: 'none' }
  const context = { targetId: 'synthetic-target' }
  return { id: id(n), userId: 'owner', action, input, context, intentKey: id(n), status: 'pending', createdAt: new Date(at), cursorCreatedAt: at, aliasCount: '1', operationBinding: { provider: 'synthetic', accountId: 'fixture-account', version: 'fixed', payloadDigest: snapshotDigest(input), contextDigest: snapshotDigest(context) }, execution: null }
}
function execute(p: Row, status: OperationRecord['status']) {
  const b = p.operationBinding
  p.execution = { operationId: p.id, ownerId: p.userId, workspaceId: 'personal:' + p.userId, binding: { operationId: p.id, ownerId: p.userId, workspaceId: 'personal:' + p.userId, provider: b.provider, accountId: b.accountId, action: p.action, target: writeTarget(p.action as typeof WRITE_ACTIONS[number], p.input), approvalId: p.id, proposalDigest: snapshotDigest([p.action, b]), payloadDigest: b.payloadDigest }, idempotencyKey: 'private-provider-key', status, attemptToken: 'private-attempt', runId: 'private-run', invokedAt: now, receipt: null }
}
function fixture(records: Row[]) {
  const statements: string[] = []
  let snap: Row[] = [], sessionValid = true, expiryChecks = 0, revoke = false, duplicate = false
  const pool = { connect: async () => ({ release() {}, query: async (sql: string, params: unknown[] = []) => {
    statements.push(sql)
    if (sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ') { snap = structuredClone(records); expiryChecks = 0; return { rows: [] } }
    if (['COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] }
    if (sql.startsWith('SELECT id FROM "session"')) {
      if (sql.includes('expiresAt')) { expiryChecks++; if (revoke && expiryChecks > 1) sessionValid = false }
      return { rows: sessionValid && params[0] === 'session' && (!params[1] || params[1] === 'owner') ? [{ id: 'session' }] : [] }
    }
    if (sql.startsWith('SELECT to_char(clock_timestamp')) return { rows: [{ now }] }
    if (sql.startsWith('SELECT p.*')) {
      assert.ok(sql.includes('l."ownerId"=p."userId"') && sql.includes("l.\"workspaceId\"='personal:'||p.\"userId\""))
      assert.deepEqual(params[1], WRITE_ACTIONS)
      assert.ok(!sql.includes("status='pending'"), 'running/terminal must not disappear from discovery')
      const selected = snap.filter(p => p.userId === params[0] && (!params[6] || ['pending','running'].includes(p.status) && p.execution?.status !== 'succeeded' || p.execution?.invokedAt && p.execution.status !== 'succeeded') && p.cursorCreatedAt <= String(params[2]) && (!params[3] || p.cursorCreatedAt < String(params[3]) || p.cursorCreatedAt === params[3] && p.id < String(params[4])))
        .sort((a, b) => b.cursorCreatedAt.localeCompare(a.cursorCreatedAt) || b.id.localeCompare(a.id)).slice(0, Number(params[5]))
      return { rows: duplicate && selected[0] ? [selected[0], selected[0]] : selected }
    }
    throw Error('unexpected SQL or mutation: ' + sql)
  } }) } as unknown as Pool
  return { discovery: createApprovedWriteDiscovery(pool), statements, revoke: () => { revoke = true }, expire: () => { sessionValid = false }, duplicate: () => { duplicate = true } }
}

test('microsecond keyset pages cover all three actions without overlap or status-filter loss', async () => {
  const records = [row(1), row(2), row(3, '2026-10-27T12:00:00.000008Z'), row(4, '2026-10-27T12:00:00.000007Z')]
  execute(records[0], 'uncertain'); execute(records[1], 'succeeded'); records[3].status = 'declined'
  const other = row(99); other.userId = 'other'; records.push(other)
  const page = { limit: 2, unresolvedOnly: false }
  const f = fixture(records), first = await f.discovery.list(actor, page)
  assert.deepEqual(first.items.map(p => p.id), [id(2), id(1)])
  assert.deepEqual(first.items.map(p => p.status), ['done', 'running'])
  assert.equal(first.asOf, now)
  assert.equal(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString()).after.at, '2026-10-27T12:00:00.000009Z')
  records.push(row(5, '2026-10-27T12:00:02.000000Z'))
  records.push(row(6)) // Late commit with an older creation timestamp: needs refresh.
  execute(records[0], 'succeeded')
  const second = await f.discovery.list(actor, { ...page, cursor: first.nextCursor! })
  assert.deepEqual(second.items.map(p => p.id), [id(3), id(4)])
  assert.equal(second.nextCursor, null)
  assert.ok(!second.items.some(p => p.id === id(6)))
  assert.equal(new Set([...first.items, ...second.items].map(p => p.id)).size, 4)
  assert.deepEqual(new Set([...first.items, ...second.items].map(p => p.action)), new Set(WRITE_ACTIONS))
  const refreshed = await f.discovery.list(actor, { limit: 50, unresolvedOnly: false })
  assert.ok(refreshed.items.some(p => p.id === id(6)), 'creation cutoff is not a cross-request database snapshot')
  assert.equal(refreshed.items.find(p => p.id === id(1))?.status, 'done')
  assert.deepEqual(refreshed.items.find(p => p.id === id(1)), projectApprovedWriteView(records[0], records[0].execution))
  assert.ok(!JSON.stringify(first).includes('private-'))
  assert.ok(!f.statements.some(s => /^(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/.test(s)))
})

test('bad bindings and ambiguous intents become redacted attention items without poisoning the page', async () => {
  const bad = row(1), ambiguous = row(2), valid = row(3)
  Reflect.deleteProperty(bad.operationBinding, 'contextDigest'); ambiguous.aliasCount = '2'
  const page = await fixture([bad, ambiguous, valid]).discovery.list(actor, { limit: 3, unresolvedOnly: false })
  assert.deepEqual(page.items.map(p => p.status), ['pending', 'attention', 'attention'])
  for (const item of page.items.filter(p => p.status === 'attention')) assert.deepEqual(Object.keys(item).sort(), ['action', 'createdAt', 'error', 'id', 'status'])
  assert.equal(page.items.find(p => p.id === id(1))?.error, 'operationBindingConflict')
  assert.equal(page.items.find(p => p.id === id(2))?.error, 'operationIntentAmbiguous')
})

test('unresolved discovery reaches older pending actions without completed history and binds cursors to the filter', async () => {
  const pending = row(1, '2026-10-27T11:00:00.000001Z'), uncertain = row(2, '2026-10-27T11:00:00.000002Z')
  execute(uncertain, 'uncertain')
  const history = Array.from({ length: 60 }, (_, index) => { const p = row(index + 3); execute(p, 'succeeded'); return p })
  const declined = row(99); declined.status = 'declined'
  const f = fixture([...history, pending, uncertain, declined])
  const unresolved = { unresolvedOnly: true, limit: 1 }
  const first = await f.discovery.list(actor, unresolved)
  assert.deepEqual(first.items.map(p => [p.id, p.status]), [[uncertain.id, 'running']])
  await assert.rejects(f.discovery.list(actor, { unresolvedOnly: false, limit: 1, cursor: first.nextCursor! }), /invalidWriteCursor/)
  const second = await f.discovery.list(actor, { ...unresolved, cursor: first.nextCursor! })
  assert.deepEqual(second.items.map(p => [p.id, p.status]), [[pending.id, 'pending']])
  assert.equal(second.nextCursor, null)
  assert.ok(f.statements.some(sql => sql.includes("p.status IN ('pending','running')") && sql.includes("l.status <> 'succeeded'")))
  const wrongProjection = row(100); execute(wrongProjection, 'uncertain'); wrongProjection.status = 'declined'
  const attention = await fixture([wrongProjection]).discovery.list(actor, unresolved)
  assert.equal(attention.items[0].status, 'attention', 'an invoked unknown effect cannot disappear behind a stale declined projection')
})

test('cursors cannot replace the actor or session, exceed the snapshot time or survive expiry', async () => {
  const page = { limit: 1, unresolvedOnly: false }
  const f = fixture([row(1), row(2)]), first = await f.discovery.list(actor, page)
  const next = { ...page, cursor: first.nextCursor! }
  const statements = f.statements.length
  await assert.rejects(f.discovery.list({ ...actor, userId: 'other' }, next), /invalidWriteCursor/)
  await assert.rejects(f.discovery.list({ ...actor, sessionId: 'other' }, next), /invalidWriteCursor/)
  assert.equal(f.statements.length, statements)
  const parsed = JSON.parse(Buffer.from(next.cursor, 'base64url').toString()); parsed.asOf = '2099-01-01T00:00:00.000000Z'
  await assert.rejects(f.discovery.list(actor, { ...page, cursor: Buffer.from(JSON.stringify(parsed)).toString('base64url') }), /invalidWriteCursor/)
  f.expire(); await assert.rejects(f.discovery.list(actor, next), /operationSessionUnavailable/)
  const revoked = fixture([row(1)]); revoked.revoke()
  await assert.rejects(revoked.discovery.list(actor, page), /operationSessionUnavailable/)
  const duplicated = fixture([row(1)]); duplicated.duplicate()
  await assert.rejects(duplicated.discovery.list(actor, { limit: 2, unresolvedOnly: false }), /operationBindingConflict/)
})

test('HTTP list authenticates, validates paging and defaults to 20 receipts including completed writes', async () => {
  const records = Array.from({ length: 21 }, (_, i) => row(i + 1))
  execute(records[20], 'succeeded')
  const f = fixture(records), auth = { api: { getSession: async () => ({ user: { id: 'owner' }, session: { id: 'session' } }) } }
  const operations = () => { throw Error('list must not construct provider/write services') }
  const handler = createPersonalWriteRoute({ enabled: () => true, load: async () => ({ auth, operations, discovery: f.discovery }) })
  const req = (body: unknown, headers: Record<string, string> = {}) => new Request('https://candidate.invalid/api/approved-writes', { method: 'POST', headers: { origin: 'https://candidate.invalid', cookie: 'synthetic=fixture', ...headers }, body: JSON.stringify(body) })
  for (const input of [{ ownerId: 'other' }, { cursor: '' }, { cursor: 'x'.repeat(1025) }, { limit: 0 }, { limit: 51 }, { unresolvedOnly: 'true' }]) {
    const invalid = await handler(req({ op: 'list', ...input }))
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'invalidWriteRequest' })
  }
  for (const cursor of ['%', Buffer.from('{}').toString('base64url')]) {
    const invalid = await handler(req({ op: 'list', cursor }))
    assert.equal(invalid.status, 409)
    assert.deepEqual(await invalid.json(), { error: 'invalidWriteCursor' })
  }
  assert.equal((await handler(req({ op: 'list' }, { authorization: 'Bearer synthetic' }))).status, 401)
  assert.equal((await handler(req({ op: 'list' }, { origin: 'https://other.invalid' }))).status, 403)
  assert.equal(f.statements.length, 0)
  const response = await handler(req({ op: 'list' }))
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.items.length, 20)
  assert.equal(body.items[0].status, 'done')
  assert.ok(body.nextCursor)
  assert.equal(body.viewerId, actor.userId)
  const next = await handler(req({ op: 'list', cursor: body.nextCursor }))
  assert.deepEqual((await next.json()).items.map((item: { id: string }) => item.id), [id(1)])
  const missing = approvedWriteHandler(auth, operations)
  assert.equal((await missing(req({ op: 'list' }))).status, 503)
  const closed = createPersonalWriteRoute({ enabled: () => false, load: async () => { throw Error('must not load') } })
  assert.deepEqual(await (await closed(req({ op: 'list' }))).json(), { error: 'approvedWritesDisabled' })
})

// In-memory transport only; retain the real API pool type.
type Pool = Parameters<typeof createApprovedWriteDiscovery>[0]
