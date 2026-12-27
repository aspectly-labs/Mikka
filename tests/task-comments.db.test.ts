import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import * as Y from 'yjs'
import { disposableDatabase } from './helpers/e2e-target.mjs'

const enabled = disposableDatabase()
if (process.env.REQUIRE_DB === '1' && !enabled) throw Error('Task comments test requires a disposable loopback *_e2e database')

const errorOf = (result: unknown) => (result as { error?: string }).error
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

// Edit, delete, reactions and inline files on a task's comments, against the
// real task ACL, workspace roles, document exchange and retention job.
test('task comments: author-only edit, author-or-admin delete with tombstones, unique reactions, inline file access and cleanup', { skip: !enabled, timeout: 180_000 }, async t => {
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { seedUser, seedWorkspace, seedIssue, seedTeam } = await import('./support/workspace-admin-db')
  const { actAs } = await import('../lib/acting-user')
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  const { exchangeDocument } = await import('../app/actions/collaboration')
  const { issueDocumentSeed } = await import('../lib/issue-document-seed')
  const { serverIssueSchema } = await import('../lib/issue-editor-schema-snapshot')
  const actions = await import('../app/actions/task-comments')
  const files = await import('../lib/task-attachments/store')
  const { replyToThread, addThread } = await import('../lib/rich-text/comments-model')
  const { readDocumentThreads } = await import('../lib/task-activity-wake')
  const { taskDiscussionEvents } = await import('../lib/task-activity-timeline')

  const owner = await seedUser(pool, 'owner'), member = await seedUser(pool, 'member'), reader = await seedUser(pool, 'reader'), outsider = await seedUser(pool, 'outsider')
  const users = [owner, member, reader, outsider]
  const team = await seedWorkspace(workspacePool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }, { userId: reader, role: 'member' }])
  const elsewhere = await seedWorkspace(workspacePool, outsider, [{ userId: outsider, role: 'admin' }])
  const teamRow = await seedTeam(workspacePool, team.id, owner)
  const task = await seedIssue(pool, owner, team.id)
  await workspacePool.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [task, teamRow.id, team.id, owner])
  const description = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Description' }] }] }
  await pool.query('update issues set content=$2 where id=$1', [task, description])
  // `reader` may read the task but not write on it.
  await pool.query(`update resource_access_policies set visibility='private' where kind='task' and id=$1`, [task])
  await pool.query(`insert into resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) values('task',$1,'account',$2,ARRAY['canReadContent','canSteer']),('task',$1,'account',$3,ARRAY['canReadContent'])`, [task, member, reader])
  t.after(async () => {
    await pool.query(`delete from resource_access_grants where "resourceKind"='task' and "resourceId"=$1`, [task])
    await pool.query('delete from workspace_audit_events where "workspaceId"=$1', [team.id])
    await pool.query('delete from issues where id=$1', [task])
    await workspacePool.query('delete from mikka_workspaces where id=any($1::uuid[])', [[team.id, elsewhere.id]])
    await pool.query('delete from "user" where id=any($1::text[])', [users])
  })

  const as = <T>(userId: string, work: () => Promise<T>, workspaceId = team.id) => actAs({ id: userId, [tokenWorkspace]: workspaceId }, work)
  const state = async () => (await pool.query<{ state: string }>('select state from issue_documents where "issueId"=$1', [task])).rows[0]?.state
  const threads = async () => {
    const doc = new Y.Doc()
    try { Y.applyUpdate(doc, Buffer.from((await state())!, 'base64')); return readDocumentThreads(doc) } finally { doc.destroy() }
  }
  /** A client's own document write, as the editor sends it. */
  const write = (userId: string, change: (doc: Y.Doc) => void, inlineFiles?: 1) => as(userId, async () => {
    const doc = new Y.Doc()
    try {
      const saved = await state()
      const initial = saved ? Buffer.from(saved, 'base64') : issueDocumentSeed(serverIssueSchema(), description, task)
      assert.ok(initial)
      Y.applyUpdate(doc, initial)
      const seed = saved ? undefined : Buffer.from(initial).toString('base64')
      const vector = Y.encodeStateVector(doc)
      change(doc)
      return exchangeDocument({ id: task, seed, update: Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString('base64'), inlineFiles })
    } finally { doc.destroy() }
  })
  const reactionRows = async () => (await pool.query('select "threadId","messageId","userId",emoji from task_comment_reactions where "taskId"=$1 order by "threadId","messageId","userId",emoji', [task])).rows

  // The owner's first comment initializes the document; the member replies.
  const postedAt = new Date().toISOString()
  await write(owner, doc => addThread(doc, {
    id: 'discussion-a', author: '', createdAt: postedAt,
    messages: [{ author: '', body: 'Owner comment', at: postedAt }],
  }, 'test'))
  await write(member, doc => { replyToThread(doc, 'discussion-a', { id: 'reply-a1', author: '', body: 'Member reply', at: new Date().toISOString() }) })
  const ownerComment = { taskId: task, threadId: 'discussion-a', messageId: 'discussion-a-1' }
  const memberReply = { taskId: task, threadId: 'discussion-a', messageId: 'reply-a1' }
  assert.deepEqual((await threads())[0].messages.map(message => [message.id, message.authorUserId]), [['discussion-a-1', owner], ['reply-a1', member]])

  await t.test('only the author edits, and the edit is stamped', async () => {
    assert.equal(errorOf(await as(member, () => actions.editTaskComment({ ...ownerComment, body: 'Hijacked' }))), 'taskCommentAuthorOnly')
    assert.equal(errorOf(await as(owner, () => actions.editTaskComment({ ...ownerComment, body: '   ' }))), 'taskCommentInvalid')
    assert.equal(errorOf(await as(owner, () => actions.editTaskComment({ ...ownerComment, messageId: 'missing', body: 'x' }))), 'taskCommentNotFound')
    assert.equal(errorOf(await as(outsider, () => actions.editTaskComment({ ...ownerComment, body: 'x' }), elsewhere.id)), 'issueNotFound')
    const edited = await as(owner, () => actions.editTaskComment({ ...ownerComment, body: '  Owner comment, edited  ' }))
    assert.ok('comment' in edited && edited.comment, JSON.stringify(edited))
    assert.equal(edited.comment.body, 'Owner comment, edited')
    assert.ok(edited.comment.editedAt && Date.parse(edited.comment.editedAt) > 0)
    const [saved] = (await threads())[0].messages
    assert.deepEqual([saved.body, saved.editedAt, saved.authorUserId], ['Owner comment, edited', edited.comment.editedAt, owner])
    const [event] = taskDiscussionEvents(await threads())
    assert.equal(event.editedAt, edited.comment.editedAt, 'the activity carries 「已编辑」')
    // The document's own path still refuses someone else's edit.
    await assert.rejects(write(member, doc => {
      const messages = doc.getMap<Y.Map<unknown>>('threads').get('discussion-a')!.get('messages') as Y.Array<{ id: string; body: string }>
      const [message] = messages.toArray(); messages.delete(0, 1); messages.insert(0, [{ ...message, body: 'Hijacked' }])
    }), /cannot edit another user/)
  })

  await t.test('reactions: one per emoji per person, counted with who reacted; readers cannot react', async () => {
    const react = (userId: string, emoji: string, reacted = true, ref: object = ownerComment) => as(userId, () => actions.setTaskCommentReaction({ ...ref, emoji, reacted } as Parameters<typeof actions.setTaskCommentReaction>[0]))
    await react(member, '👍')
    const again = await react(member, '👍')
    assert.ok('reactions' in again && again.reactions)
    assert.deepEqual(again.reactions.map(row => [row.emoji, row.count, row.reacted]), [['👍', 1, true]])
    const both = await react(owner, '👍')
    assert.ok('reactions' in both && both.reactions)
    assert.deepEqual(both.reactions.map(row => [row.emoji, row.count, row.users.map(user => user.id)]), [['👍', 2, [member, owner]]])
    await react(owner, '🎉')
    assert.equal((await reactionRows()).length, 3)
    assert.equal(errorOf(await react(member, 'not an emoji')), 'taskCommentReactionInvalid')
    assert.equal(errorOf(await react(member, '👍👍')), 'taskCommentReactionInvalid')
    assert.equal(errorOf(await react(reader, '👀')), 'taskCommentReadOnly')
    assert.equal(errorOf(await react(member, '👀', true, { ...ownerComment, messageId: 'missing' })), 'taskCommentNotFound')
    assert.equal(errorOf(await react(outsider, '👀', true, ownerComment)), 'issueNotFound')
    const taken = await react(owner, '🎉', false)
    assert.ok('reactions' in taken && taken.reactions)
    assert.deepEqual(taken.reactions.map(row => row.emoji), ['👍'])

    const viewer = await as(reader, () => actions.getTaskCommentState(task))
    assert.ok('reactions' in viewer && viewer.reactions, JSON.stringify(viewer))
    assert.deepEqual([viewer.canComment, viewer.canModerate, viewer.features.reactions], [false, false, true])
    assert.deepEqual(viewer.reactions['discussion-a-1'].map(row => [row.emoji, row.count, row.reacted]), [['👍', 2, false]])
    const admin = await as(owner, () => actions.getTaskCommentState(task))
    assert.ok('canModerate' in admin)
    assert.deepEqual([admin.canComment, admin.canModerate, admin.reactions['discussion-a-1'][0].reacted], [true, true, true])
    assert.equal(errorOf(await as(outsider, () => actions.getTaskCommentState(task), elsewhere.id)), 'issueNotFound')

    // A comment holds TASK_COMMENT_REACTIONS_MAX distinct emoji; one already given can still be added by others.
    const emoji = ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '🙃', '😉', '😊', '😇', '🥰', '😍', '🤩', '😘', '😗']
    for (const value of emoji) await pool.query('insert into task_comment_reactions ("taskId","threadId","messageId","userId",emoji) values ($1,$2,$3,$4,$5)', [task, 'discussion-a', 'reply-a1', owner, value])
    await react(owner, '👍', true, memberReply)
    await react(owner, '🎉', true, memberReply)
    assert.equal(errorOf(await react(member, '🚀', true, memberReply)), 'taskCommentReactionLimit')
    const joined = await react(member, '👍', true, memberReply)
    assert.ok('reactions' in joined && joined.reactions)
    assert.equal(joined.reactions.length, 20)
  })

  await t.test('desktop RPC dispatch validates and applies the registered comment operations', async () => {
    const { dispatchRpc } = await import('../lib/desktop-rpc/handler')
    const { desktopActions } = await import('../lib/desktop-rpc/registry')
    const { encode, decode, DESKTOP_RPC_VERSION } = await import('../lib/desktop-rpc/wire')
    const rpc = (method: string, args: unknown[]) => dispatchRpc({
      actions: desktopActions, scope: (actor: string, run) => as(actor, run),
    }, new Request('http://localhost/api/desktop/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action: 'task-comments.' + method, args: encode(args) }) }), owner)
    async function result(method: string, ...args: unknown[]) {
      const response = await rpc(method, args)
      assert.equal(response.status, 200)
      return decode((await response.json()).result)
    }
    const ref = { taskId: task, threadId: 'rpc-thread', messageId: 'rpc-thread-1' }
    const at = new Date().toISOString()
    await write(owner, doc => addThread(doc, { id: ref.threadId, createdAt: at, author: '', messages: [{ author: '', at, body: 'Before' }] }, 'test'))
    assert.equal((await rpc('editTaskComment', [{}])).status, 400)
    assert.ok((await result('editTaskComment', { ...ref, body: 'After' }) as { comment?: unknown }).comment)
    assert.ok((await result('setTaskCommentReaction', { ...ref, emoji: '👍', reacted: true }) as { reactions: unknown[] }).reactions.length)
    assert.equal((await result('getTaskCommentState', task) as { viewerId: string }).viewerId, owner)
    assert.deepEqual(await result('deleteTaskComment', ref), { deleted: 'removed', threadRemoved: true })
  })

  await t.test('identical message ids in different threads have independent reactions', async () => {
    const copies = ['copy-left', 'copy-middle', 'copy-right']
    const at = new Date().toISOString()
    await write(owner, doc => {
      for (const id of copies) {
        addThread(doc, { id, author: '', createdAt: at, messages: [{ author: '', body: 'Start', at }] }, 'test')
        replyToThread(doc, id, { id: 'shared-id', author: '', body: 'Reply', at })
      }
    })
    const ref = (threadId: string) => ({ taskId: task, threadId, messageId: 'shared-id' })
    for (const id of copies) {
      const saved = await as(member, () => actions.setTaskCommentReaction({ ...ref(id), emoji: '👍', reacted: true }))
      assert.ok('reactions' in saved)
      assert.equal(saved.reactions[0]?.count, 1)
    }
    const view = await as(member, () => actions.getTaskCommentState(task))
    assert.ok('reactionsByThread' in view)
    for (const id of copies) assert.equal(view.reactionsByThread[id]['shared-id'][0].count, 1)
    assert.equal(view.reactions?.['shared-id'], undefined)
    await as(member, () => actions.setTaskCommentReaction({ ...ref(copies[0]), emoji: '👍', reacted: false }))
    assert.equal((await reactionRows()).filter(row => row.messageId === 'shared-id').length, 2)
    await as(member, () => actions.setTaskCommentReaction({ ...ref(copies[0]), emoji: '👍', reacted: true }))
    await as(owner, () => actions.deleteTaskComment(ref(copies[0])))
    const survivor = await as(member, () => actions.getTaskCommentState(task))
    assert.ok('reactionsByThread' in survivor)
    assert.equal(survivor.reactionsByThread[copies[1]]['shared-id'][0].count, 1)
    await write(owner, doc => { doc.getMap('threads').delete(copies[1]) })
    assert.deepEqual((await reactionRows()).filter(row => row.messageId === 'shared-id').map(row => row.threadId), [copies[2]])
    await write(owner, doc => {
      doc.getMap('threads').delete(copies[0])
      doc.getMap('threads').delete(copies[2])
    })
    assert.equal((await reactionRows()).filter(row => row.messageId === 'shared-id').length, 0)
  })

  await t.test('delete: author or workspace admin; tombstone while the thread has replies; reactions go with it', async () => {
    // A second thread, written by the member, answered by the owner.
    await write(member, doc => {
      addThread(doc, { id: 'discussion-b', author: '', createdAt: new Date().toISOString(), messages: [{ author: '', body: 'Member thread', at: new Date().toISOString() }] }, 'test')
    })
    await write(owner, doc => { replyToThread(doc, 'discussion-b', { id: 'reply-b1', author: '', body: 'Owner answer', at: new Date().toISOString() }) })
    const memberRoot = { taskId: task, threadId: 'discussion-b', messageId: 'discussion-b-1' }
    await as(owner, () => actions.setTaskCommentReaction({ ...memberRoot, emoji: '👍', reacted: true }))

    assert.equal(errorOf(await as(member, () => actions.deleteTaskComment(ownerComment))), 'taskCommentDeleteForbidden', 'a member never deletes someone else\'s comment')
    assert.equal(errorOf(await as(reader, () => actions.deleteTaskComment(ownerComment))), 'taskCommentDeleteForbidden')
    assert.equal(errorOf(await as(outsider, () => actions.deleteTaskComment(ownerComment), elsewhere.id)), 'issueNotFound')

    // The author deletes their thread's first comment: it stays as a tombstone for the reply.
    assert.deepEqual(await as(member, () => actions.deleteTaskComment(memberRoot)), { deleted: 'tombstone', threadRemoved: false })
    const thread = (await threads()).find(item => item.id === 'discussion-b')!
    assert.deepEqual(thread.messages.map(message => [message.id, message.body, message.deletedBy ?? null]), [['discussion-b-1', '', member], ['reply-b1', 'Owner answer', null]])
    assert.deepEqual(taskDiscussionEvents([thread]).map(event => [event.kind, event.deleted ?? false]), [['comment', true], ['reply', false]])
    assert.ok(!(await reactionRows()).some(row => row.messageId === 'discussion-b-1'), 'a deleted comment loses its reactions')
    assert.equal(errorOf(await as(member, () => actions.editTaskComment({ ...memberRoot, body: 'Back' }))), 'taskCommentDeleted')
    assert.equal(errorOf(await as(member, () => actions.setTaskCommentReaction({ ...memberRoot, emoji: '👍', reacted: true }))), 'taskCommentNotFound')
    assert.equal(errorOf(await as(member, () => actions.deleteTaskComment(memberRoot))), 'taskCommentNotFound')
    // A client cannot bring a tombstone back through the document.
    await write(member, doc => {
      const messages = doc.getMap<Y.Map<unknown>>('threads').get('discussion-b')!.get('messages') as Y.Array<Record<string, unknown>>
      const [message] = messages.toArray(); messages.delete(0, 1); messages.insert(0, [{ id: message.id, author: message.author, authorUserId: message.authorUserId, body: 'Restored', at: message.at }])
    })
    assert.equal((await threads()).find(item => item.id === 'discussion-b')!.messages[0].deletedBy, member)

    // A workspace admin deletes the member's reply; it is audited.
    assert.deepEqual(await as(owner, () => actions.deleteTaskComment(memberReply)), { deleted: 'tombstone', threadRemoved: false })
    assert.equal((await reactionRows()).filter(row => row.messageId === 'reply-a1').length, 0)
    const audit = (await pool.query('select action,"actorId","targetType","targetId",category from workspace_audit_events where "workspaceId"=$1', [team.id])).rows
    assert.deepEqual(audit, [{ action: 'task.comment_deleted', actorId: owner, targetType: 'task', targetId: task, category: 'member' }])
    // The last live message takes its whole thread.
    assert.deepEqual(await as(owner, () => actions.deleteTaskComment({ taskId: task, threadId: 'discussion-b', messageId: 'reply-b1' })), { deleted: 'removed', threadRemoved: true })
    assert.deepEqual(taskDiscussionEvents((await threads()).filter(item => item.id === 'discussion-b')), [])
    assert.deepEqual(await as(owner, () => actions.deleteTaskComment(ownerComment)), { deleted: 'removed', threadRemoved: true })
    assert.deepEqual(taskDiscussionEvents(await threads()), [])
    assert.deepEqual(await reactionRows(), [])
  })

  await t.test('inline files: task access, outside the file list, referenced by comments, expired by the retention job', async () => {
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

    // A comment carrying the file references it; deleting the comment starts its retention clock.
    await write(member, doc => {
      addThread(doc, { id: 'discussion-c', author: '', createdAt: new Date().toISOString(), messages: [{ author: '', body: 'See image', at: new Date().toISOString() }] }, 'test')
    })
    const comment = { taskId: task, threadId: 'discussion-c', messageId: 'discussion-c-1' }
    const edited = await as(member, () => actions.editTaskComment({ ...comment, body: 'See image', attachments: [{ id: inline, name: 'shot.png', size: PNG.byteLength, mediaType: 'image/png' }] }))
    assert.ok('comment' in edited && edited.comment?.attachments.length === 1, JSON.stringify(edited))
    const row = async (id: string) => (await pool.query('select "referencedAt","unreferencedAt" from task_attachments where "taskId"=$1 and id=$2', [task, id])).rows[0]
    assert.ok((await row(inline)).referencedAt && (await row(inline)).unreferencedAt === null)
    await as(member, () => actions.deleteTaskComment(comment))
    assert.ok((await row(inline)).unreferencedAt, 'no reference left')

    // Retention: a never-referenced upload goes after a day, a once-referenced one after 30 days;
    // an upload the description names (saved before the upload committed) is kept.
    await files.saveTaskFile(actor(member), { id: pending, name: 'p.txt', size: 3 }, new Uint8Array([1, 2, 3]), 'inline')
    await files.saveTaskFile(actor(member), { id: described, name: 'd.png', size: PNG.byteLength }, PNG, 'inline')
    await write(member, doc => {
      const file = new Y.XmlElement('taskFile')
      file.setAttribute('id', described)
      file.setAttribute('name', 'd.png')
      file.setAttribute('size', String(PNG.byteLength))
      file.setAttribute('mediaType', 'image/png')
      ;(doc.getXmlFragment('default').get(0) as Y.XmlElement).push([file])
    }, 1)
    await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '25 hours' where "taskId"=$1 and id=any($2::uuid[])`, [task, [pending, described]])
    await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '29 days' where "taskId"=$1 and id=$2`, [task, inline])
    await files.cleanupTaskInlineFiles()
    assert.equal(await row(pending), undefined, 'an upload nothing named expires after a day')
    assert.ok(await row(inline), 'a once-referenced file is kept for 30 days')
    assert.deepEqual([(await row(described)).unreferencedAt, Boolean((await row(described)).referencedAt)], [null, true])
    await pool.query(`update task_attachments set "unreferencedAt"=now()-interval '31 days' where "taskId"=$1 and id=$2`, [task, inline])
    const { cleanupChatFiles } = await import('../lib/chat-attachments/store')
    assert.equal((await cleanupChatFiles()).taskInlineFiles, 1, 'the existing retention job runs the inline cleanup')
    assert.equal(await row(inline), undefined)
    const due = await (await import('../lib/account-deletions-due')).nextAccountDeletionsDue(pool)
    assert.ok(due === null || Number.isFinite(due))

    const { createLinkedIssue } = await import('../app/actions/issue-operations')
    const { revision } = (await pool.query('select revision from issues where id=$1', [task])).rows[0]
    assert.equal(errorOf(await as(owner, () => createLinkedIssue({ id: task, revision, kind: 'duplicate' }))), 'taskInlineFilesDuplicateUnavailable')

    const removeInlineFile = (doc: Y.Doc) => {
      const paragraph = doc.getXmlFragment('default').get(0) as Y.XmlElement
      paragraph.delete(paragraph.length - 1, 1)
    }
    const beforeLegacyEdit = await state()
    await assert.rejects(write(member, removeInlineFile), /taskInlineFilesEditorRequired/)
    await assert.rejects(write(reader, removeInlineFile, 1), /issueNotFound/)
    assert.equal(await state(), beforeLegacyEdit)
    assert.equal((await row(described)).unreferencedAt, null)
    await write(member, removeInlineFile, 1)
    assert.ok((await row(described)).unreferencedAt, 'an upgraded editor can remove the file')
  })

  await t.test('an offline reply reconnects to a hidden thread and is saved with its author', async () => {
    const threadId = 'offline-discussion'
    const at = new Date().toISOString()
    await write(owner, doc => addThread(doc, { id: threadId, author: '', createdAt: at, messages: [{ author: '', body: 'Original', at }] }, 'test'))
    const offline = new Y.Doc()
    let update: string
    try {
      Y.applyUpdate(offline, Buffer.from((await state())!, 'base64'))
      const vector = Y.encodeStateVector(offline)
      replyToThread(offline, threadId, { id: 'offline-reply', author: '', body: 'Offline reply', at })
      update = Buffer.from(Y.encodeStateAsUpdate(offline, vector)).toString('base64')
    } finally { offline.destroy() }
    assert.deepEqual(await as(owner, () => actions.deleteTaskComment({ taskId: task, threadId, messageId: threadId + '-1' })),
      { deleted: 'removed', threadRemoved: true })
    assert.deepEqual(taskDiscussionEvents((await threads()).filter(thread => thread.id === threadId)), [])
    await as(member, () => exchangeDocument({ id: task, update }))
    const saved = (await threads()).find(thread => thread.id === threadId)
    assert.deepEqual(saved?.messages.map(message => [message.body, message.authorUserId]), [['', owner], ['Offline reply', member]])
    assert.deepEqual(taskDiscussionEvents(saved ? [saved] : []).map(event => [event.kind, event.deleted ?? false]), [['comment', true], ['reply', false]])
  })

  await t.test('a workspace admin with read-only task access can delete their own comment', async () => {
    const threadId = 'admin-own-comment'
    const at = new Date().toISOString()
    await write(member, doc => addThread(doc, { id: threadId, author: '', createdAt: at, messages: [{ author: '', body: 'Own comment', at }] }, 'test'))
    await workspacePool.query('update mikka_workspace_members set role=\'admin\' where "workspaceId"=$1 and "userId"=$2', [team.id, member])
    await pool.query(`update resource_access_grants set capabilities=ARRAY['canReadContent']
      where "resourceKind"='task' and "resourceId"=$1 and "subjectKind"='account' and "subjectId"=$2`, [task, member])
    const view = await as(member, () => actions.getTaskCommentState(task))
    assert.ok('canComment' in view)
    assert.equal(view.canComment, false)
    assert.equal(view.canModerate, true)
    const ref = { taskId: task, threadId, messageId: threadId + '-1' }
    assert.equal(errorOf(await as(member, () => actions.editTaskComment({ ...ref, body: 'No longer editable' }))), 'taskCommentAuthorOnly')
    assert.deepEqual(await as(member, () => actions.deleteTaskComment(ref)), { deleted: 'removed', threadRemoved: true })
  })
})
