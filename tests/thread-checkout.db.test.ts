import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import {
  DEVICE_SESSION_HEADER,
  DEVICE_SESSION_VERSION,
  ENVIRONMENT_REPOSITORIES_HEADER,
  MODEL_CREDENTIAL_HEADER,
  MODEL_GATEWAY_LOOPBACK_HEADER,
  PROJECT_ENVIRONMENT_HEADER,
  REPO_ORIGIN_HEADER,
  RUN_INPUT_CONTEXT_HEADER,
  SOURCE_DAEMON_VERSION,
  STANDALONE_PRELAUNCH_HEADER,
  STANDALONE_THREAD_HEADER,
  THREAD_WORKTREES_HEADER,
  runAssignmentSchema,
  runCommandsResponse,
} from '@mikka/protocol/device'
import { deriveRepositoryScopeId } from '@mikka/protocol/coding-workspace'
import { normalizeRepository } from '@mikka/protocol/repository'
import { gatewayCatalog } from './support/gateway-catalog'
import { connectGitHub, githubAppStub, recordPushGrant } from './support/github-app-stub'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { seedWorkerAssignments } from './support/worker-routing'
import { dbUrl, seedBoundBot, seedWorkspace } from './support/workspace-admin-db'

test('Multi-repo first-send thread checkouts: direct-answer push, parallel drain, reconnect wake, strict 403 isolation, claim race, and Blocker B statuses', { skip: !dbUrl }, async t => {
  gatewayCatalog(t)
  process.env.MIKKA_EDITION = 'community'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  const stub = githubAppStub()
  t.after(() => stub.restore())

  const server = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...server, after: () => {} } })
  const wakes: string[] = []
  const notifyMod = await import('../lib/device-gateway-notify')
  mock.module('../lib/device-gateway-notify', {
    namedExports: {
      ...notifyMod,
      notifyDeviceWork: (deviceId: string | null | undefined) => {
        if (deviceId) wakes.push(deviceId)
      },
    },
  })
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  let httpSession: { userId: string; workspaceId: string } | null = null
  const apiAuthMod = await import('../lib/api-auth')
  mock.module('../lib/api-auth', {
    namedExports: {
      ...apiAuthMod,
      getApiSession: async () => {
        if (!httpSession) return null
        const user = { id: httpSession.userId, email: `${httpSession.userId}@example.test`, name: 'Checkout Owner', image: null }
        Object.defineProperty(user, tokenWorkspace, { value: httpSession.workspaceId })
        return { user, tokenWorkspaceId: httpSession.workspaceId }
      },
      apiWorkspaceAllowed: () => true,
    },
  })

  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { GET: getCommands } = await import('../app/v1/devices/[deviceId]/commands/route')
  const { POST: postCommandsAck } = await import('../app/v1/devices/[deviceId]/commands/ack/route')
  const { POST: postGitHubToken } = await import('../app/v1/devices/[deviceId]/github-token/route')
  const { POST: postForeman } = await import('../app/v1/devices/[deviceId]/foreman/route')
  const { POST: postClaim } = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const { authenticateDevice, hashDeviceToken, issueDeviceToken, linkDeviceToken } = await import('../lib/device-link')
  const { applyDeviceSessionReport } = await import('../lib/device-session')
  const { removeOwnedDevice } = await import('../lib/device-removal')
  const { ackThreadCheckout } = await import('../lib/threads/thread-checkout')
  const { startFactoryThreadWithAttempt } = await import('../lib/threads/foreman-intake')
  const { deviceModelMenu } = await import('../lib/threads/device-models')
  const { saveEnvironment, saveWorkspaceRepositoryPolicy } = await import('../lib/project-resources/store')
  const { threadFilesRoute } = await import('../lib/cloud-computer/thread-files')
  const { seedWorkRun } = await import('./support/workspace-admin-db')

  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const users: string[] = []
  const workspaces: string[] = []
  t.after(async () => {
    try {
      await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" = ANY($1::uuid[])', [workspaces])
      await pool.query('DELETE FROM github_repository_installations WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM github_connections WHERE "userId" = ANY($1)', [users])
      await pool.query('DELETE FROM account WHERE "userId" = ANY($1)', [users])
      await cleanLocalRunFixture(pool, users)
    } finally {
      await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
    }
  })

  const { person, addKey } = await localRunFixture(pool, users, 'thread-checkout')
  const p = await person('owner')
  const other = await person('other')
  workspaces.push(p.workspaceId, other.workspaceId)
  await pool.query(
    `INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud'),($2,'pro','cloud')`,
    [p.workspaceId, other.workspaceId],
  )

  const repoAName = `mikka-ci/checkout-a-${randomUUID().slice(0, 8)}`
  const repoBName = `mikka-ci/checkout-b-${randomUUID().slice(0, 8)}`
  const repoCName = `mikka-ci/checkout-c-${randomUUID().slice(0, 8)}`
  const repoAKey = normalizeRepository(`https://github.com/${repoAName}.git`).key
  const repoBKey = normalizeRepository(`https://github.com/${repoBName}.git`).key
  const repoCKey = normalizeRepository(`https://github.com/${repoCName}.git`).key

  const githubAccount = '9100001'
  const repoNames = [repoAName, repoBName, repoCName]
  for (const [name, key] of [[repoAName, repoAKey], [repoBName, repoBKey], [repoCName, repoCKey]] as const) {
    stub.install(name, { contents: 'write', pull_requests: 'write' })
    stub.allowWriter(name, githubAccount)
    await recordPushGrant(pool, p.id, key, githubAccount)
  }
  await connectGitHub(stub, p.id, githubAccount, repoNames)
  // Align GET /repos/:owner/:repo id & private fields with /user/installations/77/repositories for githubRepositoryReadCredential.
  const stubFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin === 'https://api.github.com') {
      const m = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)
      const idx = m ? repoNames.findIndex(name => name.toLowerCase() === decodeURIComponent(m[1]).toLowerCase()) : -1
      if (idx >= 0) {
        return new Response(JSON.stringify({ id: 5000 + idx, full_name: repoNames[idx], private: true, default_branch: 'main' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
    }
    return stubFetch(input, init)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = stubFetch })

  // Update the Bot's bound environment with 2 start repos + 1 on_demand repo.
  const { rows: [botRow] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [p.botId])
  const envId = botRow.environmentId
  const saveMainEnv = async (revision: number, baseBranchA = 'main') => {
    const saved = await saveEnvironment(p.id, {
      workspaceId: p.workspaceId,
      id: envId,
      revision,
      name: 'Multi-repo Local Env',
      configuration: {
        runtime: 'local',
        harness: 'codex',
        repositoryKeys: [repoAKey, repoBKey, repoCKey],
        variables: {},
        setup: { command: '', copyFiles: [], approved: false },
      },
      repositories: [
        { key: repoAKey, clone: 'start', baseBranch: baseBranchA, primary: true },
        { key: repoBKey, clone: 'start', baseBranch: 'release/1', primary: false },
        { key: repoCKey, clone: 'demand', baseBranch: 'main', primary: false },
      ],
    })
    return saved.revision
  }
  let envRevision = await saveMainEnv(1)

  // Add a second local device to run the Foreman separately from the local Worker device
  // so we verify checkout wakes fire independently of Foreman execution wakes.
  const foremanDeviceId = randomUUID()
  const foremanToken = `synthetic-foreman-${randomUUID()}`
  await pool.query(
    `INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
     VALUES ($1,$2,'Foreman Host','local',true,$3,now(),'[]',now())`,
    [foremanDeviceId, p.id, DAEMON_PROTOCOL_VERSION],
  )
  await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), p.id, hashDeviceToken(foremanToken)])

  const base = 'https://install.test/mikka/v1/devices/'
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION),
    [CLIENT_VERSION_HEADER_NAME]: SOURCE_DAEMON_VERSION,
    authorization: 'Bearer ' + token,
    ...extra,
  })
  const CLIENT_VERSION_HEADER_NAME = 'x-mikka-client-version'

  const pair = async (token: string, targetDeviceId: string) => {
    const caller = await authenticateDevice(new Request(base + targetDeviceId + '/commands', { headers: headers(token) }))
    assert.ok(caller)
    assert.equal(await linkDeviceToken(caller, targetDeviceId), true)
  }
  await pair(p.token, p.deviceId)
  await pair(foremanToken, foremanDeviceId)
  await applyDeviceSessionReport(foremanDeviceId, { state: 'connected', socketId: randomUUID(), at: new Date().toISOString() })
  await applyDeviceSessionReport(p.deviceId, { state: 'connected', socketId: randomUUID(), at: new Date().toISOString() })

  const postForemanAction = async (action: unknown, token = foremanToken, target = foremanDeviceId) => {
    const res = await postForeman(new Request(base + target + '/foreman', {
      method: 'POST',
      headers: { ...headers(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
    }), { params: Promise.resolve({ deviceId: target }) })
    const json = await res.json()
    assert.equal(res.status, 200, JSON.stringify(json))
    return json
  }
  await postForemanAction({ action: 'configure', model: 'qwen', models: ['qwen'] })

  const key = await addKey(p.id, 'openai', ['gpt-5-codex'])
  await seedWorkerAssignments(pool, { ownerId: p.id, workspaceId: p.workspaceId }, {
    harness: 'codex',
    model: 'gpt-5-codex',
    source: { kind: 'api_key', keyId: key.id },
    place: 'device',
    deviceId: p.deviceId,
    agentId: p.agents.codex,
  })

  const owner = { ownerId: p.id, workspaceId: p.workspaceId }
  const identity = { expectedOwnerId: p.id, expectedWorkspaceId: p.workspaceId }
  const menu = await deviceModelMenu(owner, p.botId)
  assert.ok(menu?.current.id)
  const foremanModel = { id: menu.current.id }

  const readCommands = async (
    targetDeviceId: string,
    token: string,
    extra: Record<string, string> = { [THREAD_WORKTREES_HEADER]: '1' },
    expectedStatus = 200,
  ) => {
    const res = await getCommands(new Request(base + targetDeviceId + '/commands', {
      headers: headers(token, extra),
    }), { params: Promise.resolve({ deviceId: targetDeviceId }) })
    const json = await res.json()
    assert.equal(res.status, expectedStatus, JSON.stringify(json))
    return expectedStatus === 200 ? runCommandsResponse.parse(json) : json
  }

  const ackCheckout = async (
    targetDeviceId: string,
    token: string,
    attemptId: string,
    state: 'ready' | 'failed',
    expectedStatus = 204,
  ) => {
    const res = await postCommandsAck(new Request(base + targetDeviceId + '/commands/ack', {
      method: 'POST',
      headers: { ...headers(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ delivered: [], threadCheckout: { attemptId, state } }),
    }), { params: Promise.resolve({ deviceId: targetDeviceId }) })
    assert.equal(res.status, expectedStatus, expectedStatus === 204 ? await res.text() : undefined)
    return res
  }

  const mintCheckoutToken = async (
    targetDeviceId: string,
    token: string,
    query: string,
    expectedStatus = 200,
  ) => {
    const res = await postGitHubToken(new Request(base + targetDeviceId + '/github-token?' + query, {
      method: 'POST',
      headers: headers(token),
    }), { params: Promise.resolve({ deviceId: targetDeviceId }) })
    const json = await res.json()
    assert.equal(res.status, expectedStatus, JSON.stringify(json))
    return json
  }

  await t.test('1. direct-answer first send pushes checkout, delivers after outcome=answer, mints scoped tokens, and acks idempotently', async () => {
    wakes.length = 0
    const requestId = randomUUID()
    const started = await startFactoryThreadWithAttempt(owner, {
      ...identity,
      requestId,
      botId: p.botId,
      message: 'Explain the repo layout',
      foremanModel,
    })
    assert.equal(started.duplicate, false)
    assert.ok(wakes.includes(p.deviceId), 'checkout device must be woken immediately on first send')
    assert.ok(wakes.includes(foremanDeviceId), 'foreman device must be woken independently')

    // Settle Foreman with a direct answer (0 agent_runs) before the worker daemon reads commands.
    const foremanCmd = (await readCommands(foremanDeviceId, foremanToken, {})).foreman
    assert.ok(foremanCmd && foremanCmd.attemptId === started.attemptId)
    await postForemanAction({
      action: 'finish',
      attemptId: started.attemptId,
      result: { kind: 'answer', text: 'There are two startup repositories.' },
    })
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1', [started.threadId])).rowCount, 0)

    // Without THREAD_WORKTREES_HEADER, threadCheckout is omitted.
    const legacy = await readCommands(p.deviceId, p.token, {})
    assert.equal(legacy.threadCheckout, undefined)

    // With THREAD_WORKTREES_HEADER=1, threadCheckout is delivered with frozen start repos only (repoC excluded).
    const delivered = await readCommands(p.deviceId, p.token)
    assert.deepEqual(delivered.threadCheckout, {
      attemptId: started.attemptId,
      threadId: started.threadId,
      repositories: [
        { key: repoAKey, baseBranch: 'main' },
        { key: repoBKey, baseBranch: 'release/1' },
      ],
    })

    // Replay of the exact same first-send request re-notifies while still pending.
    wakes.length = 0
    const replayed = await startFactoryThreadWithAttempt(owner, {
      ...identity,
      requestId,
      botId: p.botId,
      message: 'Explain the repo layout',
      foremanModel,
    })
    assert.equal(replayed.duplicate, true)
    assert.equal(replayed.attemptId, started.attemptId)
    assert.ok(wakes.includes(p.deviceId))

    // Scoped checkout GitHub token succeeds for frozen start repos and fails closed (403) for unselected repoC.
    const tokenA = await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${started.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 200)
    assert.equal(tokenA.token, `synthetic-user-token-${p.id}`)
    const tokenB = await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${started.attemptId}&startupRepository=${encodeURIComponent(repoBKey)}`, 200)
    assert.equal(tokenB.token, `synthetic-user-token-${p.id}`)
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${started.attemptId}&startupRepository=${encodeURIComponent(repoCKey)}`, 403)

    // Ack transitions attempt to ready, is idempotent, and immediately revokes token minting.
    await ackCheckout(p.deviceId, p.token, started.attemptId, 'ready', 204)
    await ackCheckout(p.deviceId, p.token, started.attemptId, 'ready', 204)
    const { rows: [settled] } = await pool.query('SELECT state, settled_at FROM thread_checkout_attempts WHERE attempt_id=$1', [started.attemptId])
    assert.equal(settled.state, 'ready')
    assert.ok(settled.settled_at instanceof Date)
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${started.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout, undefined)
  })

  await t.test('2. parallel checkouts (Thread A + Thread B) drain via ack push without polling', async () => {
    const a = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Thread A', foremanModel,
    })
    const b = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Thread B', foremanModel,
    })
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, a.attemptId)

    wakes.length = 0
    await ackCheckout(p.deviceId, p.token, a.attemptId, 'ready', 204)
    assert.deepEqual(wakes, [p.deviceId], 'acking Thread A must wake device immediately to drain Thread B')

    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, b.attemptId)
    wakes.length = 0
    await ackCheckout(p.deviceId, p.token, b.attemptId, 'ready', 204)
    assert.deepEqual(wakes, [], 'acking last pending checkout must not emit an extra wake')

    // Clean up both pending Foreman turns so foremanDeviceId queue stays empty.
    for (const attemptId of [a.attemptId, b.attemptId]) {
      await postForemanAction({ action: 'finish', attemptId, result: { kind: 'answer', text: 'Done' } })
    }
  })

  await t.test('3. offline enabled local device persists pending checkout and wakes on reconnect', async () => {
    await pool.query('UPDATE devices SET "sessionOpenedAt"=NULL, "sessionClosedAt"=now(), "sessionSocketId"=NULL WHERE id=$1', [p.deviceId])
    const c = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Offline checkout', foremanModel,
    })
    const { rows: [pendingRow] } = await pool.query('SELECT state FROM thread_checkout_attempts WHERE attempt_id=$1', [c.attemptId])
    assert.equal(pendingRow?.state, 'pending')

    wakes.length = 0
    const reconnect = await applyDeviceSessionReport(p.deviceId, {
      state: 'connected',
      socketId: randomUUID(),
      at: new Date(Date.now() + 5_000).toISOString(),
    })
    assert.deepEqual(reconnect, { applied: true })
    assert.ok(wakes.includes(p.deviceId), 'reconnect must wake device when pending checkouts exist')

    await ackCheckout(p.deviceId, p.token, c.attemptId, 'ready', 204)
    await postForemanAction({ action: 'finish', attemptId: c.attemptId, result: { kind: 'answer', text: 'Done' } })
  })

  await t.test('4. strict 403 isolation for malformed queries, unpaired tokens, other users, and cloud-scoped tokens', async () => {
    const d = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Isolation test', foremanModel,
    })
    // Both checkoutAttempt and runId -> 403
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${d.attemptId}&runId=${randomUUID()}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)
    // Missing startupRepository -> 403
    await mintCheckoutToken(p.deviceId, p.token, `checkoutAttempt=${d.attemptId}`, 403)
    // Non-canonical uppercase repository key -> 403
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${d.attemptId}&startupRepository=${encodeURIComponent(repoAKey.toUpperCase())}`, 403)

    // Unpaired second token on the same account is refused everywhere for threadCheckout.
    const unpairedToken = await issueDeviceToken(p.id)
    assert.equal((await readCommands(p.deviceId, unpairedToken)).threadCheckout, undefined)
    await ackCheckout(p.deviceId, unpairedToken, d.attemptId, 'ready', 403)
    await mintCheckoutToken(p.deviceId, unpairedToken,
      `checkoutAttempt=${d.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)

    // Cloud-scoped device token is rejected on a local device across commands, ack, and github-token.
    const scopedToken = `synthetic-scoped-${randomUUID()}`
    await pool.query(
      'INSERT INTO device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId") VALUES ($1,$2,$3,$4,$5)',
      [randomUUID(), p.id, hashDeviceToken(scopedToken), p.deviceId, p.workspaceId],
    )
    await readCommands(p.deviceId, scopedToken, { [THREAD_WORKTREES_HEADER]: '1' }, 401)
    await ackCheckout(p.deviceId, scopedToken, d.attemptId, 'ready', 401)
    await mintCheckoutToken(p.deviceId, scopedToken,
      `checkoutAttempt=${d.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 401)

    // Another user cannot touch p.deviceId.
    await readCommands(p.deviceId, other.token, { [THREAD_WORKTREES_HEADER]: '1' }, 404)
    await ackCheckout(p.deviceId, other.token, d.attemptId, 'ready', 404)
    await mintCheckoutToken(p.deviceId, other.token,
      `checkoutAttempt=${d.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)

    // Disabled local device cannot ack threadCheckout (403 on route and no-op in DB CTE).
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [p.deviceId])
    try {
      await ackCheckout(p.deviceId, p.token, d.attemptId, 'ready', 403)
      assert.deepEqual(
        await ackThreadCheckout(pool, { ownerId: p.id, deviceId: p.deviceId, attemptId: d.attemptId, state: 'ready' }),
        { updated: false, hasMorePending: false },
      )
      const { rows: [stillPending] } = await pool.query('SELECT state FROM thread_checkout_attempts WHERE attempt_id=$1', [d.attemptId])
      assert.equal(stillPending.state, 'pending')
    } finally {
      await pool.query('UPDATE devices SET enabled=true WHERE id=$1', [p.deviceId])
    }

    await ackCheckout(p.deviceId, p.token, d.attemptId, 'ready', 204)
    await postForemanAction({ action: 'finish', attemptId: d.attemptId, result: { kind: 'answer', text: 'Done' } })
  })

  await t.test('5. policy revocation, branch drift, and suspended workspace membership never wedge valid checkouts', async () => {
    const { id: teamWs } = await seedWorkspace(pool, other.id, [
      { userId: other.id, role: 'admin' },
      { userId: p.id, role: 'member' },
    ])
    workspaces.push(teamWs)
    await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [teamWs])
    const teamBot = await seedBoundBot(pool, teamWs, p.id)
    const { rows: [teamBotRow] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [teamBot])
    await saveEnvironment(other.id, {
      workspaceId: teamWs,
      id: teamBotRow.environmentId,
      revision: 1,
      name: 'Team Env',
      configuration: {
        runtime: 'local',
        harness: 'codex',
        repositoryKeys: [repoAKey],
        variables: {},
        setup: { command: '', copyFiles: [], approved: false },
      },
      repositories: [{ key: repoAKey, clone: 'start', baseBranch: 'main', primary: true }],
    })
    await seedWorkerAssignments(pool, { ownerId: p.id, workspaceId: teamWs }, {
      harness: 'codex',
      model: 'gpt-5-codex',
      source: { kind: 'api_key', keyId: key.id },
      place: 'device',
      deviceId: p.deviceId,
      agentId: p.agents.codex,
    })
    const teamOwner = { ownerId: p.id, workspaceId: teamWs }
    const teamMenu = await deviceModelMenu(teamOwner, teamBot)
    assert.ok(teamMenu?.current.id)

    // 5a: Restrict Workspace 1 policy after enqueue -> E fails on read and advances immediately to F (team workspace).
    const e = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Policy revoked thread', foremanModel,
    })
    const f = await startFactoryThreadWithAttempt(teamOwner, {
      expectedOwnerId: p.id, expectedWorkspaceId: teamWs, requestId: randomUUID(), botId: teamBot,
      message: 'Valid team thread', foremanModel: { id: teamMenu.current.id },
    })
    const policy1 = await saveWorkspaceRepositoryPolicy(p.id, {
      workspaceId: p.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [repoBKey],
    })
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${e.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)
    const nextAfterRevoke = await readCommands(p.deviceId, p.token)
    assert.equal(nextAfterRevoke.threadCheckout?.attemptId, f.attemptId)
    const { rows: [failedE] } = await pool.query('SELECT state FROM thread_checkout_attempts WHERE attempt_id=$1', [e.attemptId])
    assert.equal(failedE.state, 'failed')
    await ackCheckout(p.deviceId, p.token, f.attemptId, 'ready', 204)
    await saveWorkspaceRepositoryPolicy(p.id, {
      workspaceId: p.workspaceId, revision: policy1.revision, mode: 'inherit', repositoryKeys: [],
    })

    // 5b: Base branch changed after enqueue -> 403 on token and marked failed on read.
    const g = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Branch changed thread', foremanModel,
    })
    envRevision = await saveMainEnv(envRevision, 'release/2')
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${g.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout, undefined)
    const { rows: [failedG] } = await pool.query('SELECT state FROM thread_checkout_attempts WHERE attempt_id=$1', [g.attemptId])
    assert.equal(failedG.state, 'failed')
    envRevision = await saveMainEnv(envRevision, 'main')

    // 5c: Suspended membership in Team Workspace never blocks Workspace 1 on the same device.
    const h = await startFactoryThreadWithAttempt(teamOwner, {
      expectedOwnerId: p.id, expectedWorkspaceId: teamWs, requestId: randomUUID(), botId: teamBot,
      message: 'Suspended team thread', foremanModel: { id: teamMenu.current.id },
    })
    const i = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Healthy personal thread', foremanModel,
    })
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [teamWs, p.id])
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, i.attemptId)
    await ackCheckout(p.deviceId, p.token, i.attemptId, 'ready', 204)
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout, undefined)
    await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [teamWs, p.id])
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, h.attemptId)
    await ackCheckout(p.deviceId, p.token, h.attemptId, 'ready', 204)

    for (const attemptId of [e.attemptId, f.attemptId, g.attemptId, h.attemptId, i.attemptId]) {
      await postForemanAction({ action: 'finish', attemptId, result: { kind: 'answer', text: 'Done' } })
    }
  })

  await t.test('6. unconfigured worker and cloud worker guards create zero checkouts and never block Q&A', async () => {
    const noWorker = await person('no-worker')
    workspaces.push(noWorker.workspaceId)
    await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [noWorker.workspaceId])
    const { rows: [nwBot] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [noWorker.botId])
    await recordPushGrant(pool, noWorker.id, repoAKey, '9200002')
    await connectGitHub(stub, noWorker.id, '9200002', [repoAName])
    await saveEnvironment(noWorker.id, {
      workspaceId: noWorker.workspaceId,
      id: nwBot.environmentId,
      revision: 1,
      name: 'No Worker Env',
      configuration: { runtime: 'any', harness: 'codex', repositoryKeys: [repoAKey], variables: {}, setup: { command: '', copyFiles: [], approved: false } },
      repositories: [{ key: repoAKey, clone: 'start', baseBranch: 'main', primary: true }],
    })
    await pair(noWorker.token, noWorker.deviceId)
    await applyDeviceSessionReport(noWorker.deviceId, { state: 'connected', socketId: randomUUID(), at: new Date().toISOString() })
    await postForemanAction({ action: 'configure', model: 'qwen', models: ['qwen'] }, noWorker.token, noWorker.deviceId)
    const nwOwner = { ownerId: noWorker.id, workspaceId: noWorker.workspaceId }
    const nwModel = (await deviceModelMenu(nwOwner, noWorker.botId))!.current.id

    // No worker configured -> direct Q&A still succeeds, 0 checkout attempts.
    const qaOnly = await startFactoryThreadWithAttempt(nwOwner, {
      expectedOwnerId: noWorker.id, expectedWorkspaceId: noWorker.workspaceId, requestId: randomUUID(),
      botId: noWorker.botId, message: 'Just asking a question', foremanModel: { id: nwModel },
    })
    assert.equal((await pool.query('SELECT 1 FROM thread_checkout_attempts WHERE attempt_id=$1', [qaOnly.attemptId])).rowCount, 0)

    // Cloud worker assigned -> 0 checkout attempts and 0 cloud_machines created.
    const nwKey = await addKey(noWorker.id, 'openai', ['gpt-5-codex'])
    await seedWorkerAssignments(pool, nwOwner, {
      harness: 'codex', model: 'gpt-5-codex', source: { kind: 'api_key', keyId: nwKey.id }, place: 'cloud',
    })
    const cloudThread = await startFactoryThreadWithAttempt(nwOwner, {
      expectedOwnerId: noWorker.id, expectedWorkspaceId: noWorker.workspaceId, requestId: randomUUID(),
      botId: noWorker.botId, message: 'Cloud worker thread', foremanModel: { id: nwModel },
    })
    assert.equal((await pool.query('SELECT 1 FROM thread_checkout_attempts WHERE attempt_id=$1', [cloudThread.attemptId])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM cloud_machines WHERE "ownerId"=$1', [noWorker.id])).rowCount, 0)
  })

  await t.test('7. claim race tolerance, conflicting run cancellation, and Turn 2 checkoutReady', async () => {
    const j = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Queued race test', foremanModel,
    })
    // A queued run on the SAME device with worktreePath IS NULL AND sessionId IS NULL allows checkout to finish first.
    const queuedRunId = await seedWorkRun(pool, {
      userId: p.id, workspaceId: p.workspaceId, botId: p.botId, threadId: j.threadId,
      deviceId: p.deviceId, agentId: p.agents.codex, status: 'queued',
    })
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, j.attemptId)
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${j.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 200)

    // Once that run starts (status='running' / worktreePath set), token minting fails closed (403) and GET /commands cancels checkout.
    await pool.query(`UPDATE agent_runs SET status='running', "worktreePath"='/tmp/wt', "sessionId"='sess-1' WHERE id=$1`, [queuedRunId])
    await mintCheckoutToken(p.deviceId, p.token,
      `checkoutAttempt=${j.attemptId}&startupRepository=${encodeURIComponent(repoAKey)}`, 403)
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout, undefined)
    const { rows: [cancelledJ] } = await pool.query('SELECT state, settled_at FROM thread_checkout_attempts WHERE attempt_id=$1', [j.attemptId])
    assert.equal(cancelledJ.state, 'cancelled')
    assert.ok(cancelledJ.settled_at instanceof Date)
    await postForemanAction({ action: 'finish', attemptId: j.attemptId, result: { kind: 'answer', text: 'Done' } })

    // Turn 1 checkout acked ready -> Turn 2 worker delegation -> claim returns projectEnvironment.checkoutReady === true.
    const k = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Implement feature K', foremanModel,
    })
    assert.equal((await readCommands(p.deviceId, p.token)).threadCheckout?.attemptId, k.attemptId)
    await ackCheckout(p.deviceId, p.token, k.attemptId, 'ready', 204)
    await postForemanAction({ action: 'finish', attemptId: k.attemptId, result: { kind: 'execution', text: 'Implement K across repos' } })
    const { rows: [workerRun] } = await pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE thread_id=$1 AND "userId"=$2 ORDER BY "createdAt" DESC LIMIT 1`,
      [k.threadId, p.id],
    )
    assert.ok(workerRun, 'delegation must enqueue a local worker run')

    const claimRes = await postClaim(new Request(`${base}${p.deviceId}/runs/${workerRun.id}/claim`, {
      method: 'POST',
      headers: headers(p.token, {
        [CLIENT_VERSION_HEADER_NAME]: '0.0.456',
        [REPO_ORIGIN_HEADER]: '1',
        [RUN_INPUT_CONTEXT_HEADER]: '1',
        [MODEL_CREDENTIAL_HEADER]: '1',
        [MODEL_GATEWAY_LOOPBACK_HEADER]: '1',
        [PROJECT_ENVIRONMENT_HEADER]: '1',
        [ENVIRONMENT_REPOSITORIES_HEADER]: '1',
        [STANDALONE_THREAD_HEADER]: '1',
        [STANDALONE_PRELAUNCH_HEADER]: '1',
        [THREAD_WORKTREES_HEADER]: '1',
      }),
    }), { params: Promise.resolve({ deviceId: p.deviceId, runId: workerRun.id }) })
    const claimJson = await claimRes.json()
    assert.equal(claimRes.status, 200, JSON.stringify(claimJson))
    const assignment = runAssignmentSchema.parse(claimJson)
    assert.equal(assignment.projectEnvironment?.threadScoped, true)
    assert.equal(assignment.projectEnvironment?.checkoutReady, true)
    assert.deepEqual(assignment.projectEnvironment?.startupRepositories, [
      { key: repoBKey, baseBranch: 'release/1' },
    ])
    // Clean up leased run so device stays clean.
    await pool.query(`UPDATE agent_runs SET status='succeeded', "finishedAt"=now() WHERE id=$1`, [workerRun.id])
  })

  await t.test('8. device removal cancels pending thread checkouts cleanly', async () => {
    const removableDeviceId = randomUUID()
    const removableAgentId = randomUUID()
    await pool.query(
      `INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt")
       VALUES ($1,$2,'Removable','local',true,$3,now(),$4,now())`,
      [removableDeviceId, p.id, DAEMON_PROTOCOL_VERSION, JSON.stringify([{ harness: 'codex', installed: true, toolApproval: true }])],
    )
    await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,\'codex\',\'rm-codex\')',
      [removableAgentId, p.id, removableDeviceId])

    const l = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, message: 'Removable device checkout', foremanModel,
    }, {
      machine: { kind: 'device', deviceId: removableDeviceId, agentId: removableAgentId },
    })
    const { rows: [beforeRemove] } = await pool.query('SELECT state FROM thread_checkout_attempts WHERE attempt_id=$1', [l.attemptId])
    assert.equal(beforeRemove.state, 'pending')

    await removeOwnedDevice(p.id, removableDeviceId)
    const { rows: [afterRemove] } = await pool.query('SELECT state, settled_at FROM thread_checkout_attempts WHERE attempt_id=$1', [l.attemptId])
    assert.equal(afterRemove.state, 'cancelled')
    assert.ok(afterRemove.settled_at instanceof Date)
    await postForemanAction({ action: 'finish', attemptId: l.attemptId, result: { kind: 'answer', text: 'Done' } })
  })

  await t.test('9. Bot Home child thread freezes start repositories and enqueues checkout', async () => {
    const home = await startFactoryThreadWithAttempt(owner, {
      ...identity, requestId: randomUUID(), botId: p.botId, surface: 'bot', message: 'Kick off a work thread from Bot Home', foremanModel,
    })
    // Bot Home itself does not create a checkout attempt before spawning a child work thread.
    assert.equal((await pool.query('SELECT 1 FROM thread_checkout_attempts WHERE attempt_id=$1', [home.attemptId])).rowCount, 0)

    wakes.length = 0
    await postForemanAction({
      action: 'finish',
      attemptId: home.attemptId,
      result: { kind: 'execution', text: 'Build this in the work thread' },
    })
    const { rows: [childTurn] } = await pool.query<{ attempt_id: string; thread_id: string; settings: { repositories?: unknown[] } }>(
      `SELECT attempt_id, thread_id, settings FROM factory_thread_turns
       WHERE owner_id=$1 AND thread_id<>$2 ORDER BY created_at DESC LIMIT 1`,
      [p.id, home.threadId],
    )
    assert.ok(childTurn)
    assert.deepEqual(childTurn.settings.repositories, [
      { key: repoAKey, baseBranch: 'main' },
      { key: repoBKey, baseBranch: 'release/1' },
    ])
    const { rows: [childCheckout] } = await pool.query<{ device_id: string; state: string; repositories: unknown[] }>(
      'SELECT device_id, state, repositories FROM thread_checkout_attempts WHERE attempt_id=$1',
      [childTurn.attempt_id],
    )
    assert.equal(childCheckout?.device_id, p.deviceId)
    assert.equal(childCheckout?.state, 'pending')
    assert.deepEqual(childCheckout?.repositories, [
      { key: repoAKey, baseBranch: 'main' },
      { key: repoBKey, baseBranch: 'release/1' },
    ])
    assert.ok(wakes.includes(p.deviceId))

    await ackCheckout(p.deviceId, p.token, childTurn.attempt_id, 'ready', 204)
    await pool.query(`UPDATE agent_runs SET status='succeeded', "finishedAt"=now() WHERE thread_id=$1`, [childTurn.thread_id])
  })

  await t.test('10. Blocker B threadFilesRoute preserves all 5 real git statuses and partial unavailable failures', async () => {
    httpSession = { userId: p.id, workspaceId: p.workspaceId }
    const execution = {
      repositoryKey: repoAKey,
      environment: {
        id: envId,
        revision: envRevision,
        threadScoped: true,
        repositoryKeys: [repoAKey, repoBKey],
      },
    }
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const fetchFiles = async (
      runId: string,
      options?: Parameters<typeof threadFilesRoute>[3],
    ) => {
      const req = new Request(`https://install.test/mikka/api/threads/${runId}/files`)
      const res = await runRequestScope(createRequestScope(req), () => threadFilesRoute(req, pool, runId, options))
      return { status: res.status, body: await res.json() }
    }

    // Case 10a: Structured repositoryChanges with all 5 statuses + partial unavailable failure.
    const partialRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'succeeded',
      agentDefinition: { projectExecution: execution } as never,
      report: {
        filesChanged: [
          `${repoAName}/added.ts`,
          `${repoAName}/modified.ts`,
          `${repoAName}/deleted.ts`,
          `${repoAName}/untracked.ts`,
          `${repoAName}/renamed.ts`,
        ],
        knownIssues: [`File changes unavailable for ${repoBName}`],
        repositoryChanges: {
          files: [
            { repositoryKey: repoAKey, path: 'added.ts', status: 'added' },
            { repositoryKey: repoAKey, path: 'modified.ts', status: 'modified' },
            { repositoryKey: repoAKey, path: 'deleted.ts', status: 'deleted' },
            { repositoryKey: repoAKey, path: 'untracked.ts', status: 'untracked' },
            { repositoryKey: repoAKey, path: 'renamed.ts', status: 'renamed' },
          ],
          unavailable: [repoBKey],
        },
      } as never,
    })
    const partial = await fetchFiles(partialRunId)
    assert.equal(partial.status, 200, JSON.stringify(partial.body))
    assert.deepEqual(partial.body, {
      repositories: [
        {
          repoId: deriveRepositoryScopeId(partialRunId, repoAKey),
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: null,
          isPrimary: true,
          available: true,
        },
        {
          repoId: deriveRepositoryScopeId(partialRunId, repoBKey),
          repositoryKey: repoBKey,
          name: repoBName,
          baseBranch: null,
          isPrimary: false,
          available: false,
        },
      ],
      files: [
        { repositoryKey: repoAKey, path: 'added.ts', status: 'added', committed: false },
        { repositoryKey: repoAKey, path: 'modified.ts', status: 'modified', committed: false },
        { repositoryKey: repoAKey, path: 'deleted.ts', status: 'deleted', committed: false },
        { repositoryKey: repoAKey, path: 'untracked.ts', status: 'untracked', committed: false },
        { repositoryKey: repoAKey, path: 'renamed.ts', status: 'renamed', committed: false },
      ],
      unavailable: [repoBKey],
      source: 'report',
    })

    // Case 10b: All repositories failed -> HTTP 404.
    const allFailedRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'succeeded',
      agentDefinition: { projectExecution: execution } as never,
      report: {
        filesChanged: [],
        knownIssues: [`File changes unavailable for ${repoAName}`, `File changes unavailable for ${repoBName}`],
        repositoryChanges: {
          files: [],
          unavailable: [repoAKey, repoBKey],
        },
      } as never,
    })
    const allFailed = await fetchFiles(allFailedRunId)
    assert.equal(allFailed.status, 404, JSON.stringify(allFailed.body))

    // Case 10c: Legacy report without repositoryChanges still preserves partial unavailable.
    const legacyPartialRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'succeeded',
      agentDefinition: { projectExecution: execution } as never,
      report: {
        filesChanged: [`${repoAName}/legacy.ts`],
        knownIssues: [`File changes unavailable for ${repoBName}`],
      } as never,
    })
    const legacyPartial = await fetchFiles(legacyPartialRunId)
    assert.equal(legacyPartial.status, 200, JSON.stringify(legacyPartial.body))
    assert.deepEqual(legacyPartial.body, {
      repositories: [
        {
          repoId: deriveRepositoryScopeId(legacyPartialRunId, repoAKey),
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: null,
          isPrimary: true,
          available: true,
        },
        {
          repoId: deriveRepositoryScopeId(legacyPartialRunId, repoBKey),
          repositoryKey: repoBKey,
          name: repoBName,
          baseBranch: null,
          isPrimary: false,
          available: false,
        },
      ],
      files: [{ repositoryKey: repoAKey, path: 'legacy.ts', status: 'modified', committed: false }],
      unavailable: [repoBKey],
      source: 'report',
    })

    // Case 10d: Single-repo thread emits repositories.length === 1 with real deviceRepoId.
    const singleRepoId = (await pool.query<{ id: string }>(
      `INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl","baseBranch")
       VALUES($1,$2,$3,$4,$5,'main')
       ON CONFLICT ("deviceId","repoPath") DO UPDATE SET "baseBranch"='main'
       RETURNING id`,
      [randomUUID(), p.id, p.deviceId, repoAKey, `https://github.com/${repoAName}.git`],
    )).rows[0]!.id
    const singleRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'succeeded',
      report: { filesChanged: ['src/only.ts'] } as never,
    })
    await pool.query(`UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1`, [singleRunId, singleRepoId])
    const singleRes = await fetchFiles(singleRunId)
    assert.equal(singleRes.status, 200, JSON.stringify(singleRes.body))
    assert.deepEqual(singleRes.body, {
      repositories: [
        {
          repoId: singleRepoId,
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: 'main',
          isPrimary: true,
          available: true,
        },
      ],
      files: [{ repositoryKey: repoAKey, path: 'src/only.ts', status: 'modified', committed: false }],
      source: 'report',
    })

    // Case 10e: Live running E2B multi-repo sandbox queries primary + sibling worktrees cleanly and handles partial failures.
    const liveThreadId = randomUUID()
    const livePrimaryWorktree = `/home/user/.mikka/worktrees/.threads/${liveThreadId}/${repoAName}`
    const liveSiblingWorktree = `/home/user/.mikka/worktrees/.threads/${liveThreadId}/${repoBName}`
    const liveRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'running',
      agentDefinition: {
        projectExecution: execution,
        projectEnvironment: {
          id: envId,
          revision: envRevision,
          threadScoped: true,
          startupRepositories: [
            { key: repoAKey, baseBranch: 'main' },
            { key: repoBKey, baseBranch: 'develop' },
          ],
        },
      } as never,
    })
    await pool.query(
      `INSERT INTO threads(id, workspace_id, owner_id, bot_id, environment_id) VALUES($1,$2,$3,$4,$5)`,
      [liveThreadId, p.workspaceId, p.id, p.botId, envId],
    )
    await pool.query(
      `UPDATE agent_runs SET "deviceRepoId"=$2, "worktreePath"=$3, thread_id=$4 WHERE id=$1`,
      [liveRunId, singleRepoId, livePrimaryWorktree, liveThreadId],
    )
    await pool.query(
      `INSERT INTO thread_machines("runId","workspaceId","ownerId","sandboxId","snapshotId","operationId",state,"deviceId",epoch)
       VALUES($1,$2,$3,$4,'custom-snapshot',$5,'running',$6,1)`,
      [liveRunId, p.workspaceId, p.id, `sandbox-${liveRunId}`, randomUUID(), p.deviceId],
    )

    const seenCwds: string[] = []
    const liveFull = await fetchFiles(liveRunId, {
      readLive: async () => ({
        run: async (_cmd, opts) => {
          seenCwds.push(opts.cwd)
          if (opts.cwd === livePrimaryWorktree) {
            return { exitCode: 0, stdout: 'M  src/a.ts\0?? src/new.ts\0M  .git/HEAD\0' }
          }
          if (opts.cwd === liveSiblingWorktree) {
            return { exitCode: 0, stdout: 'A  api/added.ts\0R  api/to.ts\0api/from.ts\0' }
          }
          throw Object.assign(new Error('unexpected cwd'), { name: 'CommandExitError', exitCode: 128 })
        },
      }),
    })
    assert.equal(liveFull.status, 200, JSON.stringify(liveFull.body))
    assert.deepEqual(seenCwds, [livePrimaryWorktree, liveSiblingWorktree])
    assert.deepEqual(liveFull.body, {
      repositories: [
        {
          repoId: singleRepoId,
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: 'main',
          isPrimary: true,
          available: true,
        },
        {
          repoId: deriveRepositoryScopeId(singleRepoId, repoBKey),
          repositoryKey: repoBKey,
          name: repoBName,
          baseBranch: 'develop',
          isPrimary: false,
          available: true,
        },
      ],
      files: [
        { repositoryKey: repoAKey, path: 'src/a.ts', status: 'modified', committed: false },
        { repositoryKey: repoAKey, path: 'src/new.ts', status: 'untracked', committed: false },
        { repositoryKey: repoBKey, path: 'api/added.ts', status: 'added', committed: false },
        { repositoryKey: repoBKey, path: 'api/to.ts', status: 'renamed', committed: false },
      ],
      source: 'live',
    })

    // Partial live failure marks only the failed sibling unavailable (never fabricates a clean repo).
    const livePartial = await fetchFiles(liveRunId, {
      readLive: async () => ({
        run: async (_cmd, opts) => {
          if (opts.cwd === livePrimaryWorktree) return { exitCode: 0, stdout: 'M  src/a.ts\0' }
          throw Object.assign(new Error('missing sibling'), { name: 'CommandExitError', exitCode: 128 })
        },
      }),
    })
    assert.equal(livePartial.status, 200, JSON.stringify(livePartial.body))
    assert.deepEqual(livePartial.body, {
      repositories: [
        {
          repoId: singleRepoId,
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: 'main',
          isPrimary: true,
          available: true,
        },
        {
          repoId: deriveRepositoryScopeId(singleRepoId, repoBKey),
          repositoryKey: repoBKey,
          name: repoBName,
          baseBranch: 'develop',
          isPrimary: false,
          available: false,
        },
      ],
      files: [{ repositoryKey: repoAKey, path: 'src/a.ts', status: 'modified', committed: false }],
      unavailable: [repoBKey],
      source: 'live',
    })

    // Neutral-workspace live sandbox derives both repo paths from .workspace parent directory.
    const neutralRepoId = randomUUID()
    const neutralThreadId = randomUUID()
    const neutralWorktree = `/home/user/.mikka/worktrees/.threads/${neutralThreadId}/.workspace`
    await pool.query(
      `INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl")
       VALUES($1,$2,$3,$4,NULL)`,
      [neutralRepoId, p.id, p.deviceId, `thread:${neutralThreadId}`],
    )
    const neutralRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'running',
      agentDefinition: {
        projectExecution: {
          environment: { id: envId, revision: envRevision, threadScoped: true, repositoryKeys: [repoAKey, repoBKey] },
        },
      } as never,
    })
    await pool.query(
      `INSERT INTO threads(id, workspace_id, owner_id, bot_id, environment_id) VALUES($1,$2,$3,$4,$5)`,
      [neutralThreadId, p.workspaceId, p.id, p.botId, envId],
    )
    await pool.query(
      `UPDATE agent_runs SET "deviceRepoId"=$2, "worktreePath"=$3, thread_id=$4 WHERE id=$1`,
      [neutralRunId, neutralRepoId, neutralWorktree, neutralThreadId],
    )
    await pool.query(
      `INSERT INTO thread_machines("runId","workspaceId","ownerId","sandboxId","snapshotId","operationId",state,"deviceId",epoch)
       VALUES($1,$2,$3,$4,'custom-snapshot',$5,'running',$6,1)`,
      [neutralRunId, p.workspaceId, p.id, `sandbox-${neutralRunId}`, randomUUID(), p.deviceId],
    )
    const neutralCwds: string[] = []
    const neutralLive = await fetchFiles(neutralRunId, {
      readLive: async () => ({
        run: async (_cmd, opts) => {
          neutralCwds.push(opts.cwd)
          return { exitCode: 0, stdout: opts.cwd.endsWith(repoAName) ? 'D  old.ts\0' : 'M  svc.ts\0' }
        },
      }),
    })
    assert.equal(neutralLive.status, 200, JSON.stringify(neutralLive.body))
    assert.deepEqual(neutralCwds, [
      `/home/user/.mikka/worktrees/.threads/${neutralThreadId}/${repoAName}`,
      `/home/user/.mikka/worktrees/.threads/${neutralThreadId}/${repoBName}`,
    ])
    assert.deepEqual(neutralLive.body, {
      repositories: [
        {
          repoId: deriveRepositoryScopeId(neutralRepoId, repoAKey),
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: null,
          isPrimary: false,
          available: true,
        },
        {
          repoId: deriveRepositoryScopeId(neutralRepoId, repoBKey),
          repositoryKey: repoBKey,
          name: repoBName,
          baseBranch: null,
          isPrimary: false,
          available: true,
        },
      ],
      files: [
        { repositoryKey: repoAKey, path: 'old.ts', status: 'deleted', committed: false },
        { repositoryKey: repoBKey, path: 'svc.ts', status: 'modified', committed: false },
      ],
      source: 'live',
    })

    // Non-threadScoped startupRepositories must stay strictly single-repo on GET /api/threads/:runId/files.
    const nonThreadScopedRunId = await seedWorkRun(pool, {
      userId: p.id,
      workspaceId: p.workspaceId,
      botId: p.botId,
      deviceId: p.deviceId,
      agentId: p.agents.codex,
      status: 'completed',
      agentDefinition: {
        projectEnvironment: {
          id: envId,
          revision: envRevision,
          threadScoped: false,
          startupRepositories: [
            { key: repoAKey, baseBranch: 'main' },
            { key: repoBKey, baseBranch: 'develop' },
          ],
        },
      } as never,
    })
    await pool.query(
      `UPDATE agent_runs SET "deviceRepoId"=$2, report=$3 WHERE id=$1`,
      [nonThreadScopedRunId, singleRepoId, { filesChanged: ['src/single-only.ts'] }],
    )
    const nonThreadScopedRes = await fetchFiles(nonThreadScopedRunId)
    assert.equal(nonThreadScopedRes.status, 200, JSON.stringify(nonThreadScopedRes.body))
    assert.deepEqual(nonThreadScopedRes.body, {
      repositories: [
        {
          repoId: singleRepoId,
          repositoryKey: repoAKey,
          name: repoAName,
          baseBranch: 'main',
          isPrimary: true,
          available: true,
        },
      ],
      files: [{ repositoryKey: repoAKey, path: 'src/single-only.ts', status: 'modified', committed: false }],
      source: 'report',
    })

    // Live sandbox path containment: paths outside .threads/<threadId> or resolving to / must NEVER probe sibling cwds.
    const unsafePrimaryPaths = [
      `/${repoAName}`,
      `/home/user/${repoAName}`,
      `/home/user/.mikka/worktrees/.threads/${randomUUID()}/${repoAName}`,
      `/home/user/.mikka/worktrees/.threads/${liveThreadId}/../${liveThreadId}/${repoAName}`,
    ]
    for (const unsafePath of unsafePrimaryPaths) {
      await pool.query(`UPDATE agent_runs SET "worktreePath"=$2 WHERE id=$1`, [liveRunId, unsafePath])
      const probed: string[] = []
      const res = await fetchFiles(liveRunId, {
        readLive: async () => ({
          run: async (_cmd, opts) => {
            probed.push(opts.cwd)
            if (opts.cwd === unsafePath) return { exitCode: 0, stdout: 'M  src/a.ts\0' }
            throw new Error(`unexpected sibling probe at ${opts.cwd}`)
          },
        }),
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.deepEqual(probed, [unsafePath], `unsafe path ${unsafePath} must not derive a sibling cwd`)
      assert.deepEqual(res.body, {
        repositories: [
          {
            repoId: singleRepoId,
            repositoryKey: repoAKey,
            name: repoAName,
            baseBranch: 'main',
            isPrimary: true,
            available: true,
          },
          {
            repoId: deriveRepositoryScopeId(singleRepoId, repoBKey),
            repositoryKey: repoBKey,
            name: repoBName,
            baseBranch: 'develop',
            isPrimary: false,
            available: false,
          },
        ],
        files: [{ repositoryKey: repoAKey, path: 'src/a.ts', status: 'modified', committed: false }],
        unavailable: [repoBKey],
        source: 'live',
      })
    }

    // Neutral worktree at '/.workspace' must never derive '/<owner>/<name>' and falls through cleanly.
    await pool.query(`UPDATE agent_runs SET "worktreePath"='/.workspace' WHERE id=$1`, [neutralRunId])
    const rootProbed: string[] = []
    const rootNeutral = await fetchFiles(neutralRunId, {
      readLive: async () => ({
        run: async (_cmd, opts) => {
          rootProbed.push(opts.cwd)
          throw new Error(`unexpected probe at ${opts.cwd}`)
        },
      }),
    })
    assert.deepEqual(rootProbed, [])
    assert.equal(rootNeutral.status, 404)
  })
})
