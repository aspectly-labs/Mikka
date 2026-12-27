import { seedFixtureWorkspace } from '../tests/helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { measured } from '../tests/helpers/read-metrics'
import test from 'node:test'
import { disposableDatabase } from '../tests/helpers/e2e-target.mjs'

// Only a disposable loopback *_e2e database is admissible; required in CI.
const required = process.env.REQUIRE_DB === '1'
const enabled = disposableDatabase()
if (required && !enabled) throw new Error('Thread chunk DB test requires a loopback *_e2e database')

test('a thread read with a cursor returns only later chunks, and reads everything when appending would be wrong', { skip: !enabled }, async t => {
  const { pool } = await import('./db')
  const { readThreadChunks, threadChunkCursor } = await import('./thread-chunks')
  const { readLatestThreadHistory } = await import('./thread-history-read')
  const { threadHistoryInput } = await import('./thread-history')
  const user = `thread-chunks-${randomUUID()}`, agent = randomUUID(), first = randomUUID(), second = randomUUID()
  const text = 'tool output '.repeat(80)
  const insert = (runId: string, seqs: number[]) => pool.query(
    `insert into run_chunks (id,"runId",seq,chunk) select gen_random_uuid(), $1, s, jsonb_build_object('type','text-delta','id','t'||s,'delta',$3::text) from unnest($2::int[]) s`,
    [runId, seqs, text])
  const seqs = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)
  try {
    await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [user, `${user}@example.invalid`])
    await pool.query('insert into agents (id,"userId",harness,name) values ($1,$2,\'codex\',\'Chunks\')', [agent, user])
    const workspaceId = await seedFixtureWorkspace(pool, user)
    await pool.query('insert into agent_runs (id,"userId","agentId","workspaceId",status,"createdAt") values ($1,$3,$4,$5,\'running\',now()-interval \'1 minute\'),($2,$3,$4,$5,\'queued\',now())', [first, second, user, agent, workspaceId])
    // 200 chunks of about 1 KB, with seq 150 held back: a batch stored after later ones.
    await insert(first, seqs(0, 200).filter(seq => seq !== 150))

    const full = await measured(() => readThreadChunks([first], null))
    assert.equal(full.value.append, false)
    assert.equal(full.value.chunks.length, 199)
    assert.deepEqual(full.value.cursor, { chain: first, runId: first, seq: 199, runs: 1, count: 199 })

    // Nothing new: an empty append, a few bytes.
    const quiet = await measured(() => readThreadChunks([first], full.value.cursor))
    assert.equal(quiet.value.append, true)
    assert.equal(quiet.value.chunks.length, 0)
    assert.deepEqual(quiet.value.cursor, full.value.cursor)

    // Three new chunks: only those.
    await insert(first, [200, 201, 202])
    const more = await measured(() => readThreadChunks([first], quiet.value.cursor))
    assert.equal(more.value.append, true)
    assert.deepEqual(more.value.chunks.map(row => row.chunk.id), [`${first}:t200`, `${first}:t201`, `${first}:t202`], 'ids are scoped to their run from the first run on')
    assert.deepEqual(more.value.cursor, { chain: first, runId: first, seq: 202, runs: 1, count: 202 })
    t.diagnostic(JSON.stringify({ chunks: 199, fullReadDbBytes: full.bytes, quietReadDbBytes: quiet.bytes, threeNewChunksDbBytes: more.bytes }))
    assert.ok(quiet.bytes * 20 < full.bytes && more.bytes * 10 < full.bytes)

    // The held-back batch lands below the cursor: the counts differ, so everything is read again.
    await insert(first, [150])
    const late = await readThreadChunks([first], more.value.cursor)
    assert.equal(late.append, false)
    assert.equal(late.chunks.length, 203)
    assert.equal(late.chunks[150].chunk.id, `${first}:t150`)

    // The thread runs again (R-81): a new chain is read whole once.
    const rechained = await readThreadChunks([first, second], late.cursor)
    assert.equal(rechained.append, false)
    assert.equal(rechained.chunks.length, 203)
    // The second run's first chunks append like any others: no id is renamed, so nothing is read again.
    await insert(second, [0, 1])
    const chained = await readThreadChunks([first, second], rechained.cursor)
    assert.equal(chained.append, true)
    assert.deepEqual(chained.chunks.map(row => row.chunk.id), [`${second}:t0`, `${second}:t1`])
    assert.equal(chained.cursor.runs, 2)
    await insert(second, [2])
    const appended = await readThreadChunks([first, second], chained.cursor)
    assert.equal(appended.append, true)
    assert.deepEqual(appended.chunks.map(row => row.chunk.id), [`${second}:t2`])

    // A cursor for other runs never appends.
    const other = await readThreadChunks([second], appended.cursor)
    assert.equal(other.append, false)
    assert.equal(other.chunks.length, 3)

    // At 109 attempts the literal UUID list no longer fits either wire cursor.
    const { rows } = await pool.query<{ id: string }>(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status)
      SELECT gen_random_uuid(),$1,$2,$3,'succeeded' FROM generate_series(1,107) RETURNING id`, [user, agent, workspaceId])
    const runs = [first, second, ...rows.map(row => row.id)]
    const { cursor } = await readThreadChunks(runs, null)
    assert.equal((await readThreadChunks(runs, threadChunkCursor.parse(cursor))).append, true)
    const { historyPage: page } = await readLatestThreadHistory(runs, undefined)
    const after = { chain: page.chain, count: page.count, position: page.latest }
    const next = await readLatestThreadHistory(runs, threadHistoryInput.parse({ kind: 'history', after }).after)
    assert.equal(next.historyPage.append, true)
  } finally {
    await pool.query('delete from agent_runs where "userId"=$1', [user])
    await pool.query('delete from agents where "userId"=$1', [user])
    await pool.query('delete from "user" where id=$1', [user])
  }
})
