import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { runContinuationAcceptance } from './factory-continuation.mjs'
import { ownedThreadId } from './rpc-actions.mjs'

const env = { MIKKA_TEST_ACCOUNT_EMAIL: 'alexjiang20232024@gmail.com', MIKKA_TEST_ACCOUNT_PASSWORD: 'synthetic-test-credential',
  MIKKA_EXPECTED_DEPLOYMENT_SHA: 'a'.repeat(40), MIKKA_EXPECTED_BUILD: 'a'.repeat(40), MIKKA_CONTINUATION_CASES_FILE: '/must-not-read-before-preflight' }
const forbidden = async () => { assert.fail('preflight must not send credentials or make any request') }

test('official continuation rejects unauthorized identities and foreign origins before I/O', async () => {
  await assert.rejects(runContinuationAcceptance({ ...env, MIKKA_TEST_ACCOUNT_EMAIL: 'someone@example.com' }, { fetchImpl: forbidden }), /acceptance_account_required/)
  for (const target of ['https://example.com/mikka', 'https://app.aspectlylabs.com.evil.example/mikka', 'https://app.aspectlylabs.com:8443/mikka',
    'http://app.aspectlylabs.com/mikka', 'https://name:pass@app.aspectlylabs.com/mikka', 'https://app.aspectlylabs.com/mikka?token=x',
    'https://app.aspectlylabs.com/other', 'http://127.0.0.1:3000/mikka', 'not a URL']) {
    await assert.rejects(runContinuationAcceptance({ ...env, MIKKA_ACCEPTANCE_BASE_URL: target }, { fetchImpl: forbidden }), /acceptance_origin_invalid/)
  }
  await assert.rejects(runContinuationAcceptance({ ...env, MIKKA_ACCEPTANCE_BASE_URL: 'http://localhost:3000/mikka', MIKKA_ACCEPTANCE_LOCAL_FIXTURE: '1' }, { fetchImpl: forbidden }), /acceptance_origin_invalid/, 'main-account credentials are never sent to loopback fixtures')
})

async function prepared(t) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-driver-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'cases.json')
  await writeFile(file, JSON.stringify(['claude_code', 'codex'].map(harness => ({ harness, taskId: randomUUID(), threadRunId: randomUUID(),
    artifactTitle: 'fixture.txt', followup: 'fixture request', initialBytes: harness === 'codex' ? 56 : 53,
    expectedBytes: harness === 'codex' ? 77 : 74, initialSha256: '1'.repeat(64), expectedSha256: '2'.repeat(64) }))))
  return { ...env, MIKKA_CONTINUATION_CASES_FILE: file }
}

test('authorized production and explicit Smoke loopback fixtures still pin the build before login', async t => {
  const configured = await prepared(t)
  for (const override of [{}, { MIKKA_TEST_ACCOUNT_EMAIL: 'acceptance+mikka-smoke@example.invalid',
    MIKKA_ACCEPTANCE_BASE_URL: 'http://127.0.0.1:3000/mikka', MIKKA_ACCEPTANCE_LOCAL_FIXTURE: '1' }]) {
    const calls = []
    await assert.rejects(runContinuationAcceptance({ ...configured, ...override }, { fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: init.body }); return Response.json({ build: 'different-build' })
    } }), /deployment changed during acceptance/)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.endsWith('/mikka/api/version'))
    assert.equal(calls[0].body, undefined)
  }
})

test('a wrong authenticated identity signs out only the transient session and never reads tasks', async t => {
  const configured = await prepared(t)
  const calls = []
  await assert.rejects(runContinuationAcceptance(configured, { fetchImpl: async (url, init) => {
    const path = new URL(url).pathname; calls.push(path)
    if (path.endsWith('/version')) return Response.json({ build: configured.MIKKA_EXPECTED_BUILD })
    if (path.endsWith('/sign-in/email')) return Response.json({}, { headers: { 'set-cookie': 'synthetic=session; Path=/' } })
    if (path.endsWith('/get-session')) return Response.json({ user: { email: 'different@example.com' } })
    if (path.endsWith('/sign-out')) {
      assert.equal(init.headers.cookie, 'synthetic=session')
      return Response.json({})
    }
    assert.fail('wrong identity must not access Task fixtures')
  } }), /acceptance_session_identity/)
  assert.equal(calls.at(-1), '/mikka/api/auth/sign-out')
  assert.equal(calls.length, 4)
})

test('thread writes reject replaced runs, foreign or missing bindings and the wrong Task', () => {
  const issueId = randomUUID(), runId = randomUUID(), threadId = randomUUID()
  const thread = { issueId, latestRunId: runId, threadId, ownedByCurrentUser: true }
  assert.equal(ownedThreadId({ thread }, issueId, runId), threadId)
  assert.equal(ownedThreadId({ thread: { ...thread, issueId: null } }, null, runId), threadId)
  for (const mismatch of [{ latestRunId: randomUUID() }, { ownedByCurrentUser: false },
    { issueId: randomUUID() }, { issueId: null }, { threadId: undefined }])
    assert.equal(ownedThreadId({ thread: { ...thread, ...mismatch } }, issueId, runId), null)
})

test('continuation binds the verified owner and task workspace to the persistent Thread after checking the artifact', async t => {
  const configured = await prepared(t)
  const cases = JSON.parse(await readFile(configured.MIKKA_CONTINUATION_CASES_FILE, 'utf8'))
  const first = cases[0], bytes = Buffer.alloc(first.initialBytes)
  first.initialSha256 = createHash('sha256').update(bytes).digest('hex')
  await writeFile(configured.MIKKA_CONTINUATION_CASES_FILE, JSON.stringify(cases))
  const userId = randomUUID(), workspaceId = randomUUID(), candidateId = randomUUID(), runId = randomUUID()
  const issueId = randomUUID(), threadId = randomUUID()
  for (const scope of [{ userId }, { userId: randomUUID(), workspaceId }, { userId, workspaceId }]) {
    const bound = scope.userId === userId && scope.workspaceId === workspaceId
    const calls = []
    await assert.rejects(runContinuationAcceptance(configured, { fetchImpl: async (url, init) => {
      const path = url.pathname.slice('/mikka/api'.length)
      calls.push(path)
      if (path === '/version') return Response.json({ build: configured.MIKKA_EXPECTED_BUILD })
      if (path === '/auth/sign-in/email') return Response.json({}, { headers: { 'set-cookie': 'fixture=session; Path=/' } })
      if (path === '/auth/get-session') return Response.json({ user: { id: userId, email: configured.MIKKA_TEST_ACCOUNT_EMAIL } })
      if (path === '/auth/sign-out') return Response.json({})
      if (path === `/factory/tasks/${first.taskId}`) return Response.json({
        task: { id: first.taskId, issueId, candidateId, ...scope }, candidates: [{ id: candidateId, runId }],
        attempts: ['review', 'verify'].map(stage => ({ stage, status: 'passed', candidateId })),
      })
      if (path === `/runs/${runId}/evidence`) return Response.json({
        run: { harness: first.harness, credentialType: 'subscription', subscriptionRoute: 'claude_code_cli' },
        artifacts: [{ title: first.artifactTitle, url: '/api/artifacts/fixture' }],
      })
      if (path === '/artifacts/fixture') return new Response(bytes)
      assert.equal(path, '/rpc')
      assert.equal(init.headers.cookie, 'fixture=session')
      assert.equal(init.headers['x-mikka-rpc'], '1')
      const { action, args, version } = JSON.parse(init.body)
      if (action === 'agents.getIssueThread') {
        assert.deepEqual(args, [issueId, first.threadRunId])
        return Response.json({ ok: true, version, result: { thread: {
          issueId, threadId, ownedByCurrentUser: true, latestRunId: first.threadRunId,
        } } })
      }
      const [{ requestId, ...target }] = args
      assert.equal(action, 'agents.replyToThread')
      assert.match(requestId, /^[0-9a-f-]{36}$/)
      assert.deepEqual(target, { threadId, text: first.followup, expectedOwnerId: userId, expectedWorkspaceId: workspaceId })
      return new Response(null, { status: 403 })
    } }), bound ? /RPC agents[.]replyToThread: HTTP 403/ : /acceptance_task_scope/)
    assert.equal(calls.at(-1), '/auth/sign-out')
    assert.equal(calls.filter(path => path === '/rpc').length, bound ? 2 : 0)
    assert.equal(calls.includes('/artifacts/fixture'), bound)
  }
})
