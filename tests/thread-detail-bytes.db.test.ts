import { seedFixtureWorkspace } from './helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// Only a disposable loopback *_e2e database is admissible; required in CI.
const enabled = disposableDatabase()
if (process.env.REQUIRE_DB === '1' && !enabled) throw new Error('Thread detail bytes test requires a loopback *_e2e database')

// Result JSON of every statement either pool runs while counting (as lib/db/egress-sample measures it).
let counting: { bytes: number } | null = null
const query = pg.Client.prototype.query
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const tally = counting
  if (!tally) return Reflect.apply(query, this, args)
  const add = (value: { rows?: unknown[] } | undefined) => { tally.bytes += value?.rows?.length ? Buffer.byteLength(JSON.stringify(value.rows)) : 0 }
  // pg-pool passes a callback; checked-out clients use the promise.
  const callback = args.at(-1)
  if (typeof callback === 'function') return Reflect.apply(query, this, [...args.slice(0, -1), (error: unknown, value: { rows?: unknown[] }) => { if (!error) add(value); return callback(error, value) }])
  const result = Reflect.apply(query, this, args) as Promise<{ rows?: unknown[] }> | undefined
  result?.then?.(add, () => undefined)
  return result
} as typeof pg.Client.prototype.query
async function measured<T>(work: () => Promise<T>) {
  const tally = { bytes: 0 }
  counting = tally
  try { const value = await work(); await new Promise(resolve => setImmediate(resolve)); return { value, bytes: tally.bytes } }
  finally { counting = null }
}

test('an open thread\'s later reads leave its prompt and report in the database and show the same thread', { skip: !enabled, timeout: 120_000 }, async t => {
  const { pool } = await import('../lib/db')
  const { withActivitySession } = await import('./fixtures/activity-runtime.mjs')
  const { getIssueThread, getOlderIssueThread, getIssueThreadContext, getThreadContextStats, getThreadInstructions, getThreadName } = await import('../app/actions/agents')
  const { desktopActionOutputSchemas } = await import('../lib/desktop-rpc/output-schemas')
  const verify = (name: keyof typeof desktopActionOutputSchemas, output: unknown) => {
    const schema = desktopActionOutputSchemas[name]
    assert.ok(schema)
    assert.deepEqual(schema.parse(output), output)
  }
  const { mergeThreadChunks } = await import('../lib/issue-run-conversation')
  const owner = `thread-detail-${randomUUID()}`
  const agent = randomUUID(), issue = randomUUID(), run = randomUUID()
  // A long prompt whose name is on its third line, and a report with large fields beside its summary.
  const prompt = `\n\n\`\`\`\n**Fix** the checkout rounding\n${'Context line with details. '.repeat(1_500)}`
  const instructions = '\n\nINTERNAL_HOST_GUIDANCE 🔍 must stay out of the user message.'
  const report = { runtime: { observedModel: 'observed-fixture' }, summary: '  Fixed the rounding.  ', files: 'diff '.repeat(8_000), notes: 'note '.repeat(4_000) }
  const as = <T>(work: () => Promise<T>) => withActivitySession(owner, work) as Promise<T>
  const chunk = (seq: number) => pool.query('insert into run_chunks(id,"runId",seq,chunk) values($1,$2,$3,$4)', [randomUUID(), run, seq, JSON.stringify({ type: 'text-delta', id: 't1', delta: `part ${seq} ` })])
  try {
    await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,true,now(),now())', [owner, `${owner}@example.invalid`])
    await pool.query('insert into agents(id,"userId",name,harness) values($1,$2,$3,$4)', [agent, owner, 'Fixture agent', 'codex'])
    await pool.query('insert into issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState") values($1,$2,$3,$4,$5,$6,$7,\'bound\')', [issue, owner, 'Checkout task', JSON.stringify({ type: 'doc', content: [] }), 'doing', 'normal', await seedFixtureWorkspace(pool, owner)])
    await pool.query('insert into agent_runs(id,"userId","issueId","agentId",status,prompt,report,"promptTaskStart","promptTaskLength") values($1,$2,$3,$4,$5,$6,$7,0,$8)', [run, owner, issue, agent, 'running', prompt + instructions, JSON.stringify(report), Array.from(prompt).length])
    await pool.query(`UPDATE agent_runs SET "agentDefinition"=jsonb_build_object('model','selected-fixture') WHERE id=$1`, [run])
    for (let seq = 1; seq <= 3; seq++) await chunk(seq)

    const first = await measured(() => as(() => getIssueThread(issue, run)))
    verify('agents.getIssueThread', first.value)
    assert.equal(first.value.thread.prompt, prompt, 'the first read shows the entire recorded user task')
    assert.equal(first.value.thread.detail?.name, 'Fix the checkout rounding')
    assert.equal(first.value.thread.detail?.summary, 'Fixed the rounding.')
    assert.equal(first.value.promptOmitted, undefined)
    assert.deepEqual(first.value.context?.composerModel, { selected: 'selected-fixture', served: 'observed-fixture' })
    assert.ok(first.bytes < prompt.length + JSON.stringify(report).length / 4, `the report's other fields stay in the database: ${first.bytes} B`)

    await t.test('a persisted Thread link opens the same history with or without a Task hint', async () => {
      const threadId = randomUUID()
      const { findThreadIssue, listThreadPulls, setThreadPullMergeWhenReady, stopThread, syncThreadPullMerges } = await import('../app/actions/agents')
      await assert.rejects(as(() => stopThread({ threadId: run, expectedLatestRunId: run })), { code: 'runNotFound' })
      await pool.query(`insert into threads(id,workspace_id,owner_id,issue_id)
        select $1,"workspaceId","userId","issueId" from agent_runs where id=$2`, [threadId, run])
      try {
        await pool.query('update agent_runs set thread_id=$1 where id=$2', [threadId, run])
        assert.deepEqual(await as(() => findThreadIssue(threadId)), { issueId: issue })
        await assert.rejects(as(() => stopThread({ threadId, expectedLatestRunId: randomUUID() })), { code: 'threadReplaced' })
        await assert.rejects(as(() => stopThread({ threadId: run, expectedLatestRunId: run })), { code: 'runNotFound' })
        const pulls = await as(() => listThreadPulls(null, threadId))
        const synced = await as(() => syncThreadPullMerges(null, threadId))
        const changed = await as(() => setThreadPullMergeWhenReady(null, threadId, {
          repo: 'example/missing', number: 7, headSha: 'a'.repeat(40), enabled: false,
        }))
        verify('agents.listThreadPulls', pulls)
        verify('agents.syncThreadPullMerges', synced)
        verify('agents.setThreadPullMergeWhenReady', changed)
        assert.deepEqual(pulls, [])
        assert.deepEqual(synced, [])
        assert.deepEqual(changed, { state: null, outcome: null })
        // This owner has no GitHub account. A failed readiness read must
        // preserve the publisher identity and allow an explicit cancellation.
        const target = { repo: 'example/one', number: 42, headSha: 'a'.repeat(40) }
        const receipt = { url: 'https://github.com/example/one/pull/42', title: 'Review', state: 'open', headSha: target.headSha }
        await pool.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
          VALUES ($1,$2,$3,'https://github.com/example/one.git','github.com/example/one','published',$4::jsonb)`,
        [run, owner, issue, JSON.stringify(receipt)])
        const published = await as(() => listThreadPulls(null, threadId))
        verify('agents.listThreadPulls', published)
        assert.deepEqual(published, [{ ...target, ...receipt, issueId: issue, runId: run, autoMerge: false, mergeIntentState: null }])
        const arm = await as(() => setThreadPullMergeWhenReady(null, threadId, { ...target, enabled: true }))
        verify('agents.setThreadPullMergeWhenReady', arm)
        assert.equal(arm?.state, 'armed')
        assert.ok(arm.outcome)
        const pending = await as(() => syncThreadPullMerges(null, threadId))
        verify('agents.syncThreadPullMerges', pending)
        assert.deepEqual(pending, [arm.outcome])
        const cancel = await as(() => setThreadPullMergeWhenReady(null, threadId, { ...target, enabled: false }))
        verify('agents.setThreadPullMergeWhenReady', cancel)
        assert.deepEqual(cancel, { state: 'cancelled', outcome: null })
        for (const task of [issue, null]) {
          const detail = await as(() => getIssueThread(task, threadId))
          assert.equal(detail.thread.threadId, threadId)
          assert.equal(detail.thread.rootRunId, run)
          assert.deepEqual(detail.chunkCursor, first.value.chunkCursor)
          assert.deepEqual(detail.live?.runs, first.value.live?.runs)
        }
      } finally {
        await pool.query('delete from threads where id=$1', [threadId])
      }
    })

    await t.test('independent reviewer stays out of conversation history while the same PR receipt stays readable', async () => {
      const { listThreadPulls } = await import('../app/actions/agents')
      const { readThreadFactoryWork } = await import('../lib/factory/thread-work')
      const threadId=randomUUID(), a=randomUUID(), b=randomUUID(), reviewer=randomUUID()
      const taskId=randomUUID(), source=randomUUID(), candidate=randomUUID(), attempt=randomUUID()
      const workspaceId=await seedFixtureWorkspace(pool,owner)
      const url='https://github.com/example/one/pull/77'
      try {
        await pool.query('INSERT INTO threads(id,workspace_id,owner_id) VALUES($1,$2,$3)',[threadId,workspaceId,owner])
        for (const [id, kind, seconds] of [[a,'implement',3],[b,'implement',2],[reviewer,'acceptance',1]] as const)
          await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId",status,prompt,thread_id,kind,"createdAt")
            VALUES($1,$2,$3,$4,'succeeded','Fixture',$5,$6,now()-$7::int*interval '1 second')`,[id,owner,workspaceId,agent,threadId,kind,seconds])
        const tx=await pool.connect()
        try {
          await tx.query('BEGIN')
          await tx.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload) VALUES($1,$2,'user_message',$3,'{}')`,[source,owner,source])
          await tx.query(`INSERT INTO factory_tasks(id,"userId","workspaceId",thread_id,"sourceEventId",route,stage,status,"attemptId",reason)
            VALUES($1,$2,$3,$4,$5,'{}','review','running',$6,'Fixture candidate review')`,[taskId,owner,workspaceId,threadId,source,attempt])
          await tx.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId")
            VALUES($1,$2,$3,'example/one','fixture','personal',$4)`,[candidate,taskId,'a'.repeat(40),b])
          await tx.query(`UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1`,[taskId,candidate])
          await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"candidateId","runId",reason)
            VALUES($1,$2,'review',1,1,'running',$3,$4,'Independent reviewer')`,[attempt,taskId,candidate,reviewer])
          await tx.query('COMMIT')
        } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
        for (const [id, delta, seconds] of [[a,'original answer',3],[b,'producer answer',1],[reviewer,'internal review notes',2]] as const)
          await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
            VALUES($1,$2,1,$3,now()-$4::int*interval '1 second')`,
          [randomUUID(),id,JSON.stringify({type:'text-delta',delta}),seconds])
        await pool.query(`INSERT INTO run_publications("runId","userId",thread_id,"remoteUrl","remoteKey",status,"pullRequest")
          VALUES($1,$2,$3,'https://github.com/example/one.git','v2/github.com/example/one','published',$4::jsonb)`,
          [b,owner,threadId,JSON.stringify({url,state:'open'})])
        const intentId=randomUUID()
        await pool.query(`INSERT INTO thread_pull_merge_intents(id,"ownerId","workspaceId","runId",repo,number,"headSha",state,"updatedAt")
          VALUES($1,$2,$3,$4,'example/one',77,$5,'armed','2026-01-01')`,[intentId,owner,workspaceId,b,'a'.repeat(40)])
        const mergeIntent = async () => (await pool.query('SELECT state,"updatedAt" FROM thread_pull_merge_intents WHERE id=$1',[intentId])).rows[0]
        const before = await mergeIntent()
        assert.equal(before.state,'armed')
        const detail=await as(() => getIssueThread(null,threadId,{kind:'history'}))
        assert.equal(detail.thread.latestRunId,b)
        assert.deepEqual(detail.thread.attempts.map(row => row.runId),[a,b])
        assert.deepEqual(detail.chunks.map(row => row.chunk.delta),['original answer','producer answer'])
        assert.ok(detail.historyPage?.latest)
        const older=await as(() => getOlderIssueThread(null,threadId,detail.historyPage!.latest!))
        assert.deepEqual(older.chunks.map(row => row.chunk.delta),['original answer'])
        await assert.rejects(as(() => getIssueThread(null,reviewer,{kind:'history'})),{code:'runNotFound'})
        assert.equal((await readThreadFactoryWork(pool,{userId:owner,workspaceId,runId:reviewer}))?.pullRequestUrl,url)
        for (const ref of [threadId,a,b,reviewer]) {
          const pulls=await as(() => listThreadPulls(null,ref))
          assert.deepEqual(pulls?.map(p => [p.runId,p.issueId,p.url,p.autoMerge]),[[b,null,url,true]])
        }
        assert.deepEqual(await mergeIntent(),before)
        await pool.query('UPDATE thread_pull_merge_intents SET "workspaceId"=$2 WHERE id=$1',[intentId,randomUUID()])
        const pullsWithUnrelatedIntent=await as(() => listThreadPulls(null,threadId))
        assert.deepEqual(pullsWithUnrelatedIntent?.map(p => [p.url,p.autoMerge]),[[url,false]])
        await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1',[threadId])
        assert.deepEqual(await as(() => listThreadPulls(null,a)),[])
      } finally {
        await pool.query('DELETE FROM factory_tasks WHERE id=$1',[taskId])
        await pool.query('DELETE FROM coordinator_events WHERE id=$1',[source])
        await pool.query('DELETE FROM agent_runs WHERE id=ANY($1::uuid[])',[[a,b,reviewer]])
        await pool.query('DELETE FROM threads WHERE id=$1',[threadId])
      }
    })

    await t.test('110 persisted turns resume via the wire cursor without the legacy depth limit', async () => {
      const threadId = randomUUID(), ids = [run]
      await pool.query(`INSERT INTO threads(id,workspace_id,owner_id,issue_id)
        SELECT $1,"workspaceId","userId","issueId" FROM agent_runs WHERE id=$2`, [threadId, run])
      try {
        await pool.query('UPDATE agent_runs SET thread_id=$1 WHERE id=$2', [threadId, run])
        for (let turn = 1; turn < 110; turn++) {
          const id = randomUUID()
          await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId",status,prompt,thread_id,"workspaceId","continuesRunId")
            SELECT $1,owner_id,issue_id,$2,'succeeded','Next turn',id,workspace_id,$4 FROM threads WHERE id=$3`,
            [id, agent, threadId, ids.at(-1)])
          ids.push(id)
        }
        const initial = await as(() => getIssueThread(null, threadId, { kind: 'history' }))
        assert.equal(initial.thread.attempts.length, 110)
        const page = initial.historyPage!
        assert.ok(page.latest)
        assert.match(page.chain, /^v1:/)
        await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk)
          VALUES(gen_random_uuid(),$1,1,'{"type":"text-delta","delta":"long thread resume"}')`, [ids.at(-1)])
        const resumed = await as(() => getIssueThread(null, threadId, { kind: 'history',
          after: { chain: page.chain, count: page.count, position: page.latest! } }))
        assert.equal(resumed.historyPage?.append, true)
        assert.deepEqual(resumed.chunks.map(c => c.chunk.delta), ['long thread resume'])

        // Tenant-scoped ancestry now proves this unbound tail still belongs.
        // Mixed histories keep the same scope when the bridge can prove it.
        await pool.query('UPDATE agent_runs SET thread_id=NULL WHERE id=$1', [ids.at(-1)])
        const partial = await as(() => getIssueThread(null, threadId, { kind: 'history',
          after: { chain: page.chain, count: page.count, position: page.latest! } }))
        assert.equal(partial.thread.attempts.length, 110)
        assert.equal(partial.historyPage?.append, true)
        assert.deepEqual(partial.chunks.map(c => c.chunk.delta), ['long thread resume'])
      } finally {
        await pool.query('DELETE FROM agent_runs WHERE id=ANY($1::uuid[])', [ids.slice(1)])
        await pool.query('DELETE FROM threads WHERE id=$1', [threadId])
      }
    })

    await chunk(4)
    const later = await measured(() => as(() => getIssueThread(issue, run, first.value.chunkCursor)))
    verify('agents.getIssueThread', later.value)
    assert.equal(later.value.chunksAppend, true)
    assert.equal(later.value.promptOmitted, true)
    assert.equal(later.value.thread.prompt, '')
    assert.ok(later.bytes < prompt.length / 10, `a later read leaves the prompt in the database: ${later.bytes} B for a ${prompt.length}-character prompt`)

    // What the panel holds after merging equals a fresh read from the start.
    const merged = mergeThreadChunks(first.value, later.value)
    const fresh = await as(() => getIssueThread(issue, run))
    assert.equal(merged.promptOmitted, undefined)
    assert.deepEqual({ ...merged, live: undefined, chunksAppend: undefined }, { ...fresh, live: undefined, chunksAppend: undefined })
    assert.equal(merged.thread.detail?.name, 'Fix the checkout rounding')

    // A cursor the server cannot continue from reads everything again, prompt included.
    const stale = await as(() => getIssueThread(issue, run, { ...first.value.chunkCursor!, seq: 999 } as never))
    if (!stale.chunksAppend) assert.equal(stale.thread.prompt, prompt)
    await t.test('the recent page is bounded across messages and chunks, and cursors recover both directions', async () => {
      await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
        SELECT gen_random_uuid(),$1,n,jsonb_build_object('type','text-delta','id',n::text,'delta','event '||n), now()
        FROM generate_series(5,1204) n`, [run])
      const messageId = randomUUID()
      await pool.query(`INSERT INTO run_messages(id,"runId","userId",text,"createdAt") VALUES ($1,$2,$3,'latest person message',now())`, [messageId, run, owner])
      const initial = await as(() => getIssueThread(issue, run, { kind: 'history' }))
      verify('agents.getIssueThread', initial)
      assert.equal(initial.chunks.length + initial.messages.length, 500)
      assert.equal(initial.messages.at(-1)?.id, messageId)
      assert.equal(initial.context, undefined)
      assert.deepEqual(initial.composerModel, first.value.context?.composerModel)
      const threadContext = await as(() => getIssueThreadContext(issue, run))
      assert.ok(threadContext.used > 0)
      assert.equal(desktopActionOutputSchemas['agents.getIssueThreadContext']!.safeParse(threadContext).success, true)
      const threadContextStats = await as(() => getThreadContextStats({ issueId: issue, runId: run }))
      assert.deepEqual(threadContextStats.usage, threadContext)
      assert.equal(desktopActionOutputSchemas['agents.getThreadContextStats']!.safeParse(threadContextStats).success, true)
      const threadInstructions = await as(() => getThreadInstructions(issue, run))
      assert.equal(threadInstructions, prompt + instructions)
      assert.equal(desktopActionOutputSchemas['agents.getThreadInstructions']!.safeParse(threadInstructions).success, true)
      const threadName = await as(() => getThreadName(run))
      assert.equal(desktopActionOutputSchemas['agents.getThreadName']!.safeParse(threadName).success, true)
      assert.ok(initial.historyPage?.before)
      assert.ok(initial.historyPage.latest)
      const threadId = randomUUID()
      await pool.query(`insert into threads(id,workspace_id,owner_id,issue_id)
        select $1,"workspaceId","userId","issueId" from agent_runs where id=$2`, [threadId, run])
      try {
        await pool.query('update agent_runs set thread_id=$1 where id=$2', [threadId, run])
        const linked = await as(() => getIssueThread(null, threadId, { kind: 'history' }))
        assert.deepEqual(linked.historyPage, initial.historyPage)
        assert.deepEqual(await as(() => getOlderIssueThread(null, threadId, linked.historyPage!.before!)),
          await as(() => getOlderIssueThread(issue, run, initial.historyPage!.before!)))
        // A later execution need not contain a legacy parent link. Membership
        // comes from thread_id on both the latest page and older history.
        const second = randomUUID(), unbound = randomUUID()
        try {
          await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId",status,prompt,thread_id,"workspaceId")
            SELECT $1,$2,$3,$4,'running','Second turn',id,workspace_id FROM threads WHERE id=$5`, [second, owner, issue, agent, threadId])
          await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt")
            VALUES(gen_random_uuid(),$1,1,'{"type":"text-delta","delta":"older second turn"}',now()-interval '1 day'),
                  (gen_random_uuid(),$1,2,'{"type":"text-delta","delta":"latest second turn"}',now())`, [second])
          const joined = await as(() => getIssueThread(null, threadId, { kind: 'history' }))
          assert.deepEqual(joined.thread.attempts.map(a => a.runId), [run, second])
          assert.ok(joined.chunks.some(c => c.chunk.delta === 'latest second turn'))
          // A partial backfill cannot make the two bound runs disappear even
          // when the older identity reader cannot link their legacy components.
          await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId",status,prompt,"continuesRunId")
            VALUES($1,$2,$3,$4,'running','Unbound historical continuation',$5)`, [unbound, owner, issue, agent, second])
          const mixed = await as(() => getIssueThread(null, threadId, { kind: 'history' }))
          assert.deepEqual(mixed.thread.attempts.map(a => a.runId), [run, second])
          assert.ok(mixed.chunks.some(c => c.chunk.delta === 'latest second turn'))
          let before = mixed.historyPage?.before
          let foundOldest = false
          while (before) {
            const page = await as(() => getOlderIssueThread(issue, threadId, before!))
            assert.equal(page.chain, mixed.historyPage!.chain)
            foundOldest ||= page.chunks.some(c => c.chunk.delta === 'older second turn')
            before = page.before
          }
          assert.ok(foundOldest)
        } finally {
          await pool.query('delete from agent_runs where id=any($1::uuid[])', [[unbound, second]])
        }
      } finally {
        await pool.query('delete from threads where id=$1', [threadId])
      }
      const history = [initial.chunks]
      let before: import('../lib/thread-history').ThreadHistoryPosition | null = initial.historyPage.before
      while (before) {
        const older = await as(() => getOlderIssueThread(issue, run, before!))
        verify('agents.getOlderIssueThread', older)
        assert.ok(older.chunks.length + older.messages.length <= 500)
        history.unshift(older.chunks)
        before = older.before
      }
      assert.equal(history.flat().length, 1204)
      assert.equal(new Set(history.flat().map(row => row.chunk.delta)).size, 1204)
      await chunk(1205)
      const position = { chain: initial.historyPage.chain, count: initial.historyPage.count, position: initial.historyPage.latest }
      const next = await as(() => getIssueThread(issue, run, { kind: 'history', after: position }))
      assert.equal(next.historyPage?.append, true)
      assert.equal(next.promptOmitted, true)
      assert.deepEqual(next.chunks.map(row => row.chunk.delta), ['part 1205 '])
      await pool.query(`INSERT INTO run_chunks(id,"runId",seq,chunk,"createdAt") VALUES(gen_random_uuid(),$1,1206,'{"type":"text-delta","delta":"late event"}',now()-interval '1 day')`, [run])
      const reset = await as(() => getIssueThread(issue, run, { kind: 'history', after: position }))
      assert.equal(reset.historyPage?.append, false)
      assert.ok(reset.historyPage.before)
      const byRunOnly = await as(() => getOlderIssueThread(null, run, initial.historyPage!.before!))
      assert.equal(byRunOnly.chain, initial.historyPage.chain)
      await assert.rejects(as(() => getOlderIssueThread(randomUUID(), run, initial.historyPage!.before!)))
      const outsider = `thread-detail-outsider-${randomUUID()}`
      try {
        await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,true,now(),now())', [outsider, `${outsider}@example.invalid`])
        await seedFixtureWorkspace(pool, outsider)
        await assert.rejects(withActivitySession(outsider, () => getOlderIssueThread(null, run, initial.historyPage!.before!)) as Promise<unknown>, { code: 'runNotFound' })
        await assert.rejects(withActivitySession(outsider, () => getThreadContextStats({ issueId: null, runId: run })) as Promise<unknown>, { code: 'runNotFound' })
      } finally {
        await pool.query('delete from mikka_workspace_members where "userId"=$1', [outsider])
        await pool.query('delete from mikka_workspaces where "userId"=$1', [outsider])
        await pool.query('delete from "user" where id=$1', [outsider])
      }
    })
    await t.test('GitHub event receipts retain their system metadata on both thread reads', async () => {
      const { submitThreadOnce } = await import('../lib/thread-submission')
      const { readRunMessages } = await import('../lib/agent-runs')
      const event = { kind: 'github_event', id: 'check_suite:42', pullNumber: 7,
        pullUrl: 'https://github.com/example/repository/pull/7', headSha: 'a'.repeat(40),
        event: 'ci_completed', occurredAt: '2026-11-20T12:01:00.000Z' } as const
      let receiptId: string | undefined
      try {
        await submitThreadOnce(pool, { userId: owner, requestId: randomUUID(), rootRunId: run, requestedRunId: run,
          previousRunId: run, issueId: issue, botId: null, text: 'GitHub system event', systemEvent: event,
          delivery: 'afterRun', mode: 'continuation' }, async id => {
          receiptId = id
          await pool.query(`INSERT INTO run_messages(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
            VALUES ($1,$2,$3,'GitHub system event','peer',-1,now())`, [id, run, owner])
          return { runId: run, continued: true }
        })
        const history = await as(() => getIssueThread(issue, run, { kind: 'history' }))
        const message = history.messages.find(item => item.id === receiptId)
        assert.deepEqual(message?.systemEvent, event)
        assert.equal(message?.editable, false)
        const runMessages = await readRunMessages(owner, [run])
        assert.deepEqual(runMessages.find(item => item.id === receiptId)?.systemEvent, event)
      } finally {
        if (receiptId) {
          await pool.query('DELETE FROM run_messages WHERE id=$1', [receiptId])
          await pool.query('DELETE FROM coordinator_events WHERE id=$1', [receiptId])
        }
      }
    })
    await t.test('only the claiming device and current native session can change a live Composer model', async () => {
      const { issueDeviceToken, hashDeviceToken } = await import('../lib/device-link')
      const { CLIENT_VERSION_HEADER } = await import('@mikka/protocol/version')
      const { SOURCE_DAEMON_VERSION } = await import('@mikka/protocol/device')
      const { PATCH } = await import('../app/v1/runs/[runId]/route')
      const device = randomUUID()
      const token = await issueDeviceToken(owner, 'Native model observation')
      const other = await issueDeviceToken(owner, 'Other device credential')
      const read = async () => (await as(() => getIssueThread(issue, run))).context?.composerModel
      const patch = (credential: string, sessionId: string, observedModel: string) => PATCH(new Request(
        'http://localhost/v1/runs/' + run, { method: 'PATCH', headers: { authorization: 'Bearer '+credential,
          'x-mikka-device-session': '1', [CLIENT_VERSION_HEADER]: SOURCE_DAEMON_VERSION, 'content-type':'application/json' },
          body: JSON.stringify({ state:'running', sessionId, observedModel }) }), { params: Promise.resolve({ runId: run }) })
      try {
        await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"deviceType") VALUES($1,$2,'QA','local','laptop')`,[device,owner])
        await pool.query(`UPDATE agent_runs SET "deviceId"=$2, "deviceTokenId"=(SELECT id FROM device_tokens WHERE "tokenHash"=$3),
          "sessionId"='native',status='waiting_input' WHERE id=$1`,[run,device,hashDeviceToken(token)])
        assert.equal((await patch(other, 'native', 'wrong-device')).status, 204)
        assert.equal((await patch(token, 'previous', 'wrong-session')).status, 204)
        assert.equal((await read())?.served, 'observed-fixture')
        assert.equal((await patch(token, 'native', 'daemon-model')).status, 204)
        assert.deepEqual(await read(), { selected:'selected-fixture',served:'daemon-model' })
        assert.equal((await patch(token, 'native', 'daemon-model')).status, 204)
        assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[run])).rows[0].status,'waiting_input')
        await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1",[run])
        assert.equal((await patch(token, 'native', 'late')).status, 204)
        assert.equal((await read())?.served,'daemon-model')
      } finally {
        await pool.query('UPDATE agent_runs SET "deviceTokenId"=NULL,"deviceId"=NULL WHERE id=$1',[run])
        await pool.query('DELETE FROM device_tokens WHERE "userId"=$1',[owner])
        await pool.query('DELETE FROM devices WHERE id=$1',[device])
      }
    })
    await t.test('the original thread alone labels its confirmed answer across refreshes and workspace boundaries', async () => {
      const otherWorkspace = await seedFixtureWorkspace(pool, owner, 'team')
      const otherIssue = randomUUID(), otherRun = randomUUID()
      const message = 'Use the wider panel.'
      const question = 'Which width? FIXTURE_TOKEN=synthetic-fixture-value'
      const answerId = randomUUID(), ordinaryId = randomUUID(), foreignAnswerId = randomUUID()
      const questionId = randomUUID(), foreignQuestionId = randomUUID()
      const sourceId = randomUUID(), foreignSourceId = randomUUID()
      const { rows: [scope] } = await pool.query<{ workspaceId: string }>('SELECT "workspaceId" FROM issues WHERE id=$1', [issue])
      const seedAnswer = async (input: { workspace: string; issueId: string; origin: string; answerId: string; questionId: string; sourceId: string; question: string }) => {
        const taskId = randomUUID(), attemptId = randomUUID()
        const tx = await pool.connect()
        try {
          await tx.query('BEGIN')
          await tx.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId","runId",payload)
            VALUES ($1,$2,'run_question',$5,$3,$4,'{}')`, [input.sourceId, owner, input.issueId, input.origin, input.sourceId])
          await tx.query(`INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
            VALUES ($1,$2,$3,$4,$5,'{}','execute','passed',$6,'Confirmed question fixture')`, [taskId, owner, input.workspace, input.issueId, input.sourceId, attemptId])
          await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
            VALUES ($1,$2,'execute',1,1,'passed',$3,'Confirmed question fixture')`, [attemptId, taskId, input.origin])
          await tx.query(`INSERT INTO factory_questions (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,
             "sourceEventId","answerId","answerSource","answeredAt","continuationRunId",answer)
            VALUES ($1,$2,$3,$4,$5,'execute',$6,'fixture-session',1,'{}','decision',$7,'{}','resolved','Confirmed question fixture',$8,$9,'human',now(),$10,$11)`,
          [input.questionId, owner, input.issueId, taskId, attemptId, input.origin, input.question, input.sourceId, input.answerId, randomUUID(),
            JSON.stringify({ source: 'human', userId: owner, input: { answerId: input.answerId, text: message } })])
          await tx.query(`INSERT INTO run_messages (id,"runId","userId",text,"deliveredAt") VALUES ($1,$2,$3,$4,now())`, [input.answerId, input.origin, owner, message])
          await tx.query('COMMIT')
        } catch (error) {
          await tx.query('ROLLBACK')
          throw error
        } finally { tx.release() }
      }
      try {
        await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,"ownershipState")
          VALUES ($1,$2,$3,'Other workspace task','{}','doing','normal','bound')`, [otherIssue, owner, otherWorkspace])
        await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","issueId","workspaceId",status,prompt)
          VALUES ($1,$2,$3,$4,$5,'succeeded','Other workspace thread')`, [otherRun, owner, agent, otherIssue, otherWorkspace])
        await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt","deliveredAt")
          VALUES ($1,$2,$3,$4,now()-interval '1 second',now()-interval '1 second')`, [ordinaryId, run, owner, message])
        await seedAnswer({ workspace: scope.workspaceId, issueId: issue, origin: run, answerId, questionId, sourceId, question })
        await seedAnswer({ workspace: otherWorkspace, issueId: otherIssue, origin: otherRun, answerId: foreignAnswerId, questionId: foreignQuestionId, sourceId: foreignSourceId, question: 'A separate question with the same answer.' })
        const original = () => withActivitySession(owner, () => getIssueThread(issue, run, { kind: 'history' }), scope.workspaceId)
        const beforeRefresh = await original(), afterRefresh = await original()
        const { findThreadReferences, listConversations } = await import('../app/actions/task-runs')
        const { listThreadPulls, setThreadPullMergeWhenReady, syncThreadPullMerges } = await import('../app/actions/agents')
        const directory = await withActivitySession(owner, () => listConversations({}), scope.workspaceId)
        verify('task-runs.listConversations', directory)
        assert.ok(directory.items.some(item => item.id === run))
        assert.ok(directory.items.every(item => item.id !== otherRun))
        const references = await withActivitySession(owner, () => findThreadReferences(scope.workspaceId, '', 'thread'), scope.workspaceId)
        verify('task-runs.findThreadReferences', references)
        assert.ok(references.some(item => item.id === run))
        assert.ok(references.every(item => item.id !== otherRun))
        await assert.rejects(withActivitySession(owner, () => findThreadReferences(scope.workspaceId, ''), otherWorkspace), { code: 'validationGeneric' })
        const position = { at: new Date().toISOString(), lane: 0 as const, seq: 1, runId: run, id: randomUUID() }
        for (const read of [
          () => getIssueThread(null, run),
          () => getOlderIssueThread(null, run, position),
          () => listThreadPulls(null, run),
          () => syncThreadPullMerges(null, run),
          () => setThreadPullMergeWhenReady(null, run, { repo: 'example/missing', number: 7, headSha: 'a'.repeat(40), enabled: false }),
        ]) await assert.rejects(withActivitySession(owner, async () => await read(), otherWorkspace), { code: 'runNotFound' })
        for (const { messages } of [beforeRefresh, afterRefresh]) {
          const accepted = messages.filter(row => row.answer)
          assert.deepEqual(accepted.map(row => [row.id, row.answer, row.text, row.editable]), [
            [answerId, { id: questionId, question: 'Which width? FIXTURE_TOKEN=[REDACTED]' }, message, false],
          ])
          assert.equal(messages.find(row => row.id === ordinaryId)?.answer, undefined)
          assert.ok(!messages.some(row => row.id === foreignAnswerId))
        }
        const foreign = await withActivitySession(owner, () => getIssueThread(otherIssue, otherRun, { kind: 'history' }), otherWorkspace)
        assert.deepEqual(foreign.messages.map(row => [row.id, row.answer?.id]), [[foreignAnswerId, foreignQuestionId]])
        await assert.rejects(withActivitySession(owner, () => getIssueThread(otherIssue, run), otherWorkspace), { code: 'runNotFound' })
        // An older writer could retain a pre-existing message on an ID conflict.
        await pool.query(`UPDATE factory_questions SET "answerId"=$1,answer=jsonb_set(answer,'{input,answerId}',to_jsonb($1::uuid)) WHERE id=$2`, [ordinaryId, questionId])
        assert.ok((await original()).messages.every(row => !row.answer))
      } finally {
        await pool.query('DELETE FROM factory_questions WHERE id=ANY($1::uuid[])', [[questionId, foreignQuestionId]])
        await pool.query('DELETE FROM factory_tasks WHERE "sourceEventId"=ANY($1::uuid[])', [[sourceId, foreignSourceId]])
        await pool.query('DELETE FROM coordinator_events WHERE id=ANY($1::uuid[])', [[sourceId, foreignSourceId]])
        await pool.query('DELETE FROM run_messages WHERE id=ANY($1::uuid[])', [[answerId, ordinaryId, foreignAnswerId]])
        await pool.query('DELETE FROM agent_runs WHERE id=$1', [otherRun])
        await pool.query('DELETE FROM issues WHERE id=$1', [otherIssue])
      }
    })
    t.diagnostic(JSON.stringify({ promptChars: prompt.length, reportJsonBytes: JSON.stringify(report).length, firstReadJsonBytes: first.bytes, laterReadJsonBytes: later.bytes }))
  } finally {
    await pool.query('delete from run_chunks where "runId"=$1', [run])
    await pool.query('delete from agent_runs where id=$1', [run])
    await pool.query('delete from issues where id=$1', [issue])
    await pool.query('delete from agents where id=$1', [agent])
    await pool.query('delete from mikka_workspace_members where "userId"=$1', [owner])
    await pool.query('delete from mikka_workspaces where "userId"=$1', [owner])
    await pool.query('delete from "user" where id=$1', [owner])
  }
})
