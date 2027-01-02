import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { normalizeRepository } from '@mikka/protocol/repository'
import { ActionFailureError } from '../lib/action-error'
import { enterprisePrincipal } from '../lib/enterprise/principal'
import { GitHubAccessError } from '../lib/github/user-access-error'
import { tokenWorkspace } from '../lib/tokens/principal'
import { gatewayCatalog } from './support/gateway-catalog'
import { connectGitHub, githubAppStub, recordPushGrant } from './support/github-app-stub'
import { cleanLocalRunFixture, localRunFixture } from './support/local-run-fixture'
import { seedWorkerAssignments } from './support/worker-routing'
import { dbUrl } from './support/workspace-admin-db'

type TreeNode = { path: string; sha: string; mode: '040000' | '100644' | '100755' | '120000' | '160000'; type: 'tree' | 'blob' | 'commit'; size?: number }

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const TREE_A = '1111111111111111111111111111111111111111'
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const TREE_B = '2222222222222222222222222222222222222222'
const COMMIT_C = 'cccccccccccccccccccccccccccccccccccccccc'
const TREE_C = '3333333333333333333333333333333333333333'
const BLOB_SHA = '4444444444444444444444444444444444444444'

test('First-send & idle follow-up @file mentions: /api/mentions search, ranking, policy/auth, Foreman snippets, Worker evidence, and history metadata', { skip: !dbUrl }, async t => {
  gatewayCatalog(t)
  process.env.MIKKA_EDITION = 'community'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  const stub = githubAppStub()
  t.after(() => stub.restore())

  const server = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...server, after: () => {} } })
  const driverCalls: Array<{ threadId: string; attemptId: string }> = []
  mock.module('../lib/eve/foreman/driver.ts', {
    namedExports: {
      async driveThreadForeman(input: { threadId: string; attemptId: string }) {
        driverCalls.push({ threadId: input.threadId, attemptId: input.attemptId })
      },
    },
  })
  let httpSession: { userId: string; workspaceId: string } | null = null
  const apiAuthMod = await import('../lib/api-auth')
  mock.module('../lib/api-auth', {
    namedExports: {
      ...apiAuthMod,
      getApiSession: async () => {
        if (!httpSession) return null
        const user = { id: httpSession.userId, email: `${httpSession.userId}@example.test`, name: 'Mentions Owner', image: null }
        Object.defineProperty(user, tokenWorkspace, { value: httpSession.workspaceId })
        return { user, tokenWorkspaceId: httpSession.workspaceId }
      },
      apiWorkspaceAllowed: () => true,
    },
  })

  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
  const { GET: mentionsGet } = await import('../app/api/mentions/route')
  const { readFactoryHistory } = await import('../app/actions/_internal/agents-foreman-history')
  const { startFactoryThreadWithAttempt, replyFactoryThread } = await import('../lib/threads/foreman-intake')
  const { bindForemanSession, finishForemanTurn, readForemanTurn } = await import('../lib/threads/foreman-runtime')
  const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
  const { readFactoryInput } = await import('../lib/factory/worker-input')
  const { saveEnvironment, saveWorkspaceRepositoryPolicy } = await import('../lib/project-resources/store')
  const { createWorkspaceSecret } = await import('../lib/secrets/store')
  const { changeOrder } = await import('../lib/model-order')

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

  const { person, addKey } = await localRunFixture(pool, users, 'repo-file-mentions')
  const owner = await person('owner')
  const outsider = await person('outsider')
  workspaces.push(owner.workspaceId, outsider.workspaceId)
  await pool.query(
    `INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud'),($2,'pro','cloud')`,
    [owner.workspaceId, outsider.workspaceId],
  )
  const apiKey = await addKey(owner.id, 'openai', ['gpt-5'])
  await pool.query('UPDATE model_api_keys SET "responsesApi"=true WHERE id=$1 AND "ownerId"=$2', [apiKey.id, owner.id])
  await changeOrder(pool, { ownerId: owner.id, workspaceId: owner.workspaceId }, {
    kind: 'add',
    at: 0,
    entries: [{ harness: 'codex', model: 'gpt-5', source: { kind: 'api_key', keyId: apiKey.id } }],
  })
  await seedWorkerAssignments(pool, { ownerId: owner.id, workspaceId: owner.workspaceId }, {
    harness: 'codex',
    model: 'gpt-5',
    source: { kind: 'api_key', keyId: apiKey.id },
    place: 'device',
    deviceId: owner.deviceId,
    agentId: owner.agents.codex,
  })

  const repoAName = 'aspectly-labs/Mikka'
  const repoBName = 'aspectly-labs/Mikka-frontend'
  const repoCName = 'aspectly-labs/Unpinned-service'
  const repoAKey = normalizeRepository(`https://github.com/${repoAName}.git`).key
  const repoBKey = normalizeRepository(`https://github.com/${repoBName}.git`).key
  const repoCKey = normalizeRepository(`https://github.com/${repoCName}.git`).key

  const githubAccount = '9200001'
  const repoNames = [repoAName, repoBName, repoCName]
  for (const [name, key] of [[repoAName, repoAKey], [repoBName, repoBKey], [repoCName, repoCKey]] as const) {
    stub.install(name, { contents: 'write', pull_requests: 'write' })
    stub.allowWriter(name, githubAccount)
    await recordPushGrant(pool, owner.id, key, githubAccount)
  }
  await connectGitHub(stub, owner.id, githubAccount, repoNames)

  // Real workspace secret so snippet masking proves saved workspace secrets + credential patterns are redacted.
  const secretValue = 'super-secret-prod-token-99887766'
  await createWorkspaceSecret(owner.id, owner.workspaceId, {
    name: 'MENTIONS_TEST_SECRET',
    value: secretValue,
    kind: 'secret',
  })

  const treesByRepoId: Record<string, { commitSha: string; treeSha: string; expectedRef: string; entries: TreeNode[] }> = {
    '5000': {
      commitSha: COMMIT_A,
      treeSha: TREE_A,
      expectedRef: 'main',
      entries: [
        { path: 'README.md', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 120 },
        { path: 'docs', sha: TREE_A, mode: '040000', type: 'tree' },
        { path: 'docs/README.md', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 90 },
        { path: 'lib/auth.ts', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 400 },
        { path: 'scripts/run.sh', sha: BLOB_SHA, mode: '100755', type: 'blob', size: 80 },
        { path: '.env', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 30 },
        { path: 'link-to-readme', sha: BLOB_SHA, mode: '120000', type: 'blob', size: 10 },
        { path: 'vendor/submod', sha: BLOB_SHA, mode: '160000', type: 'commit' },
      ],
    },
    '5001': {
      commitSha: COMMIT_B,
      treeSha: TREE_B,
      expectedRef: 'release/1',
      entries: [
        { path: 'README.md', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 110 },
        { path: 'packages/client/src/composer-api.ts', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 220 },
      ],
    },
    '5002': {
      commitSha: COMMIT_C,
      treeSha: TREE_C,
      expectedRef: 'main',
      entries: [
        { path: 'README.md', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 95 },
        { path: 'unpinned.ts', sha: BLOB_SHA, mode: '100644', type: 'blob', size: 50 },
      ],
    },
  }

  const bigChunk = 'A'.repeat(10_000)
  const fileContents: Record<string, string> = {
    '5000:README.md': `# Mikka\n\`\`\`ts\nconst x = 1\n\`\`\`\nSecret=${secretValue}\nToken=ghp_1234567890abcdef1234567890abcdef1234`,
    '5000:lib/auth.ts': `export const oversized = "${bigChunk}"`,
    '5001:README.md': '# Mikka Frontend\nClient API docs',
    '5001:packages/client/src/composer-api.ts': 'export const searchRepositoryFiles = true',
  }

  let forceGitHubTree502 = false
  let forceGitHubContent502 = false
  const requestedCommitRefs: Array<{ repoId: string; ref: string }> = []
  let contentFetches = 0
  const contentFetchesByRepo: Record<string, number> = {}
  const stubFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin === 'https://api.github.com') {
      const repoMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)
      if (repoMatch) {
        const idx = repoNames.findIndex(name => name.toLowerCase() === decodeURIComponent(repoMatch[1]!).toLowerCase())
        if (idx >= 0) {
          return Response.json({ id: 5000 + idx, full_name: repoNames[idx], private: true, default_branch: 'main' })
        }
      }
      const commitMatch = /^\/repositories\/(\d+)\/commits\/(.+)$/.exec(url.pathname)
      if (commitMatch) {
        if (forceGitHubTree502) return Response.json({ message: 'Bad Gateway' }, { status: 502 })
        const repoId = commitMatch[1]!
        const ref = decodeURIComponent(commitMatch[2]!)
        requestedCommitRefs.push({ repoId, ref })
        const spec = treesByRepoId[repoId]
        if (spec) return Response.json({ sha: spec.commitSha, commit: { tree: { sha: spec.treeSha } } })
      }
      const treeMatch = /^\/repositories\/(\d+)\/git\/trees\/([0-9a-f]{40})$/.exec(url.pathname)
      if (treeMatch) {
        const spec = treesByRepoId[treeMatch[1]!]
        if (spec && spec.treeSha === treeMatch[2]) {
          return Response.json({ sha: spec.treeSha, truncated: false, tree: spec.entries })
        }
      }
      const contentMatch = /^\/repositories\/(\d+)\/contents\/(.+)$/.exec(url.pathname)
      if (contentMatch) {
        contentFetches++
        const repoId = contentMatch[1]!
        contentFetchesByRepo[repoId] = (contentFetchesByRepo[repoId] ?? 0) + 1
        if (forceGitHubContent502) return Response.json({ message: 'Bad Gateway' }, { status: 502 })
        const filePath = contentMatch[2]!.split('/').map(decodeURIComponent).join('/')
        if (repoId === '5000' && filePath === 'docs') {
          return Response.json([{ type: 'file', path: 'docs/README.md', name: 'README.md' }])
        }
        const content = fileContents[`${repoId}:${filePath}`]
        if (content === undefined) return Response.json({ message: 'Not Found' }, { status: 404 })
        const buf = Buffer.from(content, 'utf8')
        return Response.json({
          type: 'file',
          encoding: 'base64',
          size: buf.byteLength,
          content: buf.toString('base64'),
        })
      }
    }
    return stubFetch(input, init)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = stubFetch })

  const { rows: [botRow] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [owner.botId])
  assert.ok(botRow?.environmentId)
  const envId = botRow.environmentId
  const savedEnv = await saveEnvironment(owner.id, {
    workspaceId: owner.workspaceId,
    id: envId,
    revision: 1,
    name: 'Multi-repo Mentions Env',
    configuration: {
      runtime: 'local',
      harness: 'codex',
      repositoryKeys: [repoAKey, repoBKey],
      variables: {},
      setup: { command: '', copyFiles: [], approved: false },
    },
    repositories: [
      { key: repoAKey, clone: 'start', baseBranch: 'main', primary: true },
      { key: repoBKey, clone: 'start', baseBranch: 'release/1', primary: false },
    ],
  })
  assert.ok(savedEnv.revision >= 2)

  // Make outsider's environment personal so owner cannot probe it.
  const { rows: [outsiderBot] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [outsider.botId])
  assert.ok(outsiderBot?.environmentId)
  await pool.query(`UPDATE workspace_environments SET scope='personal',"ownerId"=$1 WHERE id=$2`, [outsider.id, outsiderBot.environmentId])

  const callMentions = async (userId: string, workspaceId: string, extraParams: Record<string, string>) => {
    httpSession = { userId, workspaceId }
    const params = new URLSearchParams({ workspaceId, type: 'repo_file', ...extraParams })
    const req = new Request(`https://app.aspectlylabs.com/mikka/api/mentions?${params}`)
    const scope = createRequestScope(req)
    try {
      return await runRequestScope(scope, () => mentionsGet(req))
    } finally {
      await scope.after.finish()
    }
  }

  // 1. Multi-repo search with environmentId + repositoryKeys: ranking, cross-field Mikka/README, filtering, baseBranch
  const readmeRes = await callMentions(owner.id, owner.workspaceId, {
    environmentId: envId,
    repositoryKeys: `${repoAKey},${repoBKey}`,
    q: 'README',
    limit: '25',
  })
  assert.equal(readmeRes.status, 200)
  const readmeJson = await readmeRes.json() as { type: string; items: Array<{ id: string; repositoryKey: string; repository: string; path: string }> }
  assert.equal(readmeJson.type, 'repo_file')
  assert.deepEqual(readmeJson.items.map(item => item.id), [
    `${repoAKey}::README.md`,
    `${repoBKey}::README.md`,
    `${repoAKey}::docs/README.md`,
  ])
  assert.equal(readmeJson.items[0]?.repository, 'aspectly-labs/Mikka')
  assert.equal(readmeJson.items[1]?.repository, 'aspectly-labs/Mikka-frontend')
  // Confirm baseBranch 'release/1' was passed to GitHub for repoB.
  assert.ok(requestedCommitRefs.some(call => call.repoId === '5001' && call.ref === 'release/1'))

  // Cross-field match `Mikka/README` targets Mikka's README.md specifically.
  const crossRes = await callMentions(owner.id, owner.workspaceId, {
    environmentId: envId,
    repositoryKeys: `${repoAKey},${repoBKey}`,
    q: 'Mikka/README',
  })
  assert.equal(crossRes.status, 200)
  const crossJson = await crossRes.json() as { items: Array<{ id: string }> }
  assert.deepEqual(crossJson.items.map(item => item.id), [`${repoAKey}::README.md`])

  // Empty query lists visible regular blobs (100644/100755) only — excludes .env, symlinks, submodules, and trees.
  const allRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, q: '', limit: '25' })
  assert.equal(allRes.status, 200)
  const allJson = await allRes.json() as { items: Array<{ path: string }> }
  const allPaths = allJson.items.map(item => item.path)
  assert.ok(allPaths.includes('scripts/run.sh'))
  assert.ok(!allPaths.includes('.env'))
  assert.ok(!allPaths.includes('link-to-readme'))
  assert.ok(!allPaths.includes('vendor/submod'))
  assert.ok(!allPaths.includes('docs'))

  // Limit cap respected.
  const limitedRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, q: 'README', limit: '1' })
  assert.equal(limitedRes.status, 200)
  assert.equal(((await limitedRes.json()) as { items: unknown[] }).items.length, 1)

  // Malformed repositoryKeys -> 400 VALIDATION_ERROR; unknown/other-user env -> 404; unconfigured repo -> 403; restricted policy -> 403.
  const badKeysRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, repositoryKeys: 'not-valid' })
  assert.equal(badKeysRes.status, 400)
  assert.equal(((await badKeysRes.json()) as { error: { code: string } }).error.code, 'VALIDATION_ERROR')

  const foreignEnvRes = await callMentions(owner.id, owner.workspaceId, { environmentId: outsiderBot.environmentId })
  assert.equal(foreignEnvRes.status, 404)

  const unconfiguredRepoRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, repositoryKeys: repoCKey })
  assert.equal(unconfiguredRepoRes.status, 403)

  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [repoAKey] })
  const policyDeniedRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, repositoryKeys: repoBKey })
  assert.equal(policyDeniedRes.status, 403)
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 1, mode: 'inherit', repositoryKeys: [] })

  // GitHub 502 MUST propagate as 500 — NEVER swallowed as empty!
  forceGitHubTree502 = true
  const upstreamErrRes = await callMentions(owner.id, owner.workspaceId, { environmentId: envId, q: 'README' })
  assert.equal(upstreamErrRes.status, 500)
  assert.deepEqual(await upstreamErrRes.json(), { error: 'searchFailed' })
  forceGitHubTree502 = false

  // Unconnected GitHub user returns HTTP 200 with unavailableReason: 'github_not_connected'.
  const disconnectedRes = await callMentions(outsider.id, outsider.workspaceId, { repositoryKey: repoAKey, q: 'README' })
  assert.equal(disconnectedRes.status, 200)
  assert.deepEqual(await disconnectedRes.json(), { type: 'repo_file', items: [], unavailableReason: 'github_not_connected' })

  // 2. First-send validation & acceptance (`startFactoryThreadWithAttempt`)
  const ownerScope = { ownerId: owner.id, workspaceId: owner.workspaceId }

  // Bot surface shares the unified Blueprint intake path: resolves Factory environment repos, enforces workspace policy, loads masked snippets, and propagates manifest to spawned child work threads.
  await assert.rejects(
    () => startFactoryThreadWithAttempt(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      botId: owner.botId,
      environmentId: envId,
      surface: 'bot',
      message: 'Check unconfigured repo in bot home',
      referencedFiles: [{ repositoryKey: repoCKey, path: 'unpinned.ts' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 2, mode: 'restricted', repositoryKeys: [repoAKey] })
  await assert.rejects(
    () => startFactoryThreadWithAttempt(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      botId: owner.botId,
      environmentId: envId,
      surface: 'bot',
      message: 'Check restricted repo in bot home',
      referencedFiles: [{ repositoryKey: repoBKey, path: 'README.md' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 3, mode: 'inherit', repositoryKeys: [] })

  const botHomeStart = await startFactoryThreadWithAttempt(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    botId: owner.botId,
    environmentId: envId,
    surface: 'bot',
    message: 'Check @README.md in bot home',
    referencedFiles: [{ repositoryKey: repoAKey, path: 'README.md' }],
  })
  assert.equal(botHomeStart.duplicate, false)
  const botHomeTurn = { ownerId: owner.id, workspaceId: owner.workspaceId, botId: owner.botId, threadId: botHomeStart.threadId, attemptId: botHomeStart.attemptId }
  const botHomeHostedTurn = await readForemanTurn(botHomeTurn)
  assert.ok(botHomeHostedTurn.referenceContext)
  assert.match(botHomeHostedTurn.referenceContext, /aspectly-labs\/mikka: README\.md/)
  assert.match(botHomeHostedTurn.referenceContext, /aspectly-labs\/Mikka\/README\.md:\n````\n/)
  assert.ok(!botHomeHostedTurn.referenceContext.includes(secretValue), 'workspace secret must be masked on bot_home')
  // Settle bot_home turn as execution -> spawns linked child work thread whose Worker freezes the referencedFiles manifest!
  await bindForemanSession(botHomeTurn, 'eve-session-bot-home-mentions')
  await finishForemanTurn(botHomeTurn, 'eve-session-bot-home-mentions', { kind: 'execution', text: 'Inspect README.md from Bot Home' })
  const { rows: [botChildRow] } = await pool.query<{ attempt_id: string; worker_run_id: string; task_id: string; input_digest: string | null }>(
    `SELECT f.attempt_id, f.worker_run_id, a."taskId" AS task_id, r."agentDefinition"->>'inputDigest' AS input_digest
     FROM factory_thread_turns f
     JOIN factory_attempts a ON a."runId" = f.worker_run_id
     JOIN agent_runs r ON r.id = f.worker_run_id
     WHERE f.owner_id=$1 AND f.thread_id<>$2 ORDER BY f.created_at DESC LIMIT 1`,
    [owner.id, botHomeStart.threadId],
  )
  assert.ok(botChildRow?.worker_run_id && botChildRow.input_digest)
  const botChildFrozen = await readFactoryInput(pool, botChildRow.task_id, botChildRow.input_digest)
  assert.ok(
    botChildFrozen?.inputContext.some(block => block.kind === 'evidence' && block.text.includes('aspectly-labs/mikka: README.md')),
    'Bot Home delegated child Worker must inherit referencedFiles evidence manifest',
  )
  await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [botChildRow.worker_run_id])

  // Unpinned repository in referencedFiles fails closed with projectRepositoryDenied.
  await assert.rejects(
    () => startFactoryThreadWithAttempt(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      botId: owner.botId,
      environmentId: envId,
      repositoryKeys: [repoAKey, repoBKey],
      repositoryKey: repoAKey,
      message: 'Check unpinned repo file',
      referencedFiles: [{ repositoryKey: repoCKey, path: 'unpinned.ts' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )

  // Bypass A regression: delivery='pull_request' with restricted external repositoryKey + referencedFiles MUST fail closed.
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 4, mode: 'restricted', repositoryKeys: [repoAKey, repoBKey] })
  await assert.rejects(
    () => startFactoryThreadWithAttempt(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      botId: owner.botId,
      environmentId: envId,
      repositoryKey: repoCKey,
      delivery: 'pull_request',
      message: 'External repo mention',
      referencedFiles: [{ repositoryKey: repoCKey, path: 'unpinned.ts' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 5, mode: 'inherit', repositoryKeys: [] })

  // Valid first-send with multi-repo referencedFiles (including a directory path and one missing file).
  const firstStart = await startFactoryThreadWithAttempt(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    botId: owner.botId,
    environmentId: envId,
    repositoryKeys: [repoAKey, repoBKey],
    repositoryKey: repoAKey,
    message: 'Summarize @README.md, @lib/auth.ts, and @docs',
    referencedFiles: [
      { repositoryKey: repoAKey, path: 'README.md' },
      { repositoryKey: repoAKey, path: 'lib/auth.ts' },
      { repositoryKey: repoAKey, path: 'docs' },
      { repositoryKey: repoBKey, path: 'missing-after-mention.ts' },
    ],
  })
  assert.equal(firstStart.duplicate, false)

  // 3. `GET /api/mentions?type=repo_file&threadId=...` resolves pinned repos for work threads AND bound Factory environment repos for bot_home threads while failing closed cross-workspace/policy!
  const threadMentionsRes = await callMentions(owner.id, owner.workspaceId, {
    threadId: firstStart.threadId,
    q: 'README',
  })
  assert.equal(threadMentionsRes.status, 200)
  const threadMentionsJson = await threadMentionsRes.json() as { items: Array<{ repositoryKey: string; id: string }> }
  assert.deepEqual(threadMentionsJson.items.map(item => item.id), [
    `${repoAKey}::README.md`,
    `${repoBKey}::README.md`,
    `${repoAKey}::docs/README.md`,
  ])
  assert.ok(threadMentionsJson.items.every(item => item.repositoryKey !== repoCKey))

  const foreignThreadRes = await callMentions(outsider.id, outsider.workspaceId, { threadId: firstStart.threadId, q: 'README' })
  assert.equal(foreignThreadRes.status, 404)

  const botHomeMentionsRes = await callMentions(owner.id, owner.workspaceId, { threadId: botHomeStart.threadId, q: 'README' })
  assert.equal(botHomeMentionsRes.status, 200)
  const botHomeMentionsJson = await botHomeMentionsRes.json() as { items: Array<{ repositoryKey: string; id: string }> }
  assert.deepEqual(botHomeMentionsJson.items.map(item => item.id), [
    `${repoAKey}::README.md`,
    `${repoBKey}::README.md`,
    `${repoAKey}::docs/README.md`,
  ])
  assert.ok(botHomeMentionsJson.items.every(item => item.repositoryKey !== repoCKey))
  // Cross-workspace / foreign user on bot_home MUST fail closed with 404.
  const foreignBotHomeRes = await callMentions(outsider.id, outsider.workspaceId, { threadId: botHomeStart.threadId, q: 'README' })
  assert.equal(foreignBotHomeRes.status, 404)
  // Workspace policy restriction on bot_home MUST fail closed with 403.
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 6, mode: 'restricted', repositoryKeys: [repoAKey] })
  const restrictedBotHomeRes = await callMentions(owner.id, owner.workspaceId, { threadId: botHomeStart.threadId, q: 'README' })
  assert.equal(restrictedBotHomeRes.status, 403)
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 7, mode: 'inherit', repositoryKeys: [] })

  // 4. Hosted Foreman readForemanTurn injects bounded, secret-masked snippets with dynamic code fences, handles directory arrays, and propagates 5xx.
  const turnInput = { ownerId: owner.id, workspaceId: owner.workspaceId, botId: owner.botId, threadId: firstStart.threadId, attemptId: firstStart.attemptId }
  const hostedTurn = await readForemanTurn(turnInput)
  assert.ok(hostedTurn.referenceContext)
  assert.match(hostedTurn.referenceContext, /aspectly-labs\/mikka: README\.md/)
  assert.match(hostedTurn.referenceContext, /aspectly-labs\/Mikka\/README\.md:\n````\n/)
  assert.ok(!hostedTurn.referenceContext.includes(secretValue), 'saved workspace secret MUST be masked in snippet')
  assert.ok(!hostedTurn.referenceContext.includes('ghp_1234567890abcdef1234567890abcdef1234'), 'credential pattern MUST be masked in snippet')
  assert.match(hostedTurn.referenceContext, /\[Truncated\]/, 'oversized > 8 KiB file MUST be truncated')
  assert.match(hostedTurn.referenceContext, /docs: \(content unavailable: not_file\)/, 'directory JSON array MUST degrade to not_file without throwing 502')
  assert.match(hostedTurn.referenceContext, /missing-after-mention\.ts: \(content unavailable\)/, 'GitHub 404 snippet produces explicit unavailable note')

  // GitHub 502 during snippet enrichment MUST propagate (never swallowed as content unavailable).
  forceGitHubContent502 = true
  await assert.rejects(
    () => readForemanTurn(turnInput),
    (error: unknown) => error instanceof GitHubAccessError && error.status === 502,
  )
  forceGitHubContent502 = false

  // Bypass B (read-time): tightening workspace_repository_policies after turn commit blocks snippet fetch for newly restricted repo.
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 8, mode: 'restricted', repositoryKeys: [repoAKey] })
  const repoBFetchesBefore = contentFetchesByRepo['5001'] ?? 0
  const restrictedTurn = await readForemanTurn(turnInput)
  assert.equal(contentFetchesByRepo['5001'] ?? 0, repoBFetchesBefore, 'restricted repo MUST NOT trigger GitHub content fetch')
  assert.ok(restrictedTurn.referenceContext)
  assert.match(restrictedTurn.referenceContext, /missing-after-mention\.ts: \(content unavailable: restricted by workspace policy\)/)
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 9, mode: 'inherit', repositoryKeys: [] })

  // Settle turn 1 as a direct answer so thread becomes idle for history + follow-up tests.
  await bindForemanSession(turnInput, 'eve-session-mentions-1')
  await finishForemanTurn(turnInput, 'eve-session-mentions-1', { kind: 'answer', text: 'Here is the summary.' })

  // 5. `readFactoryHistory` exposes `foreman.repositoryKeys` for idle thread @file lookup.
  const reader = {
    id: owner.id,
    [tokenWorkspace]: owner.workspaceId,
    [enterprisePrincipal]: { kind: 'session' as const, sessionId: randomUUID() },
  }
  const history = await readFactoryHistory(reader, owner.workspaceId, firstStart.threadId, async () => {
    throw new Error('unexpected native fallback on Foreman-only thread')
  })
  assert.ok('foreman' in history && history.foreman)
  assert.equal(history.foreman.target, 'foreman')
  assert.deepEqual(history.foreman.repositoryKeys, [repoAKey, repoBKey])

  const readFrozenWorkerInput = async (attemptId: string) => {
    const { rows: [row] } = await pool.query<{ run_id: string | null; task_id: string; input_digest: string | null }>(
      `SELECT f.worker_run_id AS run_id, a."taskId" AS task_id, r."agentDefinition"->>'inputDigest' AS input_digest
       FROM factory_thread_turns f
       JOIN factory_attempts a ON a."runId" = f.worker_run_id
       JOIN agent_runs r ON r.id = f.worker_run_id
       WHERE f.attempt_id=$1`,
      [attemptId],
    )
    assert.ok(row?.run_id && row.input_digest, 'Worker run must freeze worker input')
    const frozen = await readFactoryInput(pool, row.task_id, row.input_digest)
    assert.ok(frozen)
    return { runId: row.run_id, frozen }
  }

  // 6. Idle follow-up reply (`replyFactoryThread`): rejects unpinned repo, enforces tightened workspace policy (Bypass B), accepts pinned repo, clears on next turn.
  await assert.rejects(
    () => replyFactoryThread(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      threadId: firstStart.threadId,
      expectedTurnId: firstStart.attemptId,
      text: 'Check unpinned file on follow-up',
      referencedFiles: [{ repositoryKey: repoCKey, path: 'unpinned.ts' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )

  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 10, mode: 'restricted', repositoryKeys: [repoAKey] })
  await assert.rejects(
    () => replyFactoryThread(ownerScope, {
      expectedOwnerId: owner.id,
      expectedWorkspaceId: owner.workspaceId,
      requestId: randomUUID(),
      threadId: firstStart.threadId,
      expectedTurnId: firstStart.attemptId,
      text: 'Check now-restricted repo on follow-up',
      referencedFiles: [{ repositoryKey: repoBKey, path: 'packages/client/src/composer-api.ts' }],
    }),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'projectRepositoryDenied',
  )
  await saveWorkspaceRepositoryPolicy(owner.id, { workspaceId: owner.workspaceId, revision: 11, mode: 'inherit', repositoryKeys: [] })

  const replyWithFile = await replyFactoryThread(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    threadId: firstStart.threadId,
    expectedTurnId: firstStart.attemptId,
    text: 'Update @composer-api.ts',
    referencedFiles: [{ repositoryKey: repoBKey, path: 'packages/client/src/composer-api.ts' }],
  })
  assert.equal(replyWithFile.duplicate, false)
  const { rows: [turn2Row] } = await pool.query<{ attempt_id: string; settings: { referencedFiles?: unknown } }>(
    `SELECT attempt_id, settings FROM factory_thread_turns WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [firstStart.threadId],
  )
  assert.ok(turn2Row)
  assert.deepEqual(turn2Row.settings.referencedFiles, [{ repositoryKey: repoBKey, path: 'packages/client/src/composer-api.ts' }])

  // Settle turn 2 as `execution` (Worker dispatch) and verify Worker input receives { kind: 'evidence' } manifest WITHOUT fetching snippets!
  const turn2Input = { ownerId: owner.id, workspaceId: owner.workspaceId, botId: owner.botId, threadId: firstStart.threadId, attemptId: turn2Row.attempt_id }
  await bindForemanSession(turn2Input, 'eve-session-mentions-2')
  const contentFetchesBeforeWorker = contentFetches
  await finishForemanTurn(turn2Input, 'eve-session-mentions-2', { kind: 'execution', text: 'Inspect and update composer-api.ts' })
  assert.equal(contentFetches, contentFetchesBeforeWorker, 'Worker dispatch MUST NOT fetch GitHub file snippets')

  const { runId: standaloneRunId, frozen: frozenWorkerInput } = await readFrozenWorkerInput(turn2Row.attempt_id)
  const evidenceBlock = frozenWorkerInput.inputContext.find(block =>
    block.kind === 'evidence' && block.text.includes('packages/client/src/composer-api.ts'))
  assert.ok(evidenceBlock, 'Worker inputContext must include { kind: "evidence" } manifest for referencedFiles')
  assert.ok(
    frozenWorkerInput.followUpContext?.some(block =>
      block.kind === 'evidence' && block.text.includes('packages/client/src/composer-api.ts')),
    'Worker followUpContext must include { kind: "evidence" } manifest for referencedFiles',
  )

  // Complete the Worker run cleanly so turn 3 can reply to the idle thread WITHOUT referencedFiles and verify clearing.
  await pool.query(
    `UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`,
    [standaloneRunId],
  )
  await replyFactoryThread(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    threadId: firstStart.threadId,
    expectedTurnId: turn2Row.attempt_id,
    expectedLatestRunId: standaloneRunId,
    text: 'Follow up without any file mention',
  })
  const { rows: [turn3Row] } = await pool.query<{ attempt_id: string; settings: { referencedFiles?: unknown } }>(
    `SELECT attempt_id, settings FROM factory_thread_turns WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [firstStart.threadId],
  )
  assert.ok(turn3Row)
  assert.equal(turn3Row.settings.referencedFiles, undefined, 'Subsequent turn without referencedFiles MUST clear stale referencedFiles')

  // 7. Repository Factory Worker (`delivery: 'pull_request'`) start AND idle continuation both freeze { kind: 'evidence' } in inputContext + followUpContext!
  const prStart = await startFactoryThreadWithAttempt(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    botId: owner.botId,
    environmentId: envId,
    repositoryKeys: [repoAKey, repoBKey],
    repositoryKey: repoAKey,
    delivery: 'pull_request',
    message: 'Fix auth bug in @lib/auth.ts',
    referencedFiles: [{ repositoryKey: repoAKey, path: 'lib/auth.ts' }],
  })
  const prTurn1 = { ownerId: owner.id, workspaceId: owner.workspaceId, botId: owner.botId, threadId: prStart.threadId, attemptId: prStart.attemptId }
  await bindForemanSession(prTurn1, 'eve-session-pr-1')
  const fetchesBeforePr = contentFetches
  await finishForemanTurn(prTurn1, 'eve-session-pr-1', { kind: 'execution', text: 'Implement fix in lib/auth.ts' })
  assert.equal(contentFetches, fetchesBeforePr, 'Repository Worker start MUST NOT fetch GitHub file snippets')
  const { runId: prRun1Id, frozen: frozenPrStart } = await readFrozenWorkerInput(prStart.attemptId)
  assert.ok(
    frozenPrStart.inputContext.some(block => block.kind === 'evidence' && block.text.includes('lib/auth.ts')),
    'Repository Worker start inputContext must include { kind: "evidence" } manifest for referencedFiles',
  )

  // Finish run 1 and submit idle continuation with a different referenced file; verify BOTH inputContext and followUpContext receive it.
  await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [prRun1Id])
  await replyFactoryThread(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    threadId: prStart.threadId,
    expectedTurnId: prStart.attemptId,
    expectedLatestRunId: prRun1Id,
    text: 'Also update @README.md',
    referencedFiles: [{ repositoryKey: repoBKey, path: 'README.md' }],
  })
  const { rows: [prTurn2Row] } = await pool.query<{ attempt_id: string }>(
    `SELECT attempt_id FROM factory_thread_turns WHERE thread_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [prStart.threadId],
  )
  assert.ok(prTurn2Row)
  const prTurn2 = { ownerId: owner.id, workspaceId: owner.workspaceId, botId: owner.botId, threadId: prStart.threadId, attemptId: prTurn2Row.attempt_id }
  await bindForemanSession(prTurn2, 'eve-session-pr-2')
  await finishForemanTurn(prTurn2, 'eve-session-pr-2', { kind: 'execution', text: 'Update Mikka-frontend README.md' })
  const { frozen: frozenPrCont } = await readFrozenWorkerInput(prTurn2Row.attempt_id)
  assert.ok(
    frozenPrCont.inputContext.some(block => block.kind === 'evidence' && block.text.includes('aspectly-labs/mikka-frontend: README.md')),
    'Repository Worker continuation inputContext must include { kind: "evidence" } manifest',
  )
  assert.ok(
    frozenPrCont.followUpContext?.some(block => block.kind === 'evidence' && block.text.includes('aspectly-labs/mikka-frontend: README.md')),
    'Repository Worker continuation followUpContext must include { kind: "evidence" } manifest',
  )

  // 8. Local device Foreman relay (`readDeviceForemanCommand`) injects masked snippets outside withTaskWorkspace DB locks.
  const tokenId = randomUUID()
  await pool.query(
    `UPDATE devices SET enabled=true,"sessionOpenedAt"=now() WHERE id=$1`,
    [owner.deviceId],
  )
  const deviceActor = { ownerId: owner.id, deviceId: owner.deviceId, tokenId }
  await relayForeman(deviceActor, { action: 'configure', model: 'local-foreman-1', models: ['local-foreman-1'] })
  const deviceStart = await startFactoryThreadWithAttempt(ownerScope, {
    expectedOwnerId: owner.id,
    expectedWorkspaceId: owner.workspaceId,
    requestId: randomUUID(),
    botId: owner.botId,
    environmentId: envId,
    repositoryKeys: [repoAKey, repoBKey],
    repositoryKey: repoAKey,
    foremanModel: { id: `device:${owner.deviceId}:local-foreman-1` },
    message: 'Read @README.md on device foreman',
    referencedFiles: [{ repositoryKey: repoBKey, path: 'README.md' }],
  })
  const deviceJob = await readDeviceForemanCommand(deviceActor, true)
  assert.ok(deviceJob && deviceJob.attemptId === deviceStart.attemptId)
  assert.ok(deviceJob.referenceContext?.includes('Mikka Frontend'))
  assert.ok(deviceJob.referenceContext?.includes('aspectly-labs/Mikka-frontend/README.md'))
})
