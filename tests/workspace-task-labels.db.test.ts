import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import pg from 'pg'
import { withActivitySession } from './fixtures/activity-runtime.mjs'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'
import type { WorkspaceTaskLabel } from '@mikka/protocol/task-labels'

test('workspace task label HTTP management and real task writers preserve tenant, role and reference boundaries', { skip: !dbUrl }, async t => {
  // The database pool wraps the query method at first connection.
  let registryReads: number | undefined
  const query = pg.Client.prototype.query
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    if (registryReads !== undefined) {
      const input = args[0] as string | { text?: string }
      const text = typeof input === 'string' ? input : input.text ?? ''
      if (/\b(?:from|join)\s+"?workspace_issue_labels\b/i.test(text) && /\bfor share\b/i.test(text)) registryReads++
    }
    return Reflect.apply(query, this, args)
  })
  const [{ pool }, { workspacePool }, collection, item, merge, actions, tasks] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'), import('../app/api/workspaces/[workspaceId]/task-labels/route'),
    import('../app/api/workspaces/[workspaceId]/task-labels/[labelId]/route'),
    import('../app/api/workspaces/[workspaceId]/task-labels/[labelId]/merge/route'),
    import('../app/actions/issue-metadata'), import('../app/actions/issues'),
  ])
  pool.options.max = 1
  workspacePool.options.max = 1
  const users: string[] = [], workspaces: string[] = []
  t.after(async () => {
    try {
      await pool.query('DELETE FROM issue_versions WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM issues WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM workspace_issue_labels WHERE workspace_id=ANY($1::uuid[])', [workspaces])
      await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [workspaces])
      await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users])
    } finally {
      await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
      await Promise.all([pool.end(), workspacePool.end()])
    }
  })
  const owner = await seedUser(pool, 'labels-admin'), member = await seedUser(pool, 'labels-member'), outsider = await seedUser(pool, 'labels-outsider')
  users.push(owner, member, outsider)
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  workspaces.push(workspace.id, other.id)
  const as = <T>(userId: string, work: () => Promise<T>, workspaceId = workspace.id) => withActivitySession(userId, work, workspaceId)
  const context = (labelId: string = randomUUID(), workspaceId = workspace.id) => ({ params: Promise.resolve({ labelId, workspaceId }) })
  const request = (method = 'GET', body?: unknown, origin = 'https://mikka.test') => new Request(`https://mikka.test/api/workspaces/${workspace.id}/task-labels`, {
    method, headers: { origin, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const create = async (name: string, color: WorkspaceTaskLabel['color'], userId = owner, workspaceId = workspace.id): Promise<WorkspaceTaskLabel> => {
    const response = await as(userId, () => collection.POST(request('POST', { name, color }), context(undefined, workspaceId)), workspaceId)
    assert.equal(response.status, 200)
    return (await response.json()).label
  }
  const bug = await create('Bug', 'red'), review = await create('Review', 'blue'), foreign = await create('Foreign', 'green', outsider, other.id)

  await t.test('every new method rechecks identity, workspace, admin role, same-origin and exact input', async () => {
    const operations = () => [
      collection.GET(request(), context()), item.GET(request(), context(bug.id)),
      collection.POST(request('POST', { name: 'Denied', color: 'gray' }), context()),
      item.PATCH(request('PATCH', { color: 'gray' }), context(bug.id)), item.DELETE(request('DELETE'), context(bug.id)),
      merge.POST(request('POST', { targetId: review.id }), context(bug.id)),
    ]
    for (const response of await Promise.all(operations())) assert.equal(response.status, 403)
    for (const response of await as(outsider, () => Promise.all(operations()))) assert.equal(response.status, 403)
    const memberResults = await as(member, () => Promise.all(operations()))
    assert.deepEqual(memberResults.map(result => result.status), [200, 200, 403, 403, 403, 403])
    assert.equal((await memberResults[0].json()).canManage, false)
    assert.equal((await as(owner, () => item.GET(request(), context(foreign.id)))).status, 404)
    assert.equal((await as(owner, () => item.PATCH(request('PATCH', { color: 'gray' }), context(foreign.id)))).status, 404)
    assert.equal((await as(owner, () => item.DELETE(request('DELETE'), context(foreign.id)))).status, 404)
    assert.equal((await as(owner, () => merge.POST(request('POST', { targetId: foreign.id }), context(bug.id)))).status, 404)
    assert.equal((await as(owner, () => merge.POST(request('POST', { targetId: bug.id }), context(bug.id)))).status, 400)
    for (const body of [{ name: 'New', color: 'orange' }, { name: 'New', color: 'red', workspaceId: other.id }, { name: ' ', color: 'red' }])
      assert.equal((await as(owner, () => collection.POST(request('POST', body), context()))).status, 400)
    assert.equal((await as(owner, () => collection.POST(request('POST', { name: 'BUG', color: 'blue' }), context()))).status, 409)
    assert.equal((await as(owner, () => item.PATCH(request('PATCH', {}), context(bug.id)))).status, 400)
    assert.equal((await as(owner, () => item.PATCH(request('PATCH', { color: 'blue' }, 'https://other.test'), context(bug.id)))).status, 403)
    await workspacePool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace.id, owner])
    for (const response of await as(owner, () => Promise.all(operations()))) assert.equal(response.status, 403)
    await workspacePool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace.id, owner])
    const { readWorkspaceTaskLabels } = await import('../lib/task-labels/store')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const pinned = { id: owner, [tokenWorkspace]: other.id }
    await assert.rejects(readWorkspaceTaskLabels(pinned, workspace.id), /workspaceAccessDenied/)
    const { Pool } = await import('pg')
    const concurrent = new Pool({ connectionString: dbUrl, max: 1 })
    try {
      await concurrent.query('BEGIN')
      await concurrent.query('SELECT id FROM workspace_issue_labels WHERE id=$1 FOR SHARE', [bug.id])
      const conflicted = await as(owner, () => item.PATCH(request('PATCH', { color: 'gray' }), context(bug.id)))
      assert.equal(conflicted.status, 409)
      assert.equal((await conflicted.json()).error.detail, 'changed')
    } finally { await concurrent.query('ROLLBACK'); await concurrent.end() }
  })

  const createTask = async (userId: string, labelIds: string[], { title = 'Labelled task', privateTask = false } = {}) => {
    const created = await as(userId, () => tasks.saveIssue({ workspaceId: workspace.id, title, content: { type: 'doc' }, status: 'todo', priority: 'normal' }))
    assert.ok('issue' in created)
    const { issue } = created
    if (privateTask) await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1`, [issue.id])
    if (labelIds.length) {
      const result = await as(userId, () => actions.updateIssueMetadata({ id: issue.id, revision: issue.revision, patch: { labelIds } }))
      assert.ok('issue' in result && result.issue, JSON.stringify(result))
    }
    return issue.id
  }
  const privateTask = await createTask(owner, [bug.id, review.id], { privateTask: true })
  const memberTask = await createTask(member, [bug.id])
  const taskRow = async (id: string) => (await pool.query('SELECT revision,content,title FROM issues WHERE id=$1', [id])).rows[0]
  const refs = async (id: string) => (await pool.query('SELECT label_id FROM issue_label_refs WHERE issue_id=$1 ORDER BY position', [id])).rows.map(row => row.label_id)

  await t.test('members select existing IDs; private tasks, foreign IDs and legacy name creation are refused without partial writes', async () => {
    assert.deepEqual(await refs(privateTask), [bug.id, review.id])
    const before = await taskRow(privateTask)
    const edit = (userId: string, patch: Parameters<typeof actions.updateIssueMetadata>[0]['patch']) =>
      as(userId, () => actions.updateIssueMetadata({ id: privateTask, revision: before.revision, patch }))
    assert.ok((await edit(member, { labelIds: [] })).error)
    assert.ok((await edit(outsider, { labelIds: [] })).error)
    for (const patch of [{ labelIds: [foreign.id] }, { labelIds: [randomUUID()] }, { labels: [{ name: 'Unregistered', color: 'red' as const }] },
      { labelIds: [bug.id], labels: [{ name: 'Bug', color: 'red' as const }] }]) assert.ok((await edit(owner, patch)).error)
    assert.deepEqual(await taskRow(privateTask), before)
    assert.deepEqual(await refs(privateTask), [bug.id, review.id])
    await assert.rejects(pool.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,labelIds}',$2::jsonb) WHERE id=$1`, [privateTask, JSON.stringify([foreign.id])]),
      { code: '23514', constraint: 'issue_labels_workspace_reference' })
    for (const tenant of [workspace.id, other.id])
      await assert.rejects(pool.query('INSERT INTO issue_label_refs(issue_id,workspace_id,label_id,position) VALUES($1,$2,$3,0)', [privateTask, tenant, foreign.id]), { code: '23503' })
    assert.deepEqual(await taskRow(privateTask), before)
    const oldClient = await edit(owner, { labels: [{ name: 'bUG', color: 'gray' }] })
    assert.ok('issue' in oldClient)
    assert.deepEqual(oldClient.issue!.metadata.labels, [{ name: 'Bug', color: 'red' }])
    assert.deepEqual(oldClient.issue!.metadata.labelIds, [bug.id])
    const options = await as(member, () => actions.getIssuePropertyOptions(memberTask))
    assert.ok(options.labelRecords.some(label => label.id === review.id), 'an unused registry label is selectable')
    const taskOptions = await as(owner, () => actions.getIssuePropertyOptions(privateTask))
    assert.deepEqual(taskOptions.labelRecords, options.labelRecords)
    const { rows: countBefore } = await pool.query('SELECT count(*)::int n FROM issues WHERE "userId"=$1', [member])
    const snapshot = await taskRow(memberTask)
    const invalid = await as(member, () => actions.updateIssueMetadata({ id: memberTask, revision: snapshot.revision, patch: { labelIds: [foreign.id] } }))
    assert.equal(invalid.error, 'issueMetadataInvalid')
    assert.deepEqual(await taskRow(memberTask), snapshot)
    assert.deepEqual(await refs(memberTask), [bug.id])
    assert.deepEqual((await pool.query('SELECT count(*)::int n FROM issues WHERE "userId"=$1', [member])).rows, countBefore)
    assert.equal((await pool.query('SELECT 1 FROM workspace_issue_labels WHERE name=\'Unregistered\'')).rowCount, 0)
  })

  await t.test('MCP and Linear compatibility names resolve local IDs and cannot create entities or override their color', async () => {
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const mcp = await import('../lib/mcp/actions')
    const scoped = <T>(work: () => Promise<T>) => actAs({ id: owner, [tokenWorkspace]: workspace.id }, work)
    const before = await taskRow(privateTask)
    assert.deepEqual(await scoped(() => mcp.updateIssue(owner, { issueId: privateTask, title: 'Must not save', labels: ['Unregistered'] })), { error: 'issueMetadataInvalid' })
    assert.deepEqual(await taskRow(privateTask), before)
    const count = (await pool.query('SELECT count(*)::int n FROM issues WHERE "userId"=$1', [owner])).rows
    assert.deepEqual(await scoped(() => mcp.createIssue(owner, { title: 'Must not create', labels: ['Unregistered'] })), { error: 'issueMetadataInvalid' })
    assert.deepEqual((await pool.query('SELECT count(*)::int n FROM issues WHERE "userId"=$1', [owner])).rows, count)
    const created = await scoped(() => mcp.createIssue(owner, { title: 'Create with workspace labels', labels: ['Review', 'BUG'] }))
    assert.ok('id' in created)
    assert.deepEqual(await refs(created.id), [review.id, bug.id])
    assert.ok('id' in await scoped(() => mcp.updateIssue(owner, { issueId: privateTask, labels: ['Review', 'BUG'] })))
    assert.deepEqual(await refs(privateTask), [review.id, bug.id])
  })

  await t.test('duplicating a subtree resolves registered labels in bulk and leaves obsolete snapshots on the source', async () => {
    const { createLinkedIssue } = await import('../app/actions/issue-operations')
    const parent = await createTask(owner, [review.id])
    const sourceChildren = [
      { title: 'Named legacy child', names: ['Obsolete', 'BUG', 'Foreign'], expected: [bug.id] },
      { title: 'Unregistered legacy child', names: ['Obsolete child label'], expected: [] },
      { title: 'Another legacy child', names: ['Review', 'BUG'], expected: [review.id, bug.id] },
    ]
    for (const { title, names } of sourceChildren) {
      const child = await createTask(owner, [], { title })
      const childRow = await taskRow(child)
      const childMikka = { number: childRow.content.attrs.mikka.number, parentId: parent }
      const labels = names.map(name => ({ name, color: 'gray' }))
      await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [child, { ...childRow.content, attrs: { mikka: childMikka, orvilo: { labels } } }])
    }
    const parentRow = await taskRow(parent)
    registryReads = 0
    const copy = await as(owner, () => createLinkedIssue({ id: parent, revision: parentRow.revision, kind: 'duplicate', includeSubissues: true }))
    const lookups = registryReads
    registryReads = undefined
    assert.ok('issue' in copy && copy.issue, JSON.stringify(copy))
    assert.equal(lookups, 2, 'one registry lookup for IDs and one for names, not extra lookups per child')
    assert.deepEqual(await refs(copy.issue.id), [review.id])
    const copiedChildren = await pool.query(`SELECT id,title,content#>'{attrs,mikka}' AS metadata FROM issues WHERE content#>>'{attrs,mikka,parentId}'=$1`, [copy.issue.id])
    assert.equal(copiedChildren.rowCount, sourceChildren.length)
    for (const { title, expected } of sourceChildren) {
      const copyOfChild = copiedChildren.rows.find(row => row.title === title)
      assert.ok(copyOfChild)
      assert.deepEqual(copyOfChild.metadata.labelIds, expected)
      assert.deepEqual(await refs(copyOfChild.id), expected)
      assert.deepEqual(copyOfChild.metadata.labels, expected.map(id => id === bug.id
        ? { name: 'Bug', color: 'red' }
        : { name: 'Review', color: 'blue' }))
    }
  })

  await t.test('rename, merge and deletion atomically update task references, display snapshots and new history without rewriting old versions', async () => {
    const { createLinkedIssue } = await import('../app/actions/issue-operations')
    const source = await createTask(owner, [])
    const legacy = { labels: [{ name: 'BUG', color: 'gray' }, { name: 'Obsolete', color: 'gray' }] }
    const { content, revision } = await taskRow(source)
    const mikka = { number: content.attrs.mikka.number }
    await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [source, { ...content, attrs: { mikka, orvilo: legacy } }])
    const copy = await as(owner, () => createLinkedIssue({ id: source, revision, kind: 'duplicate' }))
    assert.ok('issue' in copy && copy.issue, JSON.stringify(copy))
    const copyId = copy.issue.id
    assert.deepEqual(await refs(copyId), [bug.id])
    assert.deepEqual((await taskRow(copyId)).content.attrs.mikka.labels, [{ name: 'Bug', color: 'red' }])
    const before = await taskRow(privateTask)
    const history = (await pool.query('SELECT revision,content FROM issue_versions WHERE "issueId"=$1 ORDER BY revision', [privateTask])).rows
    const renamed = await as(owner, () => item.PATCH(request('PATCH', { name: 'Defect', color: 'yellow' }), context(bug.id)))
    assert.equal(renamed.status, 200)
    assert.deepEqual((await taskRow(copyId)).content.attrs.mikka.labels, [{ name: 'Defect', color: 'yellow' }])
    assert.deepEqual((await taskRow(source)).content.attrs.orvilo, legacy)
    assert.deepEqual(await refs(privateTask), [review.id, bug.id])
    let row = await taskRow(privateTask)
    assert.equal(row.revision, before.revision + 1)
    assert.deepEqual(row.content.attrs.mikka.labels, [{ name: 'Review', color: 'blue' }, { name: 'Defect', color: 'yellow' }])
    assert.deepEqual((await pool.query('SELECT revision,content FROM issue_versions WHERE "issueId"=$1 AND revision<=$2 ORDER BY revision', [privateTask, before.revision])).rows, history)
    const merged = await as(owner, () => merge.POST(request('POST', { targetId: review.id }), context(bug.id)))
    assert.equal(merged.status, 200)
    assert.deepEqual(await refs(copyId), [review.id])
    assert.deepEqual(await refs(privateTask), [review.id])
    assert.deepEqual(await refs(memberTask), [review.id])
    assert.equal((await pool.query('SELECT 1 FROM workspace_issue_labels WHERE id=$1', [bug.id])).rowCount, 0)
    assert.equal((await as(owner, () => item.DELETE(request('DELETE'), context(review.id)))).status, 200)
    assert.deepEqual(await refs(privateTask), [])
    assert.deepEqual(await refs(memberTask), [])
    assert.deepEqual((await taskRow(copyId)).content.attrs.mikka.labels, [])
    row = await taskRow(privateTask)
    assert.deepEqual(row.content.attrs.mikka.labels, [])
    assert.deepEqual(row.content.attrs.mikka.labelIds, [])
    assert.equal((await pool.query('SELECT 1 FROM issue_label_refs WHERE workspace_id=$1', [workspace.id])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM workspace_issue_labels WHERE id=$1', [foreign.id])).rowCount, 1)
  })

  await t.test('an unrelated metadata action and registry edits leave the migrated private snapshots intact', async () => {
    const label = await create('Registry bug', 'red')
    const taskId = await createTask(owner, [label.id], { privateTask: true })
    const legacy = [{ name: 'Private only', color: 'gray' }, { name: 'PRIVATE ONLY', color: 'green' }]
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('ALTER TABLE issues DISABLE TRIGGER sync_issue_labels')
      await client.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka}',
        ((content#>'{attrs,mikka}')-'labelIds') || jsonb_build_object('labels',(content#>'{attrs,mikka,labels}') || $2::jsonb)) WHERE id=$1`,
      [taskId, JSON.stringify(legacy)])
      await client.query('ALTER TABLE issues ENABLE TRIGGER sync_issue_labels')
      await client.query('UPDATE issues SET content=content WHERE id=$1', [taskId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
    assert.deepEqual(await refs(taskId), [label.id])
    const before = await taskRow(taskId)
    const edited = await as(owner, () => actions.updateIssueMetadata({ id: taskId, revision: before.revision, patch: { dueDate: '2026-11-30' } }))
    assert.ok(!edited.error, JSON.stringify(edited))
    assert.deepEqual((await taskRow(taskId)).content.attrs.mikka.labels, [{ name: 'Registry bug', color: 'red' }, ...legacy])
    assert.equal((await as(owner, () => item.PATCH(request('PATCH', { name: 'Registry defect' }), context(label.id)))).status, 200)
    assert.deepEqual((await taskRow(taskId)).content.attrs.mikka.labels, [{ name: 'Registry defect', color: 'red' }, ...legacy])
    assert.equal((await as(owner, () => item.DELETE(request('DELETE'), context(label.id)))).status, 200)
    assert.deepEqual((await taskRow(taskId)).content.attrs.mikka.labels, legacy)
    assert.deepEqual(await refs(taskId), [])
  })

  await t.test('migration backfills existing free labels deterministically, preserves unscoped history and is repeatable after later deletes', async () => {
    const sql = await readFile(new URL('../drizzle/20261120190715_workspace_task_labels.sql', import.meta.url), 'utf8')
    const client = await pool.connect()
    const schema = `label_upgrade_${randomUUID().replaceAll('-', '')}`
    const first = randomUUID(), second = randomUUID(), historical = randomUUID(), foreignTask = randomUUID(), privateLegacy = randomUUID()
    const document = (name: string, color: string) => ({ type: 'doc', attrs: { mikka: { number: 1, labels: [{ name, color }] } }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep the document' }] }] })
    try {
      await client.query(`CREATE SCHEMA "${schema}"`)
      await client.query(`SET search_path TO "${schema}",public`)
      // The real migrated task shape. This migration adds no task columns, so the
      // copy is the pre-label data boundary; the recorder below stands in for the
      // existing write triggers the upgrade runs against, Linear sync among them.
      await client.query('CREATE TABLE issues (LIKE public.issues INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED); ALTER TABLE issues ADD PRIMARY KEY(id)')
      await client.query('CREATE TABLE issue_writes (id uuid NOT NULL, sync_source text)')
      await client.query('CREATE TABLE resource_access_policies (id uuid NOT NULL, kind text NOT NULL, visibility text NOT NULL)')
      await client.query("INSERT INTO resource_access_policies VALUES ($1,'task','private')", [privateLegacy])
      await client.query(`CREATE FUNCTION record_issue_write() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN INSERT INTO issue_writes(id,sync_source) VALUES(NEW.id,current_setting('mikka.linear_sync_source',true)); RETURN NEW; END $fn$`)
      await client.query('CREATE TRIGGER zz_record_issue_write AFTER UPDATE ON issues FOR EACH ROW EXECUTE FUNCTION record_issue_write()')
      for (const [id, tenant, name, color, created] of [[first, workspace.id, 'Bug', 'red', '2026-01-01'], [second, workspace.id, 'BUG', 'blue', '2026-01-02'],
        [historical, null, 'Unscoped', 'green', '2026-01-01'], [foreignTask, other.id, 'Bug', 'violet', '2026-01-01'],
        [privateLegacy, workspace.id, 'Private only', 'gray', '2026-01-01']]) {
        const content = document(name!, color!)
        if (id === privateLegacy) content.attrs.mikka.labels.push({ name: 'bug', color: 'green' })
        await client.query('INSERT INTO issues(id,"userId","workspaceId","ownershipState",title,content,status,priority,"createdAt") VALUES($1,$2,$3,CASE WHEN $3::uuid IS NULL THEN \'pending\' ELSE \'bound\' END,\'Task\',$4,\'todo\',\'normal\',$5)',
          [id, owner, tenant, JSON.stringify(content), created])
      }
      const historicalBefore = (await client.query('SELECT * FROM issues WHERE id=$1', [historical])).rows
      await client.query(sql)
      const rows = (await client.query('SELECT workspace_id,name,color FROM workspace_issue_labels ORDER BY workspace_id')).rows
      assert.deepEqual(rows.find(row => row.workspace_id === workspace.id), { workspace_id: workspace.id, name: 'Bug', color: 'red' })
      assert.deepEqual(rows.find(row => row.workspace_id === other.id), { workspace_id: other.id, name: 'Bug', color: 'violet' })
      assert.equal(rows.length, 2)
      assert.equal((await client.query('SELECT 1 FROM issue_label_refs WHERE issue_id=$1', [privateLegacy])).rowCount, 1)
      assert.deepEqual((await client.query("SELECT content#>'{attrs,mikka,labels}' labels FROM issues WHERE id=$1", [privateLegacy])).rows[0].labels,
        [{ name: 'Bug', color: 'red' }, { name: 'Private only', color: 'gray' }])
      assert.equal((await client.query('SELECT count(DISTINCT label_id)::int n FROM issue_label_refs WHERE issue_id=ANY($1::uuid[])', [[first, second]])).rows[0].n, 1)
      assert.deepEqual((await client.query('SELECT * FROM issues WHERE id=$1', [historical])).rows, historicalBefore)
      const backfilled = (await client.query(`SELECT DISTINCT sync_source FROM issue_writes WHERE id=ANY($1::uuid[])`, [[first, second, foreignTask]])).rows
      assert.deepEqual(backfilled, [{ sync_source: 'linear' }], 'the upgrade writes as a sync source so it queues no Linear sync')
      assert.equal((await client.query('SELECT 1 FROM issue_writes WHERE id=$1', [historical])).rowCount, 0)
      const snapshot = async () => ({ tasks: (await client.query('SELECT * FROM issues ORDER BY id')).rows,
        labels: (await client.query('SELECT * FROM workspace_issue_labels ORDER BY id')).rows, refs: (await client.query('SELECT * FROM issue_label_refs ORDER BY issue_id,label_id')).rows })
      const once = await snapshot()
      await client.query(sql)
      assert.deepEqual(await snapshot(), once)
      await client.query("UPDATE issues SET \"workspaceId\"=$2,\"ownershipState\"='bound' WHERE id=$1", [historical, workspace.id])
      const edited = await client.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,dueDate}','"2026-11-30"') WHERE id=$1 RETURNING content#>'{attrs,mikka,labels}' labels`, [historical])
      assert.deepEqual(edited.rows[0].labels, [{ name: 'Unscoped', color: 'green' }])
      await client.query(`UPDATE issues SET content=jsonb_set(jsonb_set(content,'{attrs,mikka,labelIds}','[]'),'{attrs,mikka,labels}','[]') WHERE "workspaceId"=$1`, [workspace.id])
      await client.query('DELETE FROM workspace_issue_labels WHERE workspace_id=$1', [workspace.id])
      await client.query(sql)
      assert.equal((await client.query('SELECT 1 FROM workspace_issue_labels WHERE workspace_id=$1', [workspace.id])).rowCount, 0, 'replay does not resurrect a deleted label')
    } finally {
      await client.query('SET search_path TO public')
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      client.release()
    }
  })
})
