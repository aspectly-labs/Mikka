import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { measured } from './helpers/read-metrics'
import { activityFixtureSession, withActivitySession } from './fixtures/activity-runtime.mjs'
import { dbUrl, seedAgent, seedBot, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('saveArtifactVersion enforces owner/tenant ACL, editability, optimistic concurrency, and immutable history against PostgreSQL', { skip: !dbUrl }, async t => {
  const [{ pool }, { workspacePool }, actions, store, { runArtifactSubmissions }, { tokenWorkspace }] = await Promise.all([
    import('../lib/db'),
    import('../lib/workspace-db'),
    import('../app/actions/artifacts'),
    import('../lib/artifacts/store'),
    import('../lib/artifacts/run-submissions'),
    import('../lib/tokens/principal'),
  ])
  pool.options.max = 1
  workspacePool.options.max = 1
  const users: string[] = []
  const workspaces: string[] = []
  const issueIds: string[] = []
  t.after(async () => {
    try {
      await pool.query('DELETE FROM factory_acceptance_artifacts WHERE "artifactId" IN (SELECT id FROM artifacts WHERE "userId"=ANY($1::text[]))', [users])
      await pool.query('DELETE FROM factory_tasks WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM coordinator_events WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM artifacts WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM issues WHERE id=ANY($1::uuid[])', [issueIds])
      await pool.query('DELETE FROM agents WHERE "userId"=ANY($1::text[])', [users])
      await pool.query('DELETE FROM bots WHERE "ownerId"=ANY($1::text[])', [users])
      await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [workspaces])
      await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users])
    } finally {
      await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
      await Promise.all([pool.end(), workspacePool.end()])
    }
  })

  const owner = await seedUser(pool, 'artifact-edit-owner')
  const member = await seedUser(pool, 'artifact-edit-member')
  const outsider = await seedUser(pool, 'artifact-edit-outsider')
  users.push(owner, member, outsider)

  const workspace = await seedWorkspace(pool, owner, [
    { userId: owner, role: 'admin' },
    { userId: member, role: 'member' },
  ])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  workspaces.push(workspace.id, other.id)

  const botId = await seedBot(pool, workspace.id, owner, 'Design QA')
  const agentId = await seedAgent(pool, owner, 'codex')
  const runId = await seedRun(pool, { userId: owner, agentId, botId, status: 'succeeded' })

  const as = <T>(userId: string, work: () => Promise<T>, workspaceId = workspace.id) =>
    withActivitySession(userId, work, workspaceId)

  const seedArtifact = async (opts: {
    kind?: 'markdown' | 'html'
    engine?: 'native' | 'open_artifact'
    userId?: string
    workspaceId?: string
    runId?: string | null
    content?: string
    authorName?: string
  } = {}) => {
    const id = randomUUID()
    const kind = opts.kind ?? 'markdown'
    const engine = opts.engine ?? 'native'
    const userId = opts.userId ?? owner
    const wsId = opts.workspaceId ?? workspace.id
    const content = opts.content ?? (kind === 'html' ? '<main>HTML Artifact</main>' : '# Plan\n\n- Step 1\n')
    const authorName = opts.authorName ?? 'Codex'
    await pool.query(
      'INSERT INTO artifacts (id,"userId","workspaceId",kind,engine,"externalId","artifactType",title,"runId","latestVersion") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)',
      [id, userId, wsId, kind, engine, engine === 'open_artifact' ? `oa_${id}` : null, engine === 'open_artifact' ? 'docs' : kind, 'Scoped doc', opts.runId ?? null],
    )
    if (engine === 'native') await pool.query(
      'INSERT INTO artifact_versions (id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES ($1,$2,1,$3,$4,$5,$6,$7)',
      [randomUUID(), id, `${userId}/${id}/v1.md`, content, createHash('sha256').update(content).digest('hex'), Buffer.byteLength(content), authorName],
    )
    return { id, content }
  }

  const md = await seedArtifact({ runId, authorName: 'Design QA', content: '# Plan\n\n' + 'Draft paragraph.\n'.repeat(1000) })
  const html = await seedArtifact({ kind: 'html' })
  const openDoc = await seedArtifact({ kind: 'markdown', engine: 'open_artifact' })
  const acceptance = await seedArtifact({ kind: 'markdown', runId })
  const foreign = await seedArtifact({ kind: 'markdown', userId: outsider, workspaceId: other.id })
  const acceptanceIssueId = randomUUID()
  const factoryTaskId = randomUUID()
  const factoryCandidateId = randomUUID()
  const factoryAttemptId = randomUUID()
  const factoryEventId = randomUUID()
  const recording = { captureId: randomUUID(), kind: 'video', title: 'Review' }
  issueIds.push(acceptanceIssueId)
  await pool.query(
    'INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,scope) VALUES ($1,$2,$3,\'Acceptance task\',\'{"type":"doc"}\',\'todo\',\'normal\',\'personal\')',
    [acceptanceIssueId, owner, workspace.id],
  )
  await pool.query(
    'INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey","issueId",payload) VALUES ($1,$2,$3,\'user_message\',$4,$5,\'{"text":"Fixture"}\')',
    [factoryEventId, owner, botId, randomUUID(), acceptanceIssueId],
  )
  // `factory_tasks_attempt_fk` is DEFERRABLE INITIALLY DEFERRED against `factory_attempts`,
  // so insert task, candidate, attempt, and acceptance link in one transaction.
  const fixtureClient = await pool.connect()
  try {
    await fixtureClient.query('BEGIN')
    await fixtureClient.query(
      'INSERT INTO factory_tasks (id,"userId","workspaceId","botId","issueId","sourceEventId",route,stage,status,revision,"attemptId",reason) VALUES ($1,$2,$3,$4,$5,$6,$7,\'publish\',\'passed\',1,$8,\'Fixture\')',
      [factoryTaskId, owner, workspace.id, botId, acceptanceIssueId, factoryEventId, { issueId: acceptanceIssueId, sourceEventId: factoryEventId, eventId: factoryEventId, rationale: 'Fixture', missingInformation: [], missingPermissions: [], needsSpec: false }, factoryAttemptId],
    )
    await fixtureClient.query(
      'INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId") VALUES ($1,$2,$3,\'fixture/repo\',\'test\',\'fixture\',$4)',
      [factoryCandidateId, factoryTaskId, 'a'.repeat(40), runId],
    )
    await fixtureClient.query(
      'INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId","runId","sessionId",reason,"finishedAt") VALUES ($1,$2,\'publish\',1,1,\'passed\',$3,$4,$5,\'Fixture\',now())',
      [factoryAttemptId, factoryTaskId, factoryCandidateId, runId, `artifact-edit-fixture:${randomUUID()}`],
    )
    await fixtureClient.query(
      'UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1',
      [factoryTaskId, factoryCandidateId],
    )
    await fixtureClient.query(
      'INSERT INTO factory_acceptance_artifacts ("taskId","artifactId","candidateId","runId",sha256,media) VALUES ($1,$2,$3,$4,$5,$6)',
      [factoryTaskId, acceptance.id, factoryCandidateId, runId, createHash('sha256').update(acceptance.content).digest('hex'),
        JSON.stringify([recording, { captureId: 'invalid', kind: 'image' }])],
    )
    await fixtureClient.query('COMMIT')
  } catch (error) {
    await fixtureClient.query('ROLLBACK')
    throw error
  } finally {
    fixtureClient.release()
  }

  await t.test('owner edits a run-created Markdown artifact into immutable v2 while preserving v1 and run provenance', async () => {
    const edited = '# Plan\n\n- Step 1\n- Step 2 (human edit)\n'
    const saved = await as(owner, () => actions.saveArtifactVersion(md.id, {
      title: 'Updated Plan',
      content: edited,
      expectedVersion: 1,
    }))
    assert.ok(!('error' in saved), JSON.stringify(saved))
    assert.equal(saved.artifactId, md.id)
    assert.equal(saved.version, 2)
    assert.equal(saved.title, 'Updated Plan')
    assert.equal(saved.kind, 'markdown')
    assert.equal(saved.authorName, 'Synthetic')
    assert.equal(saved.authorHarness, null)
    assert.deepEqual(saved.artifact?.live, { ownerId: owner, workspaceId: workspace.id })
    assert.equal(saved.artifact?.latestVersion, 2)
    assert.equal(saved.artifact?.versions.length, 2)
    assert.equal(saved.artifact?.versions[0].authorName, 'Codex')
    assert.equal(saved.artifact?.versions[0].authorHarness, 'codex')
    assert.equal(saved.artifact?.versions[1].authorName, 'Synthetic')
    assert.equal(saved.artifact?.versions[1].createdAt, saved.createdAt)
    assert.equal(saved.artifact?.versions[1].authorHarness, null)
    assert.equal(saved.artifact?.versions[1].authorColor, null)
    assert.equal(saved.artifact?.versions[1].authorShape, null)

    const v1 = await as(owner, () => actions.getArtifactText(md.id, 1))
    const v2 = await as(owner, () => actions.getArtifactText(md.id, 2))
    assert.equal(v1, md.content)
    assert.equal(v2, edited)

    // Human edits must not be attributed as agent run submissions.
    const submissions = await runArtifactSubmissions(pool, owner, [runId])
    const mdSubmission = submissions.find(row => row.id === md.id)
    assert.equal(mdSubmission?.latestVersion, 1)
  })

  await t.test('optimistic concurrency blocks stale writes with artifactVersionConflict and allows fresh writes', async () => {
    const stale = await as(owner, () => actions.saveArtifactVersion(md.id, {
      content: '# Stale overwrite',
      expectedVersion: 1,
    }))
    assert.deepEqual(stale, { error: 'artifactVersionConflict', params: { currentVersion: 2 } })

    const next = await as(owner, () => {
      activityFixtureSession().user.name = ''
      return actions.saveArtifactVersion(md.id, { content: '# Plan v3\n\nFinalized.', expectedVersion: 2 })
    })
    assert.ok(!('error' in next), JSON.stringify(next))
    assert.equal(next.version, 3)
    assert.equal(next.title, 'Updated Plan', 'omitted title retains existing title')
    assert.equal(next.authorName, `${owner}@example.invalid`)
  })

  await t.test('owner reads the header and ordered history in one snapshot without loading the bodies', async () => {
    let snapshots = 0
    const read = await measured(() => store.readArtifact({ id: owner, [tokenWorkspace]: workspace.id }, md.id), sql => {
      if (/\b(artifacts|artifact_versions)\b/i.test(sql)) snapshots++
    })
    assert.equal(read.value?.latestVersion, 3)
    assert.deepEqual(read.value?.versions.map(v => v.version), [1, 2, 3])
    assert.equal(read.value?.botId, botId)
    assert.equal(read.value?.shared, false)
    assert.equal(snapshots, 1, 'no intervening save between the header and history')
    assert.ok(read.statements <= 4, 'workspace access, artifact, run author and workspace bot visuals')
    assert.ok(read.resultBytes < Buffer.byteLength(md.content), 'even the first body exceeds the metadata budget')
  })

  await t.test('a shared report retains its history and omits all owner-only metadata', async () => {
    const link = await store.createShare(owner, acceptance.id, 'link')
    assert.ok(link)
    const report = await store.readArtifact(owner, acceptance.id)
    assert.equal(report?.shared, true)
    assert.equal(report?.acceptanceTaskId, factoryTaskId)
    assert.deepEqual(report?.media, [recording])
    const shared = await store.sharedArtifact(link.token)
    assert.ok(shared)
    assert.deepEqual(shared.versions, report?.versions)
    assert.equal(shared.content, acceptance.content)
    for (const key of ['userId', 'workspaceId', 'botId', 'shared', 'acceptanceTaskId', 'media', 'issueKey']) {
      assert.equal(key in shared, false, key)
    }
  })

  await t.test('unauthorized users, wrong workspaces, and non-editable artifacts fail closed without mutating DB', async () => {
    const unsigned = await actions.saveArtifactVersion(md.id, { content: '# Anon' })
    assert.deepEqual(unsigned, { error: 'authRequired', params: undefined })

    for (const userId of [member, outsider]) {
      const denied = await as(userId, () => actions.saveArtifactVersion(md.id, { content: '# Hijack' }), userId === outsider ? other.id : workspace.id)
      assert.equal('error' in denied && denied.error, 'artifactNotFound')
    }

    const crossTenant = await as(owner, () => actions.saveArtifactVersion(foreign.id, { content: '# Cross' }))
    assert.equal('error' in crossTenant && crossTenant.error, 'artifactNotFound')

    const wrongTokenWorkspace = await store.saveArtifactVersion(
      { id: owner, authorName: 'Owner', [tokenWorkspace]: other.id },
      md.id,
      { content: '# Wrong workspace' },
    )
    assert.equal('error' in wrongTokenWorkspace && wrongTokenWorkspace.error, 'not_found')

    for (const blocked of [html.id, openDoc.id, acceptance.id]) {
      const result = await as(owner, () => actions.saveArtifactVersion(blocked, { content: '# Blocked edit' }))
      assert.deepEqual(result, { error: 'artifactNotEditable', params: undefined }, `expected artifactNotEditable for ${blocked}`)
    }

    assert.deepEqual((await store.readArtifact(owner, openDoc.id))?.versions, [], 'hosted documents have no native versions')
    const counts = await pool.query<{ id: string; count: number }>(
      'SELECT "artifactId" AS id, count(*)::int AS count FROM artifact_versions WHERE "artifactId"=ANY($1::uuid[]) GROUP BY "artifactId"',
      [[html.id, acceptance.id, foreign.id]],
    )
    for (const row of counts.rows) {
      assert.equal(row.count, 1, `non-editable or foreign artifact ${row.id} must still have 1 version`)
    }
  })
})
