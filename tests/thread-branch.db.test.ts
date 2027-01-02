import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { deviceForemanCommand } from '@mikka/protocol/device'
import { deviceForemanJob } from '@mikka/protocol/eve-foreman'
import { factoryThreadStart } from '../lib/threads/foreman-input'
import type { ThreadTimelineEntry } from '../lib/threads/thread-context'
import { dbUrl, seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { seedForemanTurn } from './support/seed-foreman-turn'
import { startGitHubAccessHttp } from './fakes/github-access-http.mjs'

function timelineEntry(overrides: Partial<ThreadTimelineEntry> & { role: ThreadTimelineEntry['role']; text: string }): ThreadTimelineEntry {
  return {
    id: randomUUID(),
    source: overrides.role === 'user' ? 'foreman_message' : 'foreman_response',
    createdAt: new Date(),
    attemptId: randomUUID(),
    runId: null,
    messageId: null,
    ...overrides,
  }
}

// Stub Eve driver and GitHub OAuth token lookup BEFORE importing route/branch modules; real lib/github/user-access.ts runs against loopback startGitHubAccessHttp.
const driverCalls: Array<{ threadId: string; attemptId: string }> = []
mock.module(new URL('../lib/eve/foreman/driver.ts', import.meta.url).href, {
  namedExports: {
    async driveThreadForeman(input: { threadId: string; attemptId: string }) {
      driverCalls.push({ threadId: input.threadId, attemptId: input.attemptId })
    },
  },
})
mock.module(new URL('../lib/github/connection.ts', import.meta.url).href, {
  namedExports: {
    githubConnectionToken: async (userId: string) => ({
      token: `fixture-token-${userId}`,
      githubAccountId: '42',
      expiresAt: null,
    }),
  },
})
const server = await import('../lib/server-runtime/server')
mock.module(new URL('../lib/server-runtime/server.ts', import.meta.url).href, {
  namedExports: { ...server, after: () => {} },
})

test('formatBranchTranscript bounds output <= 64_000 chars and factoryThreadStart rejects client-supplied branchContext', async () => {
  const { formatBranchTranscript } = await import('../lib/threads/branch')
  const formatted = formatBranchTranscript([
    timelineEntry({ role: 'user', text: 'First question' }),
    timelineEntry({ role: 'assistant', text: 'First answer' }),
    timelineEntry({ role: 'system', text: 'Worker check passed' }),
  ], false)
  assert.equal(formatted, 'User: First question\n\nAssistant: First answer\n\nSystem: Worker check passed')

  const prefixed = formatBranchTranscript([timelineEntry({ role: 'user', text: 'Recent turn' })], true)
  assert.ok(prefixed.startsWith('[Earlier conversation omitted]\n\n'))
  assert.ok(prefixed.includes('User: Recent turn'))

  // A single oversized entry with trailing surrogate pairs must still stay <= 64_000 UTF-16 code units without lone surrogates.
  const huge = '😀'.repeat(35_000)
  const bounded = formatBranchTranscript([timelineEntry({ role: 'assistant', text: huge })], false)
  assert.ok(bounded.length <= 64_000)
  assert.ok(bounded.endsWith('\n[Truncated]'))
  assert.equal(bounded.isWellFormed(), true)

  const rejected = factoryThreadStart.safeParse({
    expectedOwnerId: 'owner-1',
    expectedWorkspaceId: randomUUID(),
    requestId: randomUUID(),
    botId: randomUUID(),
    environmentId: randomUUID(),
    message: 'Branch from here',
    branchContext: {
      sourceThreadId: randomUUID(),
      anchor: { kind: 'foreman_turn', attemptId: randomUUID() },
      transcript: 'User: spoofed',
      truncated: false,
      entryCount: 1,
    },
  })
  assert.equal(rejected.success, false)
})

test('POST /api/threads/[runId]/branch inherits context, enforces auth/idempotency, allows execution, clears on turn 2+, and preserves device relay', { skip: !dbUrl }, async t => {
  const origin = 'http://127.0.0.1:3198'
  const fixtureEnv = {
    MIKKA_EDITION: 'community',
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIKKA_LITELLM_URL: 'http://127.0.0.1:11438/v1',
    MIKKA_LITELLM_MASTER_KEY: 'test-only',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
    GITHUB_APP_ID: '4840908',
  }
  const previousEnv = Object.keys(fixtureEnv).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, fixtureEnv)
  const realFetch = globalThis.fetch
  const commitSha = '1'.repeat(40)
  const treeSha = '2'.repeat(40)
  const blobSha = '3'.repeat(40)
  const githubHttp = await startGitHubAccessHttp({
    getUser: () => ({ id: 42, login: 'branch-tester' }),
    getRepositories: () => [
      { id: 101, full_name: 'acme/alpha', private: true },
      { id: 102, full_name: 'acme/beta', private: true },
    ],
    onRequest: (url) => {
      if (url.pathname === '/repositories/101/commits/main') {
        return new Response(JSON.stringify({ sha: commitSha, commit: { tree: { sha: treeSha } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === `/repositories/101/git/trees/${treeSha}`) {
        return new Response(JSON.stringify({
          sha: treeSha,
          truncated: false,
          tree: [{ path: 'src/index.ts', type: 'blob', mode: '100644', sha: blobSha, size: 120 }],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
    },
  })
  globalThis.fetch = githubHttp.routeFetch(realFetch) as typeof fetch
  t.after(async () => {
    globalThis.fetch = realFetch
    await githubHttp.close()
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const { pool: app } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { POST: branchRoute } = await import('../app/api/threads/[runId]/branch/route')
  const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
  const { auth } = await import('../lib/auth')
  const { createWorkspaceSecret } = await import('../lib/secrets/store')
  const { createThread } = await import('../lib/threads/store')
  const { factoryThreadTurns } = await import('../lib/db/schema')
  const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
  const { readForemanTurn, bindForemanSession, finishForemanTurn } = await import('../lib/threads/foreman-runtime')
  const { replyFactoryThread } = await import('../lib/threads/foreman-intake')
  const { readFactoryInput } = await import('../lib/factory/worker-input')
  const { changeOrder } = await import('../lib/model-order')
  const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
  const { updateWorkspaceWorker } = await import('../lib/factory/worker-service')

  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const users: string[] = []
  t.after(async () => {
    try {
      await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" IN (SELECT "workspaceId" FROM bots WHERE "ownerId"=ANY($1))', [users])
      await cleanLocalRunFixture(pool, users)
    } finally {
      await Promise.all([pool.end(), app.end(), workspacePool.end()])
    }
  })

  const { person, addKey } = await localRunFixture(pool, users, 'thread-branch')
  const owner = await person('owner')
  const outsiderId = await seedUser(pool, 'branch-outsider')
  users.push(outsiderId)
  const otherWorkspace = await seedWorkspace(pool, owner.id, [{ userId: owner.id, role: 'admin' }])
  const { workspaceId, botId, deviceId } = owner
  await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [workspaceId])

  const { rows: [botRow] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [botId])
  assert.ok(botRow?.environmentId)
  const environmentId = botRow.environmentId
  const repoA = 'v2/github.com/acme/alpha'
  const repoB = 'v2/github.com/acme/beta'
  await pool.query(
    `UPDATE workspace_environments SET scope='personal',"ownerId"=$1,
       configuration=configuration || jsonb_build_object('repositoryKeys', jsonb_build_array($4::text)),
       repositories=$3::jsonb
     WHERE id=$2`,
    [
      owner.id,
      environmentId,
      JSON.stringify([
        { key: repoA, clone: 'start', primary: true, baseBranch: 'main' },
        { key: repoB, clone: 'demand', primary: false, baseBranch: 'main' },
      ]),
      repoA,
    ],
  )

  // Configure local device Foreman AND a hosted OpenAI API key + device worker for execution testing.
  const deviceActor = { ownerId: owner.id, deviceId, tokenId: randomUUID() }
  await pool.query(`UPDATE devices SET "sessionOpenedAt"=now(), enabled=true WHERE id=$1`, [deviceId])
  assert.deepEqual(await relayForeman(deviceActor, { action: 'configure', model: 'qwen', models: ['qwen'] }), { configured: true })

  const apiKey = await addKey(owner.id, 'openai', ['gpt-5'])
  await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1 AND "ownerId"=$2', [apiKey.id, owner.id])
  await changeOrder(pool, { ownerId: owner.id, workspaceId }, {
    kind: 'add',
    at: 0,
    entries: [
      { harness: 'codex', model: 'gpt-5', source: { kind: 'api_key', keyId: apiKey.id } },
    ],
  })
  const profiles = new AgentProfileStore(pool)
  await updateWorkspaceWorker(profiles, { ownerId: owner.id, workspaceId }, 'implementer', {
    version: 1,
    routing: {
      place: 'device',
      deviceId,
      agentId: owner.agents.codex,
      harness: 'codex',
      model: 'gpt-5',
      source: { kind: 'api_key', keyId: apiKey.id },
    },
  })

  const workspaceSecret = 'sk_live_branch_secret_' + randomBytes(8).toString('hex')
  await createWorkspaceSecret(owner.id, workspaceId, { name: 'BRANCH_TEST_SECRET', kind: 'secret', value: workspaceSecret })

  const authContext = await auth.$context
  const ownerSession = await authContext.internalAdapter.createSession(owner.id)
  const outsiderSession = await authContext.internalAdapter.createSession(outsiderId)
  assert.ok(ownerSession?.token && outsiderSession?.token)

  async function postBranch(
    threadId: string,
    body: unknown,
    opts?: { token?: string; workspace?: string; originHeader?: string | null; idempotencyKey?: string },
  ) {
    const hdrs: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${opts?.token ?? ownerSession!.token}`,
      'x-mikka-workspace-id': opts?.workspace ?? workspaceId,
    }
    if (opts?.originHeader !== null) hdrs.origin = opts?.originHeader ?? origin
    if (opts?.idempotencyKey) hdrs['idempotency-key'] = opts.idempotencyKey
    const req = new Request(`${origin}/mikka/api/threads/${threadId}/branch`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify(body),
    })
    const scope = createRequestScope(req)
    try {
      return await runRequestScope(scope, () => branchRoute(req, { params: Promise.resolve({ runId: threadId }) }))
    } finally {
      await scope.after.finish()
    }
  }

  const seedTurn = (input: {
    threadId: string
    message: string
    response?: string | null
    outcome?: 'answer' | 'question' | 'execution' | null
    settings?: Record<string, unknown>
    createdAt: Date
    finishedAt?: Date | null
  }) => seedForemanTurn(pool, { ...input, ownerId: owner.id, workspaceId, botId, environmentId })

  const base = Date.now() - 120_000
  const at = (seconds: number) => new Date(base + seconds * 1000)

  await t.test('1. Foreman-only branch masks secrets, cuts at anchor, binds Bot+Env, inherits multi-repo scope, and supports device relay', async () => {
    const source = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, title: 'Architecture discussion',
    })
    const turn1 = await seedTurn({
      threadId: source.id,
      message: `Compare Option A vs Option B using API_KEY=inlineSecret999 and ${workspaceSecret}`,
      response: `Option A is simpler; Option B is faster. Never leak ${workspaceSecret}.`,
      outcome: 'answer',
      settings: {
        repositoryKey: repoA,
        repositories: [
          { key: repoA, baseBranch: 'main' },
          { key: repoB, baseBranch: 'main' },
        ],
      },
      createdAt: at(1),
      finishedAt: at(2),
    })
    await seedTurn({
      threadId: source.id,
      message: 'Turn 2 after anchor should be excluded',
      response: 'Turn 2 response should also be excluded',
      outcome: 'answer',
      createdAt: at(5),
      finishedAt: at(6),
    })

    const idemKey = `branch-foreman-${randomUUID()}`
    const res = await postBranch(source.id, {
      anchor: { kind: 'foreman_turn', attemptId: turn1 },
      message: 'Explore Option B in detail',
    }, { idempotencyKey: idemKey })
    const receipt = await res.json()
    assert.equal(res.status, 201, JSON.stringify(receipt))
    assert.ok(res.headers.get('x-request-id'))
    assert.equal(res.headers.get('x-mikka-api-version'), '1')
    assert.equal(receipt.duplicate, false)
    assert.equal(receipt.sourceThreadId, source.id)
    assert.equal(receipt.inheritedEntries, 2)
    assert.equal(receipt.truncated, false)
    assert.notEqual(receipt.threadId, source.id)

    // Verify DB binding (Bot + Environment, never orphan bot_id = null) and inherited multi-repo settings.
    const { rows: [threadRow] } = await pool.query<{ bot_id: string; environment_id: string; kind: string }>(
      'SELECT bot_id, environment_id, kind FROM threads WHERE id=$1',
      [receipt.threadId],
    )
    assert.equal(threadRow.bot_id, botId)
    assert.equal(threadRow.environment_id, environmentId)
    assert.equal(threadRow.kind, 'work')

    const [turnRow] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, receipt.threadId))
    assert.ok(turnRow)
    const settings = turnRow.settings as Record<string, any>
    assert.equal(settings.repositoryKey, repoA)
    assert.deepEqual(
      (settings.repositories as Array<{ key: string }>).map(r => r.key).sort((a, b) => a.localeCompare(b)),
      [repoA, repoB],
    )
    assert.equal(settings.reference, undefined)
    assert.equal(settings.branchContext.sourceThreadId, source.id)
    assert.deepEqual(settings.branchContext.anchor, { kind: 'foreman_turn', attemptId: turn1 })
    assert.equal(settings.branchContext.entryCount, 2)
    assert.ok(settings.branchContext.transcript.includes('Compare Option A vs Option B'))
    assert.ok(settings.branchContext.transcript.includes('Option A is simpler; Option B is faster.'))
    assert.ok(!settings.branchContext.transcript.includes(workspaceSecret), 'workspace secret must be masked')
    assert.ok(!settings.branchContext.transcript.includes('inlineSecret999'), 'inline secret must be masked')
    assert.ok(!settings.branchContext.transcript.includes('Turn 2 after anchor'), 'entries after anchor must be excluded')

    // Local device Foreman relay compatibility: strict schemas pass, branchContext in referenceContext (never quote).
    const withRefs = await readDeviceForemanCommand(deviceActor, true)
    assert.ok(withRefs)
    assert.equal(withRefs.threadId, receipt.threadId)
    const parsedCmd = deviceForemanCommand.parse(withRefs)
    const { model: _modelWithRefs, ...jobWithRefs } = parsedCmd
    const parsedWithRefs = deviceForemanJob.parse(jobWithRefs)
    assert.equal(parsedWithRefs.quote, undefined)
    assert.ok(parsedWithRefs.referenceContext?.includes('Inherited conversation context before branch'))
    assert.ok(parsedWithRefs.referenceContext?.includes('Option A is simpler; Option B is faster.'))

    const legacyDevice = await readDeviceForemanCommand(deviceActor, false)
    assert.ok(legacyDevice)
    const parsedLegacyCmd = deviceForemanCommand.parse(legacyDevice)
    const { model: _modelLegacy, ...jobLegacy } = parsedLegacyCmd
    const parsedLegacy = deviceForemanJob.parse(jobLegacy)
    assert.equal(parsedLegacy.referenceContext, undefined)
    assert.equal(parsedLegacy.quote, undefined)

    // Replay with exact same Idempotency-Key returns duplicate: true with same threadId.
    const replayRes = await postBranch(source.id, {
      anchor: { kind: 'foreman_turn', attemptId: turn1 },
      message: 'Explore Option B in detail',
    }, { idempotencyKey: idemKey })
    const replayReceipt = await replayRes.json()
    assert.equal(replayRes.status, 201, JSON.stringify(replayReceipt))
    assert.equal(replayReceipt.threadId, receipt.threadId)
    assert.equal(replayReceipt.duplicate, true)

    // Conflicting message or conflicting anchor with same Idempotency-Key returns 409 submissionConflict.
    const conflictMsg = await postBranch(source.id, {
      anchor: { kind: 'foreman_turn', attemptId: turn1 },
      message: 'Different message with same key',
    }, { idempotencyKey: idemKey })
    const conflictMsgBody = await conflictMsg.json()
    assert.equal(conflictMsg.status, 409, JSON.stringify(conflictMsgBody))
    assert.equal(conflictMsgBody.error?.sourceCode, 'submissionConflict')

    // Finish the device Foreman turn so it doesn't stay at the front of the device queue for subsequent tests.
    await relayForeman(deviceActor, {
      action: 'finish',
      attemptId: withRefs.attemptId,
      result: { kind: 'answer', text: 'Here is Option B in detail.' },
    })
  })

  await t.test('2. Worker-reply branches support worker_message and worker_run anchors and reject conflicting anchor reuse', async () => {
    const agentId = await seedAgent(pool, owner.id)
    const issueId = await seedIssue(pool, owner.id, workspaceId)
    const thread = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, issueId, title: 'Worker thread',
    })
    await seedTurn({
      threadId: thread.id,
      message: 'Initial Foreman prompt',
      response: 'Delegating to worker',
      outcome: 'execution',
      createdAt: at(10),
      finishedAt: at(11),
    })
    const runId = await seedRun(pool, {
      userId: owner.id,
      agentId,
      workspaceId,
      issueId,
      threadId: thread.id,
      botId,
      status: 'succeeded',
    })
    await pool.query(
      `UPDATE agent_runs SET prompt=$2,"lastReply"=$3,"createdAt"=$4,"finishedAt"=$5 WHERE id=$1`,
      [runId, 'Worker prompt task', 'Worker final summary reply', at(12), at(20)],
    )
    const msg1 = randomUUID()
    const msg2 = randomUUID()
    await pool.query(
      `INSERT INTO run_messages (id,"runId","userId",text,origin,"createdAt") VALUES
        ($1,$3,$4,'First steer message','owner',$5),
        ($2,$3,$4,'Later steer after anchor','owner',$6)`,
      [msg1, msg2, runId, owner.id, at(14), at(18)],
    )

    // Branch at worker_message anchor (excludes msg2 and final worker reply).
    const idemKey = `branch-worker-${randomUUID()}`
    const msgBranch = await postBranch(thread.id, {
      anchor: { kind: 'worker_message', messageId: msg1 },
      message: 'Branch from first steer',
    }, { idempotencyKey: idemKey })
    const msgReceipt = await msgBranch.json()
    assert.equal(msgBranch.status, 201, JSON.stringify(msgReceipt))
    const [msgTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, msgReceipt.threadId))
    const msgTranscript = (msgTurn.settings as any).branchContext.transcript as string
    assert.ok(msgTranscript.includes('Initial Foreman prompt'))
    assert.ok(msgTranscript.includes('First steer message'))
    assert.ok(!msgTranscript.includes('Later steer after anchor'))
    assert.ok(!msgTranscript.includes('Worker final summary reply'))

    // Reusing same Idempotency-Key with a DIFFERENT anchor (worker_run) fails with 409 submissionConflict.
    const conflictAnchor = await postBranch(thread.id, {
      anchor: { kind: 'worker_run', runId },
      message: 'Branch from first steer',
    }, { idempotencyKey: idemKey })
    const conflictAnchorBody = await conflictAnchor.json()
    assert.equal(conflictAnchor.status, 409, JSON.stringify(conflictAnchorBody))
    assert.equal(conflictAnchorBody.error?.sourceCode, 'submissionConflict')

    // Branch at worker_run anchor (includes msg2 and final worker reply).
    const runBranch = await postBranch(thread.id, {
      anchor: { kind: 'worker_run', runId },
      message: 'Branch from worker reply',
    }, { idempotencyKey: `branch-run-${randomUUID()}` })
    const runReceipt = await runBranch.json()
    assert.equal(runBranch.status, 201, JSON.stringify(runReceipt))
    const [runTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, runReceipt.threadId))
    const runTranscript = (runTurn.settings as any).branchContext.transcript as string
    assert.ok(runTranscript.includes('Later steer after anchor'))
    assert.ok(runTranscript.includes('Worker final summary reply'))
  })

  await t.test('3. Fail-closed auth, origin, validation, foreign/archived/missing threads, and non-work threads', async () => {
    const source = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, title: 'Auth source',
    })
    const turn1 = await seedTurn({
      threadId: source.id,
      message: 'Secret plan',
      response: 'Private answer',
      outcome: 'answer',
      createdAt: at(30),
      finishedAt: at(31),
    })
    const validBody = { anchor: { kind: 'foreman_turn', attemptId: turn1 }, message: 'Follow up' }

    // Missing / wrong Origin -> 403
    assert.equal((await postBranch(source.id, validBody, { originHeader: null })).status, 403)
    assert.equal((await postBranch(source.id, validBody, { originHeader: 'https://evil.example' })).status, 403)

    // Invalid params/body/idempotency mismatch -> 400
    assert.equal((await postBranch('not-a-uuid', validBody)).status, 400)
    assert.equal((await postBranch(source.id, { anchor: validBody.anchor, message: '   ' })).status, 400)
    assert.equal((await postBranch(source.id, { ...validBody, extraField: true })).status, 400)
    assert.equal(
      (await postBranch(source.id, { ...validBody, idempotencyKey: 'body-key' }, { idempotencyKey: 'header-key' })).status,
      400,
    )

    // Foreign user / foreign workspace / missing thread / unknown anchor -> 404
    assert.equal((await postBranch(source.id, validBody, { token: outsiderSession!.token })).status, 404)
    assert.equal((await postBranch(source.id, validBody, { workspace: otherWorkspace.id })).status, 404)
    assert.equal((await postBranch(randomUUID(), validBody)).status, 404)
    assert.equal((await postBranch(source.id, { anchor: { kind: 'foreman_turn', attemptId: randomUUID() }, message: 'Hi' })).status, 404)

    // Archived thread -> 404
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [source.id])
    assert.equal((await postBranch(source.id, validBody)).status, 404)

    // bot_home thread supports Branch from here -> creates a brand-new linked work thread inheriting masked context up to the anchor without mutating bot_home!
    const home = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, kind: 'bot_home', title: 'Bot home',
    })
    const homeTurn1 = await seedTurn({
      threadId: home.id,
      message: `Home question with ${workspaceSecret}`,
      response: 'Home reply before branch',
      outcome: 'answer',
      createdAt: at(35),
      finishedAt: at(36),
    })
    await seedTurn({
      threadId: home.id,
      message: 'Home turn 2 after anchor',
      response: 'Later home reply excluded',
      outcome: 'answer',
      createdAt: at(37),
      finishedAt: at(38),
    })
    const homeBranchKey = `branch-home-${randomUUID()}`
    const homeRes = await postBranch(home.id, {
      anchor: { kind: 'foreman_turn', attemptId: homeTurn1 },
      message: 'Explore this from Bot reply',
    }, { idempotencyKey: homeBranchKey })
    const homeBranch = await homeRes.json()
    assert.equal(homeRes.status, 201, JSON.stringify(homeBranch))
    assert.equal(homeBranch.duplicate, false)
    assert.equal(homeBranch.sourceThreadId, home.id)
    assert.equal(homeBranch.inheritedEntries, 2)
    assert.notEqual(homeBranch.threadId, home.id)

    const { rows: [branchedThread] } = await pool.query<{ kind: string; bot_id: string; environment_id: string }>(
      'SELECT kind, bot_id, environment_id FROM threads WHERE id=$1',
      [homeBranch.threadId],
    )
    assert.deepEqual(branchedThread, { kind: 'work', bot_id: botId, environment_id: environmentId })
    // bot_home itself must remain completely unmutated (still kind='bot_home' with exactly 2 seeded turns).
    const { rows: [homeState] } = await pool.query<{ kind: string; turns: number }>(
      `SELECT t.kind, (SELECT count(*)::int FROM factory_thread_turns f WHERE f.thread_id=t.id) AS turns FROM threads t WHERE t.id=$1`,
      [home.id],
    )
    assert.deepEqual(homeState, { kind: 'bot_home', turns: 2 })
    const [homeBranchedTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, homeBranch.threadId))
    assert.ok(homeBranchedTurn)
    const homeSettings = homeBranchedTurn.settings as Record<string, any>
    assert.equal(homeSettings.branchContext.sourceThreadId, home.id)
    assert.deepEqual(homeSettings.branchContext.anchor, { kind: 'foreman_turn', attemptId: homeTurn1 })
    assert.ok(homeSettings.branchContext.transcript.includes('Home reply before branch'))
    assert.ok(!homeSettings.branchContext.transcript.includes(workspaceSecret), 'bot_home branch must mask workspace secrets')
    assert.ok(!homeSettings.branchContext.transcript.includes('Home turn 2 after anchor'), 'entries after bot_home anchor must be excluded')
    assert.equal(homeSettings.repositoryKey, repoA)
    // Idempotent replay on bot_home branch.
    const homeReplayRes = await postBranch(home.id, {
      anchor: { kind: 'foreman_turn', attemptId: homeTurn1 },
      message: 'Explore this from Bot reply',
    }, { idempotencyKey: homeBranchKey })
    const homeReplay = await homeReplayRes.json()
    assert.equal(homeReplayRes.status, 201)
    assert.equal(homeReplay.threadId, homeBranch.threadId)
    assert.equal(homeReplay.duplicate, true)
    // Finish the device Foreman turn for homeBranch so it does not linger in the queue.
    await relayForeman(deviceActor, {
      action: 'finish',
      attemptId: homeBranchedTurn.attemptId,
      result: { kind: 'answer', text: 'Branched from Bot reply.' },
    })
    // Foreign user / foreign workspace / archived bot_home MUST fail closed with 404.
    assert.equal((await postBranch(home.id, { anchor: { kind: 'foreman_turn', attemptId: homeTurn1 }, message: 'Foreign' }, { token: outsiderSession!.token })).status, 404)
    assert.equal((await postBranch(home.id, { anchor: { kind: 'foreman_turn', attemptId: homeTurn1 }, message: 'Wrong ws' }, { workspace: otherWorkspace.id })).status, 404)
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [home.id])
    assert.equal((await postBranch(home.id, { anchor: { kind: 'foreman_turn', attemptId: homeTurn1 }, message: 'Archived' })).status, 404)
  })

  await t.test('4. Branched thread allows hosted Foreman execution (delivering RunInputBlock evidence to Worker) and clears branchContext on turn 2+', async () => {
    // Switch from local device Foreman to hosted API-key Foreman for this subtest.
    assert.deepEqual(await relayForeman(deviceActor, { action: 'configure', model: null }), { configured: false })

    const source = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, title: 'Execution branch source',
    })
    const turn1 = await seedTurn({
      threadId: source.id,
      message: 'Design the retry queue',
      response: 'Use exponential backoff with jitter.',
      outcome: 'answer',
      createdAt: at(40),
      finishedAt: at(41),
    })

    const branchRes = await postBranch(source.id, {
      anchor: { kind: 'foreman_turn', attemptId: turn1 },
      message: 'Implement the retry queue now',
    })
    const branchBody = await branchRes.json()
    assert.equal(branchRes.status, 201, JSON.stringify(branchBody))
    const { threadId: execThreadId } = branchBody
    const [execTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, execThreadId))
    assert.ok(execTurn)
    const scopeInput = {
      ownerId: owner.id,
      workspaceId,
      botId,
      threadId: execThreadId,
      attemptId: execTurn.attemptId,
    }

    // Hosted readForemanTurn exposes branchContext transcript and no quote.
    const readTurn = await readForemanTurn(scopeInput)
    assert.ok(readTurn.branchContext?.includes('Use exponential backoff with jitter.'))
    assert.equal('quote' in readTurn ? readTurn.quote : undefined, undefined)

    // Bind hosted session and settle as `execution` (proving branchContext does NOT restrict to answer/question!).
    await bindForemanSession(scopeInput, 'eve-session-branch-exec')
    await finishForemanTurn(scopeInput, 'eve-session-branch-exec', {
      kind: 'execution',
      text: 'Implement exponential backoff with jitter in the retry queue.',
    })

    const [settledExec] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.attemptId, execTurn.attemptId))
    assert.equal(settledExec.outcome, 'execution')
    assert.ok(settledExec.workerRunId, 'branched thread execution must enqueue a Worker run')

    // Verify the queued Worker run's frozen RunInputBlock[] contains the inherited branch transcript as evidence!
    const { rows: [runMeta] } = await pool.query<{ inputDigest: string | null; taskId: string }>(
      `SELECT r."agentDefinition"->>'inputDigest' AS "inputDigest", fa."taskId"
       FROM agent_runs r JOIN factory_attempts fa ON fa."runId"=r.id
       WHERE r.id=$1`,
      [settledExec.workerRunId],
    )
    assert.ok(runMeta?.inputDigest && runMeta?.taskId)
    const frozenWorkerInput = await readFactoryInput(pool, runMeta.taskId, runMeta.inputDigest)
    assert.ok(frozenWorkerInput)
    const branchEvidence = frozenWorkerInput.inputContext.find(
      block => block.kind === 'evidence' && block.text.startsWith('Prior conversation before branch:\n'),
    )
    assert.ok(branchEvidence, 'Worker RunInputBlock[] must inherit prior conversation before branch')
    assert.ok(branchEvidence.text.includes('Use exponential backoff with jitter.'))

    // Now test turn 2+ cleanup on a second hosted branched thread (turn 1 settles as answer, turn 2 clears branchContext).
    const qaRes = await postBranch(source.id, {
      anchor: { kind: 'foreman_turn', attemptId: turn1 },
      message: 'Explain jitter first',
    })
    const qaBody = await qaRes.json()
    assert.equal(qaRes.status, 201, JSON.stringify(qaBody))
    const { threadId: qaThreadId } = qaBody
    const [qaTurn1] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, qaThreadId))
    const qaInput1 = { ownerId: owner.id, workspaceId, botId, threadId: qaThreadId, attemptId: qaTurn1.attemptId }
    await bindForemanSession(qaInput1, 'eve-session-branch-qa')
    await finishForemanTurn(qaInput1, 'eve-session-branch-qa', { kind: 'answer', text: 'Jitter spreads retry spikes.' })

    await replyFactoryThread({ ownerId: owner.id, workspaceId }, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: workspaceId,
      requestId: randomUUID(),
      threadId: qaThreadId,
      expectedTurnId: qaTurn1.attemptId,
      text: 'Now write a small benchmark',
    })
    const turns = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, qaThreadId))
    const qaTurn2 = turns.find(item => item.attemptId !== qaTurn1.attemptId)
    assert.ok(qaTurn2)
    assert.equal((qaTurn2.settings as Record<string, unknown>).branchContext, undefined, 'turn 2+ must clear branchContext')
    const readTurn2 = await readForemanTurn({
      ownerId: owner.id,
      workspaceId,
      botId,
      threadId: qaThreadId,
      attemptId: qaTurn2.attemptId,
    })
    assert.equal(readTurn2.branchContext, undefined)
    assert.ok(driverCalls.length >= 2)
  })

  await t.test('5. Repository-worker freezeFactoryInput delivers branchContext evidence on thread_start and omits it on continuations', async () => {
    const { freezeFactoryInput } = await import('../lib/factory/worker-input')
    const { persistFactoryHandoff } = await import('../lib/factory/handoff')
    const agentId = await seedAgent(pool, owner.id)
    const issueId = await seedIssue(pool, owner.id, workspaceId)
    const thread = await createThread(drizzle(pool), {
      workspaceId, ownerId: owner.id, botId, environmentId, issueId, title: 'Repo worker branch',
    })
    const runId = await seedRun(pool, {
      userId: owner.id,
      agentId,
      workspaceId,
      issueId,
      threadId: thread.id,
      botId,
      status: 'queued',
    })
    const contRunId = await seedRun(pool, {
      userId: owner.id,
      agentId,
      workspaceId,
      issueId,
      threadId: thread.id,
      botId,
      status: 'queued',
    })
    const sourceEventId = randomUUID()
    const contEventId = randomUUID()
    const taskId = randomUUID()
    const contTaskId = randomUUID()
    const attemptId = randomUUID()
    const contAttemptId = randomUUID()
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      await c.query(`UPDATE agent_runs SET "agentDefinition"='{}'::jsonb WHERE id=ANY($1::uuid[])`, [[runId, contRunId]])
      await c.query(
        `INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",tier,"deliveredAt",payload)
         VALUES ($1,$2,$3,$4,'user_message',$5,'background',now(),$6::jsonb)`,
        [
          sourceEventId, owner.id, botId, issueId, 'branch-repo-test:' + sourceEventId,
          JSON.stringify({
            source: 'thread_start',
            text: 'Fix the race condition',
            branchContext: `User: Saw race in queue\n\nAssistant: Lock row before update (secret ${workspaceSecret})`,
          }),
        ],
      )
      await c.query(
        `INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",tier,"deliveredAt",payload)
         VALUES ($1,$2,$3,$4,'user_message',$5,'background',now(),$6::jsonb)`,
        [
          contEventId, owner.id, botId, issueId, 'branch-repo-cont:' + contEventId,
          JSON.stringify({
            source: 'thread_continuation',
            text: 'Also add a regression test',
            branchContext: 'User: Stale branch context that must be ignored on continuations',
          }),
        ],
      )
      await c.query(
        `INSERT INTO factory_tasks (id,"userId","workspaceId","threadId","botId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,'execute','pending',$8,'dispatch')`,
        [taskId, owner.id, workspaceId, thread.id, botId, issueId, sourceEventId, attemptId],
      )
      await c.query(
        `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,"runId","createdAt")
         VALUES ($1,$2,'execute',1,1,'running','dispatch',$3,now())`,
        [attemptId, taskId, runId],
      )
      await c.query(
        `INSERT INTO factory_tasks (id,"userId","workspaceId","threadId","botId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,'execute','pending',$8,'dispatch')`,
        [contTaskId, owner.id, workspaceId, thread.id, botId, issueId, contEventId, contAttemptId],
      )
      await c.query(
        `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,"runId","createdAt")
         VALUES ($1,$2,'execute',1,1,'running','dispatch',$3,now())`,
        [contAttemptId, contTaskId, contRunId],
      )
      await c.query('COMMIT')
    } catch (error) {
      await c.query('ROLLBACK')
      throw error
    } finally {
      c.release()
    }

    const factoryTask = {
      id: taskId,
      userId: owner.id,
      workspaceId,
      issueId,
      botId,
      threadId: thread.id,
      sourceEventId,
      revision: 1,
      stage: 'execute' as const,
      status: 'pending' as const,
      attemptId,
      candidateId: null,
      reason: 'dispatch',
    } as unknown as Parameters<typeof persistFactoryHandoff>[1]

    const handoff = await persistFactoryHandoff(pool, factoryTask)
    await freezeFactoryInput(pool, factoryTask, { id: runId, workspaceId }, handoff)

    const { rows: [updatedRun] } = await pool.query<{ inputDigest: string | null }>(
      `SELECT "agentDefinition"->>'inputDigest' AS "inputDigest" FROM agent_runs WHERE id=$1`,
      [runId],
    )
    assert.ok(updatedRun?.inputDigest)
    const frozen = await readFactoryInput(pool, taskId, updatedRun.inputDigest)
    assert.ok(frozen)
    const evidence = frozen.inputContext.find(
      block => block.kind === 'evidence' && block.text.startsWith('Prior conversation before branch:\n'),
    )
    assert.ok(evidence, 'freezeFactoryInput must inject branchContext evidence block on thread_start')
    assert.ok(evidence.text.includes('Lock row before update'))
    assert.ok(!evidence.text.includes('API_KEY='))

    const contTask = {
      ...factoryTask,
      id: contTaskId,
      sourceEventId: contEventId,
      attemptId: contAttemptId,
    } as unknown as Parameters<typeof persistFactoryHandoff>[1]
    const contHandoff = await persistFactoryHandoff(pool, contTask)
    await freezeFactoryInput(pool, contTask, { id: contRunId, workspaceId }, contHandoff)
    const { rows: [updatedContRun] } = await pool.query<{ inputDigest: string | null }>(
      `SELECT "agentDefinition"->>'inputDigest' AS "inputDigest" FROM agent_runs WHERE id=$1`,
      [contRunId],
    )
    assert.ok(updatedContRun?.inputDigest)
    const frozenCont = await readFactoryInput(pool, contTaskId, updatedContRun.inputDigest)
    assert.ok(frozenCont)
    assert.equal(
      frozenCont.inputContext.some(block => block.text.startsWith('Prior conversation before branch:\n')),
      false,
      'freezeFactoryInput must omit branchContext evidence on thread_continuation',
    )
  })

  await t.test('6. coordinator.pollChat projects homeThreadId & settled attemptId for device and hosted Bot turns -> branch (201) + mentions (200) + fail-closed isolation', async () => {
    const { pollCoordinatorChat } = await import('../app/actions/coordinator')
    const { GET: mentionsRoute } = await import('../app/api/mentions/route')
    const { startFactoryThreadWithAttempt } = await import('../lib/threads/foreman-intake')
    const { admitHostedBotMessage, lockBotChat, projectEventMessage } = await import('../lib/threads/foreman-home')
    const { projectTurnState } = await import('../lib/eve/projection')
    const { pollCoordinatorChatOutput } = await import('../lib/desktop-rpc/output-schemas-coordinator')
    const { recordPersonalSubmission } = await import('../lib/coordinator/record-submission')
    const { bots, coordinatorMessages } = await import('../lib/db/schema')

    // Enable local device Foreman again for the device Bot turn, on a fresh owned Bot bound to the same environment.
    assert.deepEqual(await relayForeman(deviceActor, { action: 'configure', model: 'qwen', models: ['qwen'] }), { configured: true })
    const pollBotId = randomUUID()
    await drizzle(pool).insert(bots).values({
      id: pollBotId,
      ownerId: owner.id,
      workspaceId,
      environmentId,
      name: 'Poll Parity Bot',
    })

    const runAuthed = async <T>(
      fn: () => Promise<T>,
      opts?: { token?: string; workspace?: string | null },
    ): Promise<T> => {
      const ws = opts?.workspace === undefined ? workspaceId : opts.workspace
      const req = new Request(`${origin}/mikka/api/desktop-rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts?.token ?? ownerSession!.token}`,
          ...(ws ? { 'x-mikka-workspace-id': ws } : {}),
          origin,
        },
      })
      const scope = createRequestScope(req)
      try {
        return await runRequestScope(scope, fn)
      } finally {
        await scope.after.finish()
      }
    }

    const getMentions = async (query: string, opts?: { token?: string; workspace?: string }) => {
      const req = new Request(`${origin}/mikka/api/mentions?${query}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${opts?.token ?? ownerSession!.token}`,
          'x-mikka-workspace-id': opts?.workspace ?? workspaceId,
          origin,
        },
      })
      const scope = createRequestScope(req)
      try {
        return await runRequestScope(scope, () => mentionsRoute(req))
      } finally {
        await scope.after.finish()
      }
    }

    // 1. Before any Bot turn exists, homeThreadId is omitted.
    const emptyChat = await runAuthed(() => pollCoordinatorChat(pollBotId))
    assert.equal(pollCoordinatorChatOutput.safeParse(emptyChat).success, true)
    assert.equal(emptyChat.homeThreadId, undefined)

    // 2. Send a real surface: 'bot' message -> while in-flight, homeThreadId exists, but unsettled turn has no attemptId yet.
    const started = await startFactoryThreadWithAttempt({ ownerId: owner.id, workspaceId }, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: workspaceId,
      requestId: randomUUID(),
      surface: 'bot',
      botId: pollBotId,
      environmentId,
      message: 'Summarize the alpha repo entrypoint',
    })
    assert.ok(started.threadId && started.attemptId)
    const inflightChat = await runAuthed(() => pollCoordinatorChat(pollBotId))
    assert.equal(pollCoordinatorChatOutput.safeParse(inflightChat).success, true)
    assert.equal('unchanged' in inflightChat, false)
    assert.equal(inflightChat.homeThreadId, started.threadId)
    assert.deepEqual(inflightChat.deviceTurn, { threadId: started.threadId, attemptId: started.attemptId })
    if (!('unchanged' in inflightChat)) {
      const inflightUser = inflightChat.items.find(item => item.from === 'person')
      assert.ok(inflightUser)
      assert.equal(inflightUser.attemptId, undefined, 'unsettled in-flight turn must not expose attemptId')
    }

    // 3. Settle the device Bot turn -> pollCoordinatorChat returns homeThreadId AND settled attemptId on person + coordinator items.
    await relayForeman(deviceActor, {
      action: 'finish',
      attemptId: started.attemptId,
      result: { kind: 'answer', text: 'Entrypoint is src/index.ts.' },
    })
    const settledChat = await runAuthed(() => pollCoordinatorChat(pollBotId))
    assert.equal(pollCoordinatorChatOutput.safeParse(settledChat).success, true)
    assert.equal('unchanged' in settledChat, false)
    if ('unchanged' in settledChat) throw new Error('expected full chat')
    assert.equal(settledChat.homeThreadId, started.threadId)
    const personItem = settledChat.items.find(item => item.from === 'person' && item.text.includes('Summarize the alpha repo'))
    const assistantItem = settledChat.items.find(item => item.from === 'coordinator' && item.text.includes('Entrypoint is src/index.ts.'))
    assert.equal(personItem?.attemptId, started.attemptId)
    assert.equal(assistantItem?.attemptId, started.attemptId)

    // Unchanged poll preserves homeThreadId cleanly and passes output schema.
    const unchangedChat = await runAuthed(() => pollCoordinatorChat(pollBotId, settledChat.version))
    assert.equal(pollCoordinatorChatOutput.safeParse(unchangedChat).success, true)
    assert.equal('unchanged' in unchangedChat && unchangedChat.unchanged, true)
    assert.equal(unchangedChat.homeThreadId, started.threadId)

    // 4. Branch directly from settled assistantItem.attemptId on chat.homeThreadId -> 201 work thread!
    const branchRes = await postBranch(settledChat.homeThreadId!, {
      anchor: { kind: 'foreman_turn', attemptId: assistantItem!.attemptId! },
      message: 'Refactor src/index.ts in a dedicated thread',
    })
    const branched = await branchRes.json()
    assert.equal(branchRes.status, 201, JSON.stringify(branched))
    assert.equal(branched.sourceThreadId, settledChat.homeThreadId)
    const [branchedTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, branched.threadId))
    assert.ok(branchedTurn)
    assert.ok(String((branchedTurn.settings as { branchContext?: { transcript?: string } }).branchContext?.transcript).includes('Entrypoint is src/index.ts.'))
    await relayForeman(deviceActor, {
      action: 'finish',
      attemptId: branchedTurn.attemptId,
      result: { kind: 'answer', text: 'Refactored cleanly.' },
    })

    // 5. GET /api/mentions?type=repo_file&threadId=<homeThreadId> returns 200 with environment repo files!
    const mentionsRes = await getMentions(
      `workspaceId=${encodeURIComponent(workspaceId)}&type=repo_file&threadId=${encodeURIComponent(settledChat.homeThreadId!)}&q=index`,
    )
    const mentionsBody = await mentionsRes.json()
    assert.equal(mentionsRes.status, 200, JSON.stringify(mentionsBody))
    assert.ok(Array.isArray(mentionsBody.items) && mentionsBody.items.some((item: { path?: string }) => item.path === 'src/index.ts'))

    // 6. Hosted Bot turn path (admitHostedBotMessage + projectTurnState) also persists verified attemptId and branches cleanly!
    const hostedText = 'Hosted question about alpha'
    const hostedRecorded = await recordPersonalSubmission(drizzle(pool), owner.id, hostedText, {
      botId: pollBotId,
      submissionId: randomUUID(),
    }, async () => { throw new Error('messageRequired') })
    await pool.query(`UPDATE coordinator_events SET "deliveredAt"=now() WHERE id=$1`, [hostedRecorded.eventId])
    await drizzle(pool).transaction(async tx => {
      await lockBotChat(tx, { ownerId: owner.id, botId: pollBotId })
      await admitHostedBotMessage(tx, { ownerId: owner.id, workspaceId, botId: pollBotId }, hostedRecorded.eventId, null, {
        message: hostedText,
        sessionId: 'eve-hosted-poll-1',
      })
      await projectEventMessage(tx, { ownerId: owner.id, botId: pollBotId }, {
        id: hostedRecorded.eventId,
        kind: 'user_message',
        runId: null,
        issueId: null,
        payload: { source: 'person', text: hostedText },
        tier: 'immediate',
        createdAt: new Date(),
      })
    })
    await pool.query(
      `INSERT INTO eve_sessions(session_id,owner_id,bot_id,workspace_id,surface) VALUES($1,$2,$3,$4,'web')`,
      ['eve-hosted-poll-1', owner.id, pollBotId, workspaceId],
    )
    await projectTurnState(
      { ownerId: owner.id, workspaceId, botId: pollBotId, surface: 'web' },
      'eve-hosted-poll-1',
      'turn-hosted-1',
      false,
      [{ role: 'assistant', content: [{ type: 'text', text: 'Hosted settled answer.' }], mikkaStreamId: 'eve:eve-hosted-poll-1:turn-hosted-1' }],
      { outcome: 'completed', sourceEventId: hostedRecorded.eventId },
    )
    const hostedChat = await runAuthed(() => pollCoordinatorChat(pollBotId))
    assert.equal(pollCoordinatorChatOutput.safeParse(hostedChat).success, true)
    assert.equal('unchanged' in hostedChat, false)
    if ('unchanged' in hostedChat) throw new Error('expected full chat after hosted turn')
    const hostedReply = hostedChat.items.find(item => item.from === 'coordinator' && item.text.includes('Hosted settled answer.'))
    assert.equal(hostedReply?.attemptId, hostedRecorded.eventId)
    const hostedBranchRes = await postBranch(hostedChat.homeThreadId!, {
      anchor: { kind: 'foreman_turn', attemptId: hostedReply!.attemptId! },
      message: 'Branch from hosted reply',
    })
    const hostedBranched = await hostedBranchRes.json()
    assert.equal(hostedBranchRes.status, 201, JSON.stringify(hostedBranched))
    const [hostedBranchedTurn] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.threadId, hostedBranched.threadId))
    assert.ok(hostedBranchedTurn)
    await relayForeman(deviceActor, {
      action: 'finish',
      attemptId: hostedBranchedTurn.attemptId,
      result: { kind: 'answer', text: 'Done.' },
    })

    // 7. Security & isolation: forged mikkaAttemptId in JSONB is dropped, foreign/wrong-workspace callers rejected, archived Bot strips homeThreadId & attemptId.
    await drizzle(pool).insert(coordinatorMessages).values({
      id: randomUUID(),
      userId: owner.id,
      botId: pollBotId,
      position: 999,
      message: { role: 'assistant', content: 'Forged turn anchor', mikkaAttemptId: randomUUID(), mikkaStreamId: 'eve:forged:1' },
    })
    const forgedChat = await runAuthed(() => pollCoordinatorChat(pollBotId))
    assert.equal('unchanged' in forgedChat, false)
    if (!('unchanged' in forgedChat)) {
      const forgedItem = forgedChat.items.find(item => item.text.includes('Forged turn anchor'))
      assert.ok(forgedItem)
      assert.equal(forgedItem.attemptId, undefined, 'forged foreign mikkaAttemptId must never be projected')
    }

    await assert.rejects(
      () => runAuthed(() => pollCoordinatorChat(pollBotId), { token: outsiderSession!.token }),
      { code: 'workspaceAccessDenied' },
    )
    await assert.rejects(
      () => runAuthed(() => pollCoordinatorChat(pollBotId), { token: outsiderSession!.token, workspace: null }),
      { code: 'botNotFound' },
    )
    await assert.rejects(
      () => runAuthed(() => pollCoordinatorChat(pollBotId), { workspace: otherWorkspace.id }),
      { code: 'botNotFound' },
    )

    await pool.query(`UPDATE bots SET "archivedAt"=now() WHERE id=$1`, [pollBotId])
    const archivedChat = await runAuthed(() => pollCoordinatorChat(pollBotId, hostedChat.version))
    assert.equal(pollCoordinatorChatOutput.safeParse(archivedChat).success, true)
    assert.equal('unchanged' in archivedChat, false, 'archiving Bot must invalidate prior snapshot version')
    assert.equal(archivedChat.homeThreadId, undefined, 'archived Bot must not project homeThreadId')
    if (!('unchanged' in archivedChat)) {
      assert.equal(archivedChat.items.some(item => item.attemptId !== undefined), false, 'archived Bot must not project branchable attemptIds')
    }
  })
})
