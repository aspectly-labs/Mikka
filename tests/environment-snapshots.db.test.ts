import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { test } from 'node:test'
import { Pool, type PoolClient, type QueryResult } from 'pg'
import { dbUrl, seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { repositorySeed, eligibleConfiguration } from '../lib/project-resources/environment-snapshot-contract'
import { environmentConfiguration, portableEnvironmentDefinition, PORTABLE_ENVIRONMENT_BASE } from '../lib/project-resources/contracts'
import { templateModelsFixture } from './support/template-models'

test('prebuilt GitHub checkouts use the daemon cache identity and credential-bearing setup is never captured', () => {
  const key = 'v2/github.com/acme/test'
  assert.deepEqual(repositorySeed(key.toUpperCase()), {
    remote: 'https://github.com/acme/test.git',
    directory: '/home/user/.mikka/worker/repos/v2/' + createHash('sha256').update(key).digest('hex'),
  })
  assert.throws(() => repositorySeed('v2/github.com/acme/..'))
  assert.throws(() => repositorySeed('v2/example.invalid/acme/test'))
  const config = environmentConfiguration.parse({
    secretIds: [randomUUID()],
    setup: { approved: true, command: 'test -n "$SECRET"', copyFiles: [] },
  })
  assert.equal(eligibleConfiguration(config, [], { mode: 'inherit', repositoryKeys: [] }), false)
})

test('historical environment definitions preserve approved setup, variables and encrypted secret references', () => {
  const setup = { approved: true, command: 'npm ci', copyFiles: ['.npmrc'] }
  const variables = { BUILD_MODE: 'production', KEEP_EMPTY: '' }
  const secretIds = [randomUUID()]
  // Match the persisted definition from before baseImage was introduced.
  const historical = { runtime: 'cloud', setup, variables, secretIds }
  const parsed = environmentConfiguration.parse(JSON.parse(JSON.stringify(historical)))
  assert.equal(parsed.baseImage, undefined)
  assert.deepEqual(portableEnvironmentDefinition(parsed), { baseImage: PORTABLE_ENVIRONMENT_BASE, setup, variables, secretIds })
  assert.equal(eligibleConfiguration(parsed, [], { mode: 'inherit', repositoryKeys: [] }), false)
})

test(
  'environment snapshot selection requires the same installation, revision, template and worker, retains last good after failure, and rechecks permissions',
  { skip: !dbUrl },
  async (t) => {
    const fixture = new Pool({ connectionString: dbUrl })
    t.after(() => fixture.end())
    const old = {
      flags: process.env.MIKKA_FLAG_OVERRIDES,
      env: process.env.NODE_ENV,
      sha: process.env.MIKKA_CLOUD_WORKER_SHA,
      team: process.env.E2B_TEAM_ID,
      key: process.env.E2B_API_KEY,
    }
    process.env.NODE_ENV = 'test'
    process.env.E2B_TEAM_ID = 'snapshot-fixture-team'
    process.env.E2B_API_KEY = 'fixture-no-provider-requests'
    process.env.MIKKA_CLOUD_WORKER_SHA = 'a'.repeat(40)
    t.after(() => {
      for (const [key, value] of Object.entries({
        NODE_ENV: old.env,
        E2B_TEAM_ID: old.team,
        E2B_API_KEY: old.key,
        MIKKA_FLAG_OVERRIDES: old.flags,
        MIKKA_CLOUD_WORKER_SHA: old.sha,
      }))
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    })
    const { environmentSnapshotScope } = await import('../lib/secrets/e2b-runtime')
    const { saveEnvironment, saveWorkspaceRepositoryPolicy } = await import('../lib/project-resources/store')
    const { abandonEnvironmentSnapshotBuild, buildEnvironmentSnapshot, expireEnvironmentSnapshot } =
      await import('../lib/project-resources/environment-snapshot-build')
    const { buildSnapshotsOnSave, readyEnvironmentSnapshot, readEnvironmentSnapshot, requestEnvironmentSnapshot, snapshotConfiguration } =
      await import('../lib/project-resources/environment-snapshots')
    const owner = await seedUser(fixture, 'snapshot-owner'),
      peer = await seedUser(fixture, 'snapshot-peer')
    const ws = await seedWorkspace(fixture, owner, [
      { userId: owner, role: 'admin' },
      { userId: peer, role: 'member' },
    ])
    const { id: environmentId, revision } = await saveEnvironment(owner, {
      workspaceId: ws.id,
      name: 'snapshot',
      configuration: {},
    })
    const input = {
      workspaceId: ws.id,
      userId: owner,
      environmentId,
      revision,
      templateId: 'codex',
    }
    const readInput = {
      workspaceId: ws.id,
      environmentId,
      templateKind: 'codex',
    } as const
    const insert = async (state: string, provider: string | null) => {
      const id = randomUUID()
      await fixture.query(
        `INSERT INTO environment_snapshots(id,"workspaceId","environmentId",revision,"requestedBy","templateKind","templateId","workerSha",state,"providerId","providerScope")
      VALUES($1,$2,$3,1,$4,'codex','codex',$5,$6,$7,$8)`,
        [
          id,
          ws.id,
          environmentId,
          owner,
          process.env.MIKKA_CLOUD_WORKER_SHA,
          state,
          provider,
          environmentSnapshotScope(),
        ],
      )
      return id
    }
    const id = await insert('ready', 'fixture-good')
    process.env.MIKKA_FLAG_OVERRIDES = '{"mikka-environment-snapshots":false}'
    assert.equal(await readyEnvironmentSnapshot(input), null)
    assert.deepEqual(await readEnvironmentSnapshot(owner, readInput), {
      enabled: false,
      snapshot: null,
    })
    process.env.MIKKA_FLAG_OVERRIDES = '{"mikka-environment-snapshots":true}'
    const ready = { id, providerId: 'fixture-good' }
    assert.deepEqual(await readyEnvironmentSnapshot(input), ready)
    await t.test('snapshot reads and builds select one visible active Environment with its current repository policy', async t => {
      const { id: workspaceId } = await seedWorkspace(fixture, owner, [
        { userId: owner, role: 'admin' },
        { userId: peer, role: 'member' },
      ])
      await saveEnvironment(owner, { workspaceId, name: 'Shared', configuration: {} })
      const archived = await saveEnvironment(owner, { workspaceId, name: 'Archived', configuration: {}, archived: true })
      const key = 'v2/github.com/acme/mine'
      const mine = await saveEnvironment(peer, {
        workspaceId, scope: 'personal', name: 'Mine', configuration: { repositoryKeys: [key] },
      })
      // Older rows keep startup clones only in configuration.repositoryKeys.
      await fixture.query('UPDATE workspace_environments SET repositories=DEFAULT WHERE id=$1 AND "workspaceId"=$2', [mine.id, workspaceId])
      const target = { ...readInput, workspaceId, environmentId: mine.id }
      const unavailable = { code: 'projectEnvironmentUnavailable' }
      await assert.rejects(readEnvironmentSnapshot(owner, target), unavailable)
      for (const environmentId of [archived.id, readInput.environmentId, randomUUID(), mine.id.replaceAll('-', ''), 'invalid']) {
        await assert.rejects(snapshotConfiguration(peer, { ...target, environmentId }), unavailable)
        await buildSnapshotsOnSave(peer, workspaceId, environmentId)
      }
      assert.equal((await snapshotConfiguration(peer, target)).eligible, true)
      await saveWorkspaceRepositoryPolicy(owner, { workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
      assert.equal((await snapshotConfiguration(peer, target)).eligible, false)

      const { workspacePool, withWorkspaceConnection } = await import('../lib/workspace-db')
      const observe = (client: PoolClient) => t.mock.method(client, 'query')
      let queries!: ReturnType<typeof observe>
      workspacePool.once('acquire', client => { queries = observe(client) })
      await withWorkspaceConnection(async () => {
        assert.equal((await readEnvironmentSnapshot({ id: peer }, target)).snapshot, null)
        await assert.rejects(requestEnvironmentSnapshot(peer, target), unavailable)
        await buildSnapshotsOnSave(peer, workspaceId, mine.id)
      })
      queries.mock.restore()
      const reads = queries.mock.calls.filter(call => {
        const query = call.arguments[0] as string | { text: string }
        return /\bworkspace_(environments|repository_policies)\b/i.test(typeof query === 'string' ? query : query.text)
      })
      const results = await Promise.all(reads.map(call => call.result as unknown as Promise<QueryResult>))
      const counts = results.map(result => result.rowCount)
      const bytes = results.reduce((sum, result) => sum + Buffer.byteLength(JSON.stringify(result.rows)), 0)
      t.diagnostic(`Environment and policy rows per statement: ${counts.join(', ')} (${bytes} JSON bytes)`)
      // One read, a denied manual build, save planning and a fresh check for each template.
      assert.deepEqual(counts, [1, 1, 1, 1, 1])
      await saveWorkspaceRepositoryPolicy(owner, { workspaceId, revision: 1, mode: 'restricted', repositoryKeys: [key] })
      assert.equal((await snapshotConfiguration(peer, target)).eligible, true)
    })
    await t.test('Cloudflare preparation is scoped independently and needs the exact authenticated guest', async () => {
      const { beginCloudflareEnvironmentBuild, failCloudflareEnvironmentBuild, finishTaskEnvironmentPreparation } = await import('../lib/project-resources/cloudflare-environment-snapshot')
      const cloudInput = { ...readInput, provider: 'cloudflare' } as const
      const actor = { userId: owner, workspaceId: ws.id }
      const issueId = await seedIssue(fixture, owner, ws.id)
      const agentId = await seedAgent(fixture, owner)
      const runId = await seedRun(fixture, { userId: owner, workspaceId: ws.id, agentId, issueId, status: 'preparing' })
      const deviceId = randomUUID(), token = randomUUID()
      await fixture.query('INSERT INTO devices (id,"ownerId",name,kind) VALUES($1,$2,$3,$4)', [deviceId, owner, 'snapshot-fixture', 'cloud'])
      const environment = { id: environmentId, revision, runtime: 'cloud', baseImage: PORTABLE_ENVIRONMENT_BASE,
        setup: { approved: true, command: 'printf build > generated.txt', copyFiles: [] }, variables: { MODE: 'verify' }, secretIds: [] }
      const setEnvironment = (next: object) => fixture.query(`UPDATE agent_runs SET "deviceId"=$2,
        "deviceTokenId"=$3, "agentDefinition"=$4::jsonb WHERE id=$1`, [runId, deviceId, token, {
        taskCompute: { provider: 'cloudflare', size: 'standard-3' }, projectExecution: { environment: next },
      }])
      await setEnvironment({ ...environment, baseImage: 'debian:custom' })
      const operationId = randomUUID()
      await fixture.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","issueId","deviceId","snapshotId","sandboxId","operationId",state)
        VALUES($1,$2,$3,$4,$5,'cloudflare-task-v1','fixture-cloudflare-' || $6::uuid::text,$6::uuid,'running')`, [runId, ws.id, owner, issueId, deviceId, operationId])
      await assert.rejects(beginCloudflareEnvironmentBuild(fixture, actor, runId), /base image is unavailable/)
      await setEnvironment(environment)
      await beginCloudflareEnvironmentBuild(fixture, actor, runId)
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'building')
      assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.id, id)
      await failCloudflareEnvironmentBuild(fixture, actor, runId, operationId)
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'building')
      await fixture.query("UPDATE thread_machines SET state='error' WHERE \"runId\"=$1", [runId])
      await failCloudflareEnvironmentBuild(fixture, actor, runId, randomUUID())
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'building')
      await failCloudflareEnvironmentBuild(fixture, actor, runId, operationId)
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'failed')
      await fixture.query("UPDATE thread_machines SET state='running' WHERE \"runId\"=$1", [runId])
      await beginCloudflareEnvironmentBuild(fixture, actor, runId)
      await finishTaskEnvironmentPreparation(fixture, actor, runId, token, 'ready')
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'building')
      await fixture.query(`UPDATE agent_runs SET status='running',"worktreePath"='/workspace/worktrees/fixture' WHERE id=$1`, [runId])
      await finishTaskEnvironmentPreparation(fixture, actor, runId, randomUUID(), 'ready')
      assert.equal((await readEnvironmentSnapshot(owner, cloudInput)).snapshot?.state, 'building')
      await finishTaskEnvironmentPreparation(fixture, actor, runId, token, 'ready')
      const cloudReady = (await readEnvironmentSnapshot(owner, cloudInput)).snapshot
      assert.equal(cloudReady?.state, 'ready')
      await beginCloudflareEnvironmentBuild(fixture, actor, runId)
      assert.deepEqual((await readEnvironmentSnapshot(owner, cloudInput)).snapshot, cloudReady)
      assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.id, id)

      const { beginTaskEnvironmentPreparation, failE2BEnvironmentPreparation } = await import('../lib/project-resources/cloudflare-environment-snapshot')
      const e2bRun = await seedRun(fixture, { userId: owner, workspaceId: ws.id, agentId, issueId, status: 'preparing' })
      const leaseId = randomUUID()
      await fixture.query(`UPDATE agent_runs SET "deviceId"=$2,"deviceTokenId"=$3,"agentDefinition"=$4::jsonb WHERE id=$1`,
        [e2bRun, deviceId, token, { taskCompute: { provider: 'e2b', size: 'medium' }, projectExecution: { environment } }])
      await fixture.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","issueId","deviceId","snapshotId","sandboxId","operationId","workerLeaseId",state)
        VALUES($1,$2,$3,$4,$5,'codex','fixture-e2b-' || $6::uuid::text,$6::uuid,$7,'starting')`, [e2bRun, ws.id, owner, issueId, deviceId, randomUUID(), leaseId])
      const e2bInput = { ...readInput, provider: 'e2b' } as const
      process.env.MIKKA_FLAG_OVERRIDES = '{"mikka-environment-snapshots":false}'
      try {
        assert.equal((await readEnvironmentSnapshot(owner, e2bInput)).snapshot, null)
        assert.equal(await beginTaskEnvironmentPreparation(fixture, actor, e2bRun, 'cloudflare'), false)
        assert.equal(await beginTaskEnvironmentPreparation(fixture, actor, e2bRun, 'e2b'), true)
        assert.equal((await readEnvironmentSnapshot(owner, e2bInput)).snapshot?.state, 'building')
        await failE2BEnvironmentPreparation(fixture, actor, e2bRun, randomUUID())
        assert.equal((await readEnvironmentSnapshot(owner, e2bInput)).snapshot?.state, 'building')
        await failE2BEnvironmentPreparation(fixture, actor, e2bRun, leaseId)
        assert.equal((await readEnvironmentSnapshot(owner, e2bInput)).snapshot?.state, 'failed')
        assert.equal(await beginTaskEnvironmentPreparation(fixture, actor, e2bRun, 'e2b'), true)
        await fixture.query(`UPDATE agent_runs SET status='running',"worktreePath"='/home/user/.mikka/worker/worktrees/fixture' WHERE id=$1`, [e2bRun])
        await finishTaskEnvironmentPreparation(fixture, actor, e2bRun, token, 'ready')
        const e2bReady = (await readEnvironmentSnapshot(owner, e2bInput)).snapshot
        assert.equal(e2bReady?.state, 'ready')
        assert.equal(await beginTaskEnvironmentPreparation(fixture, actor, e2bRun, 'e2b'), false)
        assert.deepEqual((await readEnvironmentSnapshot(owner, e2bInput)).snapshot, e2bReady)
        assert.deepEqual((await readEnvironmentSnapshot(owner, cloudInput)).snapshot, cloudReady)
      } finally {
        process.env.MIKKA_FLAG_OVERRIDES = '{"mikka-environment-snapshots":true}'
      }
    })
    await fixture.query('UPDATE environment_snapshots SET "repositoryIds"=$2 WHERE id=$1', [id, { revoked: '123' }])
    assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.state, 'outdated')
    assert.equal(await readyEnvironmentSnapshot(input), null)
    await fixture.query('UPDATE environment_snapshots SET "repositoryIds"=$2 WHERE id=$1', [id, {}])
    const { withTaskWorkspace } = await import('../lib/task-workspace')
    assert.deepEqual(await withTaskWorkspace(owner, ws.id, () => readyEnvironmentSnapshot(input)), ready)
    assert.deepEqual(await readyEnvironmentSnapshot({ ...input, userId: peer }), ready)
    process.env.E2B_TEAM_ID = 'different-snapshot-install'
    assert.equal(await readyEnvironmentSnapshot(input), null)
    process.env.E2B_TEAM_ID = 'snapshot-fixture-team'
    for (const changed of [{ revision: 2 }, { templateId: 'claude' }])
      assert.equal(await readyEnvironmentSnapshot({ ...input, ...changed }), null)
    process.env.MIKKA_CLOUD_WORKER_SHA = 'b'.repeat(40)
    assert.equal(await readyEnvironmentSnapshot(input), null)
    process.env.MIKKA_CLOUD_WORKER_SHA = 'a'.repeat(40)
    await fixture.query(
      'INSERT INTO workspace_computer_policies ("workspaceId",cli_run_policy) VALUES($1,$2) ON CONFLICT ("workspaceId") DO UPDATE SET cli_run_policy=excluded.cli_run_policy',
      [ws.id, { networkAllow: ['example.org'] }],
    )
    assert.equal(await readyEnvironmentSnapshot(input), null)
    // Stored permission levels are not approvals (ADR 2026-11-27-1615) and do not withhold a snapshot.
    await fixture.query(
      'UPDATE workspace_computer_policies SET cli_run_policy=$2 WHERE "workspaceId"=$1',
      [ws.id, { permissions: { network: 'deny', install_dependency: 'deny' } }],
    )
    assert.deepEqual(await readyEnvironmentSnapshot(input), ready)
    await fixture.query('DELETE FROM workspace_computer_policies WHERE "workspaceId"=$1', [ws.id])
    // No E2B key is configured for this fixture. The real builder records its failure
    // without contacting the provider or replacing the last successful image.
    const attempt = await insert('building', null)
    delete process.env.E2B_API_KEY
    assert.equal(await readyEnvironmentSnapshot(input), null)
    assert.notEqual((await readEnvironmentSnapshot(owner, readInput)).snapshot?.state, 'ready')
    await buildEnvironmentSnapshot(attempt)
    process.env.E2B_API_KEY = 'fixture-no-provider-requests'
    const failed = (await readEnvironmentSnapshot(owner, readInput)).snapshot
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.logTail, 'configuration\ncreate')
    assert.deepEqual(await readyEnvironmentSnapshot(input), ready)
    const { cleanupOwnerEnvironmentSnapshots } = await import('../lib/project-resources/environment-snapshot-build')
    // Removing the builder from a surviving workspace preserves its shared image.
    await cleanupOwnerEnvironmentSnapshots(owner, [])
    assert.deepEqual(await readyEnvironmentSnapshot({ ...input, userId: peer }), ready)
    assert.equal(
      (await fixture.query('SELECT "requestedBy" FROM environment_snapshots WHERE id=$1', [id])).rows[0].requestedBy,
      null,
    )
    await fixture.query('UPDATE environment_snapshots SET "expiresAt"=now() WHERE id IN ($1,$2)', [id, attempt])
    assert.equal(await readyEnvironmentSnapshot(input), null)
    await expireEnvironmentSnapshot(attempt)
    assert.equal((await fixture.query('SELECT id FROM environment_snapshots WHERE id=$1', [attempt])).rowCount, 0)

    const templates = Object.fromEntries(['desktop', 'claude', 'codex'].map(kind => [
      kind, { templateId: `fixture-${kind}`, baseTemplate: kind, preinstalled: true, models: [] },
    ]))
    const catalogue = {
      version: 1,
      workerSha: process.env.MIKKA_CLOUD_WORKER_SHA,
      templates,
      machineVariants: [
        ...Object.entries(templates).map(([kind, { templateId }]) => ({
          kind, templateId, size: 'medium', cpuCount: 2, memoryMB: 8192,
        })),
        { kind: 'codex', templateId: 'fixture-codex-small', size: 'small', cpuCount: 1, memoryMB: 4096 },
      ],
    }
    const sizedEnv = {
      MIKKA_EDITION: 'cloud',
      E2B_BYO_COMPUTER_TEMPLATE: templates.desktop.templateId,
      E2B_CLAUDE_TEMPLATE: templates.claude.templateId,
      E2B_CODEX_TEMPLATE: templates.codex.templateId,
      MIKKA_CLOUD_TEMPLATE_MODELS: JSON.stringify(catalogue),
    }
    const previous = Object.fromEntries(Object.keys(sizedEnv).map(key => [key, process.env[key]]))
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    Object.assign(process.env, sizedEnv)
    const changeTier = (revision: number, e2bMachineSize?: 'small' | null) =>
      saveEnvironment(owner, {
        id: environmentId, workspaceId: ws.id, name: 'snapshot', revision,
        configuration: e2bMachineSize === undefined ? {} : { e2bMachineSize },
      })
    const selected = await changeTier(revision, 'small')
    const preserved = await changeTier(selected.revision)
    const addSizedReceipt = async (templateId: string, state: 'building' | 'ready', providerId: string | null) => {
      const snapshotId = randomUUID()
      await fixture.query(
        `INSERT INTO environment_snapshots
          (id,"workspaceId","environmentId",revision,"requestedBy","providerScope","templateKind","templateId","workerSha",state,"providerId")
          VALUES($1,$2,$3,$4,$5,$6,'codex',$7,$8,$9,$10)`,
        [snapshotId, ws.id, environmentId, preserved.revision, owner, environmentSnapshotScope(),
          templateId, catalogue.workerSha, state, providerId],
      )
      return snapshotId
    }
    const mediumBuild = await addSizedReceipt('fixture-codex', 'building', null)
    await buildEnvironmentSnapshot(mediumBuild)
    assert.equal((await fixture.query('SELECT state FROM environment_snapshots WHERE id=$1', [mediumBuild])).rows[0].state, 'outdated')
    await addSizedReceipt('fixture-codex', 'ready', 'unexpected-medium-image')
    const sized = await addSizedReceipt('fixture-codex-small', 'ready', 'fixture-small-image')
    const sizedInput = { ...input, revision: preserved.revision, templateId: 'fixture-codex-small' }
    assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.id, sized)
    assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.state, 'ready')
    assert.deepEqual(await readyEnvironmentSnapshot(sizedInput), { id: sized, providerId: 'fixture-small-image' })
    assert.equal(await readyEnvironmentSnapshot({ ...sizedInput, templateId: 'fixture-codex' }), null)
    const waiting = await addSizedReceipt('fixture-codex-small', 'building', null)
    const held = await fixture.connect()
    try {
      await held.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [
        JSON.stringify(['environment-build-slot', environmentSnapshotScope(), ws.id]),
      ])
      const deferred = await buildEnvironmentSnapshot(waiting)
      assert.ok(deferred && typeof deferred === 'object' && 'retryAt' in deferred)
    } finally {
      held.release(true)
    }
    assert.match((await abandonEnvironmentSnapshotBuild(waiting)) ?? '', /^\d{4}-/)
    assert.deepEqual((await fixture.query('SELECT state,"logTail" FROM environment_snapshots WHERE id=$1', [waiting])).rows[0],
      { state: 'failed', logTail: 'queue' })
    const cleared = await changeTier(preserved.revision, null)
    assert.equal((await readEnvironmentSnapshot(owner, readInput)).snapshot?.state, 'outdated')
    assert.equal(await readyEnvironmentSnapshot({ ...sizedInput, revision: cleared.revision }), null)

  },
)

test(
  'account deletion keeps receipts on provider failure, drains only removed environments, and fences new builds',
  { skip: !dbUrl },
  async (t) => {
    const db = new Pool({ connectionString: dbUrl })
    t.after(() => db.end())
    const { cleanupOwnerEnvironmentSnapshots } = await import('../lib/project-resources/environment-snapshot-build')
    const owner = randomUUID(),
      peer = randomUUID(),
      source = randomUUID()
    const insert = (user: string) =>
      db.query(
        `INSERT INTO environment_snapshots
    (id,"workspaceId","environmentId",revision,"requestedBy","templateKind","templateId","workerSha",state,"allocationAttempted","providerScope")
    VALUES($1,$2,$3,1,$4,'codex','codex','test','failed',true,'install-fixture')`,
        [randomUUID(), randomUUID(), randomUUID(), user],
      )
    await insert(owner)
    await insert(peer)
    await db.query('INSERT INTO account_deletion_guards ("subjectId","jobId") VALUES($1,$2)', [owner, randomUUID()])
    await assert.rejects(insert(owner), { code: '55000' })
    const killed: string[] = []
    const provider = {
      async findSandbox(user: string) {
        assert.equal(user, 'install-fixture')
        return source
      },
      async listSnapshots(id: string, user: string) {
        assert.equal(user, 'install-fixture')
        assert.equal(id, source)
        return [{ snapshotId: 'image', names: [] }]
      },
      async deleteSnapshot(id: string, user: string) {
        assert.equal(id, 'image')
        assert.equal(user, 'install-fixture')
        return true
      },
      async kill(id: string, user: string) {
        assert.equal(user, 'install-fixture')
        killed.push(id)
      },
    }
    await assert.rejects(
      cleanupOwnerEnvironmentSnapshots(owner, [], {
        ...provider,
        async deleteSnapshot() {
          throw Error('retry')
        },
      }),
      /retry/,
    )
    const count = async (user: string) =>
      (await db.query('SELECT id FROM environment_snapshots WHERE "requestedBy"=$1', [user])).rowCount
    assert.equal(await count(owner), 1)
    await cleanupOwnerEnvironmentSnapshots(owner, [], provider)
    assert.equal(await count(owner), 0)
    assert.equal(await count(peer), 1)
    assert.deepEqual(killed, [source])
  },
)

test(
  'locked E2B SDK builds a filesystem-only additive image, creates independent tasks, and kills unsuccessful builders',
  { skip: !dbUrl },
  async (t) => {
    const { Sandbox } = await import('e2b')
    const { applicationEnvironment } = await import('@mikka/cloudflare-api-ingress/environment')
    const { LOCAL_E2B_KEY } = await import('./fakes/e2b.mjs')
    const { startExternalServices } = await import('./fakes/external-services.mjs')
    const catalogue = templateModelsFixture(['gpt-5'], { hostedSizes: true })
    t.after(() => catalogue.restore())
    const sha = catalogue.sha,
      commit = 'c'.repeat(40),
      templateId = catalogue.templates.codex.templateId
    const services = await startExternalServices({
      e2b: {
        templates: Object.values(catalogue.templates).map(row => row.templateId),
        initialFiles: { '/opt/mikka/worker-source-sha': sha },
        commands(command: string) {
          if (command === 'prepare-dependencies') return { files: { '/fixture/dependency': 'prepared' } }
          return { exitCode: 0 }
        },
      },
    })
    t.after(() => services.close())
    const projected = applicationEnvironment({ E2B_API_KEY: LOCAL_E2B_KEY, E2B_TEAM_ID: 'sdk-team', PUBLIC_ORIGIN: 'http://localhost' }) as Record<string,string>
    assert.equal(projected.E2B_API_KEY, LOCAL_E2B_KEY)
    assert.equal(projected.E2B_TEAM_ID, 'sdk-team')
    const env = {
      NODE_ENV: 'test',
      MIKKA_EDITION: 'cloud',
      E2B_API_KEY: projected.E2B_API_KEY,
      E2B_TEAM_ID: projected.E2B_TEAM_ID,
      E2B_API_URL: services.e2bOptions.apiUrl,
      E2B_SANDBOX_URL: services.e2bOptions.sandboxUrl,
      E2B_HTTP_VERSION: '1.1',
      HTTPS_PROXY: '',
      https_proxy: '',
      MIKKA_CLOUD_WORKER_SOURCE_COMMIT: commit,
      MIKKA_FLAG_OVERRIDES: '{"mikka-environment-snapshots":true}',
    }
    const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
    Object.assign(process.env, env)
    t.after(() => {
      for (const [key, value] of Object.entries(original))
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    })
    const db = new Pool({ connectionString: dbUrl })
    t.after(() => db.end())
    const user = await seedUser(db, 'environment-image-sdk'),
      ws = await seedWorkspace(db, user, [{ userId: user, role: 'admin' }])
    const { buildEnvironmentSnapshot } = await import('../lib/project-resources/environment-snapshot-build')
    const { saveEnvironment } = await import('../lib/project-resources/store')
    const { environmentSnapshotScope } = await import('../lib/secrets/e2b-runtime')
    const key = 'v2/github.com/fixture/project'
    const { id: environmentId, revision } = await saveEnvironment(user, {
      workspaceId: ws.id,
      name: 'SDK build',
      repositories: [{ key }],
      configuration: {
        setup: { approved: true, command: 'prepare-dependencies', copyFiles: [] },
        variables: { BUILD_LABEL: 'sdk' },
      },
    })
    const { enqueueEnvironmentBuild, reserveEnvironmentBuild } = await import('../lib/project-resources/environment-snapshots')
    const seed = { workspaceId:ws.id,environmentId,revision,userId:user,templateId,templateKind:'codex' as const,workerSha:sha }
    const first = await Promise.all([reserveEnvironmentBuild(seed,'manual'),reserveEnvironmentBuild(seed,'save')])
    assert.equal(first[0].id,first[1].id)
    const scheduled: string[] = []
    await Promise.all(first.map(({ id }) => enqueueEnvironmentBuild(id, async (buildId) => {
      scheduled.push(buildId)
    })))
    assert.deepEqual(scheduled, [first[0].id])
    const audit = await db.query("SELECT detail FROM workspace_resource_events WHERE kind='environment.snapshot_build_requested' AND \"resourceId\"=$1", [environmentId])
    assert.equal(audit.rowCount,1)
    assert.equal(audit.rows[0].detail.funding,'mikka_platform')
    const build = async (id:string) => {
      await buildEnvironmentSnapshot(id, async (actor, repository) => {
        assert.equal(actor, user)
        assert.equal(repository, key)
        return { token: 'fixture-read-only', repository: { id: '42' } }
      })
      return (
        await db.query('SELECT state,"providerId","sandboxId","logTail" FROM environment_snapshots WHERE id=$1', [id])
      ).rows[0]
    }
    const ready = await build(first[0].id)
    assert.deepEqual(await reserveEnvironmentBuild(seed,'manual'), {id:first[0].id,enqueue:false})
    assert.equal(ready.state, 'ready', ready.logTail)
    assert.equal(services.e2b.sandboxes.get(ready.sandboxId).state, 'killed')
    const task = await Sandbox.create(ready.providerId, services.e2bOptions)
    const second = await Sandbox.create(ready.providerId, services.e2bOptions)
    assert.notEqual(task.sandboxId, second.sandboxId)
    assert.equal(await task.files.read('/fixture/dependency'), 'prepared')
    await task.files.write('/fixture/dependency', 'task-one')
    assert.equal(await second.files.read('/fixture/dependency'), 'prepared')
    await Promise.all([task.kill(), second.kill()])
    services.e2b.state.filesystemSnapshotsEnabled = false
    const retry = randomUUID()
    await db.query(`INSERT INTO environment_snapshots(id,"workspaceId","environmentId",revision,"requestedBy","providerScope","templateKind","templateId","workerSha",state)
       VALUES($1,$2,$3,$4,$5,$6,'codex',$7,$8,'building')`,[retry,ws.id,environmentId,revision,user,environmentSnapshotScope(),templateId,sha])
    const failed = await build(retry)
    assert.equal(failed.state, 'failed')
    assert.match(failed.logTail, /snapshot/)
    assert.equal(services.e2b.sandboxes.get(failed.sandboxId).state, 'killed')
    const bootstraps = services.e2b.requests.filter(item => String(item.body?.process?.args?.at(-1) ?? '').includes('MIKKA_OFFICIAL_INSTANCE_BOOTSTRAP'))
    assert.equal(bootstraps.length, 0, 'the verified additive image is never re-bootstrapped')
    const creates = services.e2b.requests.filter(item => item.method === 'POST' && item.path.endsWith('/v2/sandboxes'))
    assert.equal(creates.length,4)
    assert.doesNotMatch(JSON.stringify(creates.map(item => item.body)), /mikka-local-e2b|E2B_API_KEY|E2B_TEAM_ID|sdk-team/)
    const captures = services.e2b.requests.filter((item) => item.path.endsWith('/snapshots') && item.method === 'POST')
    assert.deepEqual(
      captures.map((item) => item.body.memory),
      [false, false],
    )
    const setups = services.e2b.requests.filter((item) => item.body?.process?.args?.at(-1) === 'prepare-dependencies')
    assert.equal(setups.length, 2)
    assert.doesNotMatch(
      JSON.stringify(setups),
      /Authorization: Basic|GIT_CONFIG_VALUE_0|fixture-read-only|mikka-local-e2b/,
    )
  },
)
