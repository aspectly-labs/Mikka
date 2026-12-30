import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from './helpers/e2e-target.mjs'

const enabled = disposableDatabase()
if (process.env.REQUIRE_DB === '1' && !enabled) throw Error('Task comments test requires a disposable loopback *_e2e database')

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

test('stored task discussions and descriptions protect live inline files during cleanup', { skip: !enabled, timeout: 60_000 }, async t => {
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { seedUser, seedWorkspace, seedIssue, seedTeam } = await import('./support/workspace-admin-db')
  const { actAs } = await import('../lib/acting-user')
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  const { loadIssueDocument, encodedIssueDocument } = await import('../lib/task-comments/issue-document')
  const { addThread } = await import('../lib/rich-text/comments-model')
  const files = await import('../lib/task-attachments/store')

  const owner = await seedUser(pool, 'owner'), member = await seedUser(pool, 'member'), reader = await seedUser(pool, 'reader'), outsider = await seedUser(pool, 'outsider')
  const users = [owner, member, reader, outsider]
  const team = await seedWorkspace(workspacePool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }, { userId: reader, role: 'member' }])
  const elsewhere = await seedWorkspace(workspacePool, outsider, [{ userId: outsider, role: 'admin' }])
  const teamRow = await seedTeam(workspacePool, team.id, owner)
  const task = await seedIssue(pool, owner, team.id, { registered: true })
  await workspacePool.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [task, teamRow.id, team.id, owner])
  // `reader` may read the task but not write on it.
  await pool.query(`update resource_access_policies set visibility='private' where kind='task' and id=$1`, [task])
  await pool.query(`insert into resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) values('task',$1,'account',$2,ARRAY['canReadContent','canSteer']),('task',$1,'account',$3,ARRAY['canReadContent'])`, [task, member, reader])
  t.after(async () => {
    await pool.query(`delete from resource_access_grants where "resourceKind"='task' and "resourceId"=$1`, [task])
    await pool.query('delete from issues where id=$1', [task])
    await workspacePool.query('delete from mikka_workspaces where id=any($1::uuid[])', [[team.id, elsewhere.id]])
    await pool.query('delete from "user" where id=any($1::text[])', [users])
  })

  const actor = (userId: string, workspaceId = team.id) => ({ user: { id: userId }, workspaceId, taskId: task })
  const inline = randomUUID(), pending = randomUUID(), described = randomUUID()
  const saved = await files.saveTaskFile(actor(member), { id: inline, name: 'shot.png', size: PNG.byteLength }, PNG, 'inline')
  assert.deepEqual(saved, { id: inline, name: 'shot.png', size: PNG.byteLength, mediaType: 'image/png', placement: 'inline' })
  await assert.rejects(files.saveTaskFile(actor(reader), { id: randomUUID(), name: 'r.png', size: PNG.byteLength }, PNG, 'inline'), /issueNotFound/, 'a reader cannot upload')
  await assert.rejects(files.saveTaskFile(actor(member), { id: inline, name: 'shot.png', size: PNG.byteLength }, PNG, 'task'), (error: Error & { code?: string }) => error.code === 'conflict')
  assert.deepEqual((await files.listTaskFiles(actor(owner))).files, [], 'inline files stay out of the task\'s file list')
  for (const user of [owner, member, reader]) assert.equal((await files.readTaskFile(actor(user), inline, new AbortController().signal)).mediaType, 'image/png')
  await assert.rejects(files.readTaskFile(actor(outsider, elsewhere.id), inline, new AbortController().signal), /issueNotFound|workspaceAccessDenied/)
  await assert.rejects(files.requireTaskFileDownload(actor(outsider, team.id), inline), /issueNotFound|workspaceAccessDenied/)

  await files.saveTaskFile(actor(member), { id: pending, name: 'p.txt', size: 3 }, new Uint8Array([1, 2, 3]), 'inline')
  await files.saveTaskFile(actor(member), { id: described, name: 'd.png', size: PNG.byteLength }, PNG, 'inline')
  const row = async (id: string) => (await pool.query('select "referencedAt","unreferencedAt" from task_attachments where "taskId"=$1 and id=$2', [task, id])).rows[0]
  const description = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'taskFile', attrs: { id: described, name: 'd.png', size: PNG.byteLength, mediaType: 'image/png' } },
  ] }] }
  const at = new Date().toISOString()
  const discussion = (deleted: boolean) => {
    const doc = loadIssueDocument(null, description)
    try {
      // A historical tombstone can still carry stale file metadata.
      addThread(doc, { id: 'discussion', author: 'Member', createdAt: at, messages: [{
        id: 'image', author: 'Member', authorUserId: member, at, body: deleted ? '' : 'See image',
        attachments: [{ id: inline, name: 'shot.png', size: PNG.byteLength, mediaType: 'image/png' }],
        ...(deleted && { deletedAt: at, deletedBy: member }),
      }] }, 'fixture')
      return encodedIssueDocument(doc)
    } finally { doc.destroy() }
  }

  // Cleanup sees expired uploads before it can lock the task. It must honor
  // both references committed by the writer while it waits.
  await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '25 hours' where "taskId"=$1`, [task])
  const writer = await pool.connect()
  try {
    await writer.query('BEGIN')
    const { rows: [{ pid }] } = await writer.query('update issues set content=$2 where id=$1 returning pg_backend_pid() pid', [task, description])
    await writer.query('insert into issue_documents ("issueId","userId",state) values ($1,$2,$3)', [task, owner, discussion(false)])
    await Promise.all([
      files.cleanupTaskInlineFiles(),
      (async () => {
        await t.waitFor(async () => assert.ok((await writer.query(
          'select 1 from pg_locks where not granted and $1=any(pg_blocking_pids(pid))', [pid],
        )).rowCount), { timeout: 5000 })
        await writer.query('COMMIT')
      })(),
    ])
  } finally { writer.release(true) }
  assert.equal(await row(pending), undefined, 'an upload nothing named expires after a day')
  for (const id of [inline, described]) {
    const file = await row(id)
    assert.ok(file.referencedAt && file.unreferencedAt === null)
  }

  const { createLinkedIssue } = await import('../app/actions/issue-operations')
  const { revision } = (await pool.query('select revision from issues where id=$1', [task])).rows[0]
  const duplicate = await actAs({ id: owner, [tokenWorkspace]: team.id }, () => createLinkedIssue({ id: task, revision, kind: 'duplicate' }))
  assert.equal(duplicate.error, 'taskInlineFilesDuplicateUnavailable')

  // A second sweep sees the tombstone. Only the description is still live.
  await pool.query('update issue_documents set state=$2 where "issueId"=$1', [task, discussion(true)])
  await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '31 days' where "taskId"=$1 and id=$2`, [task, described])
  await files.cleanupTaskInlineFiles()
  assert.ok((await row(inline)).unreferencedAt, 'the last reference is gone')
  assert.equal((await row(described)).unreferencedAt, null)
  await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '29 days' where "taskId"=$1 and id=$2`, [task, inline])
  await files.cleanupTaskInlineFiles()
  assert.ok(await row(inline), 'a once-referenced file is kept for 30 days')
  await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '31 days' where "taskId"=$1 and id=$2`, [task, inline])
  const { cleanupChatFiles } = await import('../lib/chat-attachments/store')
  assert.equal((await cleanupChatFiles()).taskInlineFiles, 1, 'the existing retention job runs the inline cleanup')
  assert.equal(await row(inline), undefined)
  assert.equal((await row(described)).unreferencedAt, null)
  const due = await (await import('../lib/account-deletions-due')).nextAccountDeletionsDue(pool)
  assert.ok(due === null || Number.isFinite(due))
})
