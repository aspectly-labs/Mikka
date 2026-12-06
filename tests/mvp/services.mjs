import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { localShortTitleAnswer } from '../../scripts/dev-local/model.mjs'
import { answerModel } from './model.mjs'
import { createLiteLlmRoutes } from '../fakes/litellm.mjs'
import { answerDecision } from './decisions.mjs'
import { MVP_DECISION_KEY } from './transport.mjs'
import { MVP_SERVICES, REPOSITORY } from './isolated-env.mjs'
import { finishMvpResources, indexMvpResource } from './retention.mjs'
import { fixtureFailure } from './diagnostics.mjs'

const execute = promisify(execFile)
// Run as root, dev:local hands the origin to MIKKA_DEV_DAEMON_USER; Git then refuses it as dubious ownership without this exception.
const git = async (cwd, args) => (await execute('git', ['-c', `safe.directory=${cwd}`, ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } })).stdout.trim()
const REPO_PATH = '/repos/mikka-e2e/core-loop'
const REPOSITORY_ID = 789
const READ_TOKEN = 'mvp-synthetic-installation-read'
const WRITE_TOKEN = 'mvp-synthetic-installation-write'
const RUN_TOKEN = 'mvp-synthetic-installation-run'

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 2_000_000) throw new Error('Fixture request exceeds its limit')
    chunks.push(chunk)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
}

/**
 * Loopback only. Real git changes are required before the fake GitHub accepts a PR.
 * `routes` (pnpm dev:local's other substitutes, scripts/dev-local/services.mjs)
 * sees each request first and returns true when it answered it.
 */
export async function startMvpServices(port = 3191, { routes } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-mvp-origin-'))
  await indexMvpResource('origin-directory', directory)
  let scenario = null
  let observations = []
  let errors = []
  let pullRequests = []
  const streams = new Map()
  const observe = item => observations.push({ at: new Date().toISOString(), ...item })
  const modelRoutes = createLiteLlmRoutes({
    apiKey: MVP_DECISION_KEY,
    answer: prompt => {
      const stream = [...streams.values()].find(value => prompt.prompt.some(message => message.role === 'user'
        && (Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]).some(part => part.type === 'text' && part.text.includes(value.marker))))
      if (stream) {
        stream.started++
        return { content: [{ type: 'text', text: stream.first }], next: stream.held.then(() => ({ content: [{ type: 'text', text: stream.last }] })) }
      }
      if (scenario?.destinationMode === 'structured' && prompt.model === 'mikka-title') return localShortTitleAnswer(prompt)
      return answerModel(prompt, scenario, observe)
    },
    decision: input => answerDecision(input, observe),
    observe: event => {
      if (event.kind === 'litellm-refused') errors.push({ handler: 'litellm', code: event.code })
      else observe(event)
    },
  })
  const server = createServer(async (request, response) => {
    const requestId = `mvp-${randomUUID()}`
    const url = new URL(request.url, 'http://127.0.0.1')
    let handler = 'route'
    const reply = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json', 'x-mvp-request-id': requestId }); response.end(JSON.stringify(value)) }
    try {
      if (routes) { handler = 'extension'; if (await routes(request, response, url)) return; handler = 'route' }
      if (url.pathname === '/health') return reply({ ready: true })
      if (url.pathname === '/observations') return reply({ observations, errors, pullRequests: pullRequests.map(pr => ({ number: pr.number, url: pr.html_url, branch: pr.head.ref, draft: pr.draft })) })
      if (url.pathname === '/streaming/scenario' && request.method === 'POST') {
        handler = 'streaming_scenario'
        const input = await readBody(request)
        assert.match(input.marker, /^mvp-stream-[a-f0-9-]{36}$/)
        for (const text of [input.first, input.last]) assert.ok(typeof text === 'string' && text.length > 0 && text.length <= 256)
        assert.ok(!streams.has(input.marker))
        let release
        const held = new Promise(resolve => { release = resolve })
        streams.set(input.marker, { ...input, held, release, started: 0, released: false })
        return reply({ configured: true })
      }
      if (['/streaming/state', '/streaming/release'].includes(url.pathname) && request.method === 'POST') {
        handler = 'streaming_control'
        const { marker } = await readBody(request)
        const stream = streams.get(marker)
        assert.ok(stream)
        if (url.pathname === '/streaming/release') { stream.released = true; stream.release() }
        return reply({ started: stream.started, released: stream.released })
      }
      if (url.pathname === '/scenario' && request.method === 'POST') {
        handler = 'scenario'
        const input = await readBody(request)
        assert.match(input.marker, /^mvp-[a-f0-9-]{36}$/)
        assert.equal(typeof input.title, 'string')
        assert.ok(input.title.length < 180)
        // dev:local (scripts/dev-local.mjs) runs a real agent, not the mock harness.
        const harness = input.harness ?? 'mock'
        assert.ok(harness === 'mock' || harness === 'any' || harness === 'synthetic-codex')
        const destinationMode = input.destinationMode
        assert.ok(destinationMode === undefined || (destinationMode === 'structured' && harness === 'synthetic-codex'))
        const githubAccountId = Number(input.githubAccountId ?? '456')
        assert.ok(Number.isSafeInteger(githubAccountId) && githubAccountId > 0)
        observations = []; errors = []; pullRequests = []
        const source = join(directory, input.marker, 'seed')
        const barePath = join(directory, input.marker, 'origin.git')
        await mkdir(source, { recursive: true })
        await git(source, ['init', '--initial-branch=trunk'])
        await writeFile(join(source, 'README.md'), '# MVP fixture\n')
        await writeFile(join(source,'package.json'),JSON.stringify({private:true,scripts:{test:'git diff --check origin/trunk HEAD'}})+'\n')
        await git(source, ['add', 'README.md','package.json'])
        await git(source, ['-c', 'user.name=Mikka CI', '-c', 'user.email=mikka-ci@example.com', 'commit', '-m', 'test: seed isolated origin'])
        await git(source, ['clone', '--bare', '--no-hardlinks', '.', barePath])
        scenario = { marker: input.marker, title: input.title, repo: REPOSITORY, deviceId: null, barePath, githubAccountId, harness, destinationMode }
        return reply({ barePath, repo: REPOSITORY, baseBranch: 'trunk' })
      }
      if (url.pathname === '/scenario/device' && request.method === 'POST') {
        handler = 'scenario_device'
        const { deviceId } = await readBody(request)
        assert.ok(scenario)
        assert.match(deviceId, /^[a-f0-9-]{36}$/)
        scenario.deviceId = deviceId
        return reply({ configured: true })
      }
      if (await modelRoutes(request, response, url)) return
      if (!url.pathname.startsWith('/github/')) throw new Error('Unexpected fixture route')
      handler = 'github'
      assert.ok(scenario, 'GitHub called before the fixture scenario exists')
      const githubUser = { id: scenario.githubAccountId, login: `mvp-owner-${scenario.githubAccountId}` }
      const path = decodeURIComponent(url.pathname.slice('/github'.length))
      const method = request.method ?? 'GET'
      observe({ kind: 'github-request', requestId, method, path })
      const bearer = request.headers.authorization
      const readAccess = () => assert.ok([READ_TOKEN, RUN_TOKEN,'mikka-local-synthetic-user-token'].some(token => bearer === `Bearer ${token}`), 'Expected repository read token')
      const writeAccess = () => assert.ok([WRITE_TOKEN, RUN_TOKEN,'mikka-local-synthetic-user-token'].some(token => bearer === `Bearer ${token}`), 'Expected repository PR token')
      const appAccess = () => assert.match(bearer ?? '', /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'Expected an App JWT')
      if (['/user','/user/installations','/user/installations/99/repositories'].includes(path) && method === 'GET') {
        assert.equal(bearer,'Bearer mikka-local-synthetic-user-token','Expected local user authorization');
        if (path === '/user') return reply(githubUser);
        if (path === '/user/installations') return reply({ installations: [{ id:99,app_id:Number(process.env.GITHUB_APP_ID ?? '123'),account:{login:'mikka-e2e'},suspended_at:null }] });
        return reply({ repositories: [{id:REPOSITORY_ID,full_name:'mikka-e2e/core-loop',private:false,description:'Disposable local acceptance repository',homepage:null,pushed_at:null}] });
      }
      if (path === `${REPO_PATH}/installation` && method === 'GET') {
        appAccess()
        return reply({ id: 99, suspended_at: null, permissions: { pull_requests: 'write', contents: 'write' } })
      }
      if (path === '/app/installations/99/access_tokens' && method === 'POST') {
        appAccess()
        const input = await readBody(request)
        // A run's token names the repository only and inherits the installation's permissions (#853).
        if (!input.permissions) {
          assert.deepEqual(input, { repository_ids: [REPOSITORY_ID] })
          return reply({ token: RUN_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() })
        }
        if (input.permissions?.pull_requests === 'write') {
          assert.deepEqual(input, { repository_ids: [REPOSITORY_ID], permissions: { metadata: 'read', pull_requests: 'write' } })
          return reply({ token: WRITE_TOKEN })
        }
        assert.deepEqual(input, { repositories: ['core-loop'], permissions: { metadata: 'read', contents: 'read' } })
        return reply({ token: READ_TOKEN })
      }
      if (path === `/user/${githubUser.id}` && method === 'GET') { readAccess(); return reply(githubUser) }
      if (path === `${REPO_PATH}/collaborators/${githubUser.login}/permission` && method === 'GET') { readAccess(); return reply({ permission: 'write', user: githubUser }) }
      if (path === REPO_PATH && method === 'GET') { readAccess(); return reply({ id: REPOSITORY_ID, full_name: 'mikka-e2e/core-loop', private: false, default_branch: 'trunk', allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false }) }
      const currentCommit = branch => git(scenario.barePath, ['rev-parse', '--verify', `refs/heads/${branch}`])
      const checkCommit = async commit => {
        assert.match(commit, /^[a-f0-9]{40}$/)
        assert.equal(await git(scenario.barePath, ['rev-parse', '--verify', `${commit}^{commit}`]), commit)
        // This is a real fixture whitespace check, explicitly synthetic CI.
        // It establishes no claim about GitHub Actions or production checks.
        await git(scenario.barePath, ['diff', '--check', 'trunk', commit])
        observe({ kind: 'synthetic-ci-checked', commit, name: 'Local fixture diff (synthetic CI)' })
        return { state: 'SUCCESS', contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'Local fixture diff (synthetic CI)', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: `${MVP_SERVICES}/observations` }] } }
      }
      if (path === '/graphql' && method === 'POST') {
        const input = await readBody(request)
        if (input.query === 'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { id isDraft } } }') {
          writeAccess()
          const pr = pullRequests.find(value => value.node_id === input.variables?.id)
          assert.ok(pr, 'Draft conversion requires an existing fixture PR')
          pr.draft = true
          observe({ kind: 'pull-request-converted-to-draft', requestId, number: pr.number })
          return reply({ data: { convertPullRequestToDraft: { pullRequest: { id: pr.node_id, isDraft: true } } } })
        }
        readAccess()
        assert.ok(typeof input.query === 'string' && !/\bmutation\b/.test(input.query), 'Fixture GraphQL is read-only')
        const variables = input.variables ?? input
        assert.equal(variables.owner, 'mikka-e2e'); assert.equal(variables.repository, 'core-loop')
        const commit = variables.commit
        return reply({ data: { repository: { object: { oid: commit, statusCheckRollup: await checkCommit(commit) } } } })
      }
      if (path.startsWith(`${REPO_PATH}/git/commits/`) && method === 'GET') {
        readAccess()
        const commit = path.slice(`${REPO_PATH}/git/commits/`.length)
        assert.match(commit, /^[a-f0-9]{40}$/)
        return reply({ sha: await git(scenario.barePath, ['rev-parse', '--verify', `${commit}^{commit}`]), tree: { sha: await git(scenario.barePath, ['rev-parse', `${commit}^{tree}`]) } })
      }
      if (new RegExp(`^${REPO_PATH}/pulls/[0-9]+$`).test(path) && method === 'GET') {
        writeAccess()
        const pr = pullRequests.find(value => value.number === Number(path.split('/').at(-1)))
        if (!pr) return reply({ message: 'Fixture pull request not found' }, 404)
        return reply({ ...pr, head: { ...pr.head, sha: await currentCommit(pr.head.ref) } })
      }
      if (new RegExp(`^${REPO_PATH}/pulls/[0-9]+$`).test(path) && method === 'PATCH') {
        writeAccess()
        const pr = pullRequests.find(value => value.number === Number(path.split('/').at(-1)))
        if (!pr) return reply({ message: 'Fixture pull request not found' }, 404)
        const input = await readBody(request)
        assert.ok(Object.keys(input).length > 0 && Object.keys(input).every(key => ['body', 'title'].includes(key)), 'Fixture PR patch accepts only body/title')
        if (Object.hasOwn(input, 'body')) {
          assert.equal(typeof input.body, 'string')
          assert.match(input.body, /<!-- mikka-issue:[a-f0-9-]{36} -->$/)
          pr.body = input.body
        }
        if (Object.hasOwn(input, 'title')) {
          assert.equal(typeof input.title, 'string')
          assert.ok(input.title.trim().length > 0 && input.title.length <= 256)
          pr.title = input.title
        }
        observe({ kind: 'pull-request-updated', requestId, number: pr.number, fields: Object.keys(input).sort() })
        return reply({ ...pr, head: { ...pr.head, sha: await currentCommit(pr.head.ref) } })
      }
      if (new RegExp(`^${REPO_PATH}/pulls/[0-9]+/merge$`).test(path) && method === 'PUT') {
        // Factory acceptance acts as the person; installation/run tokens may
        // publish a PR but cannot stand in for the person's merge decision.
        if (bearer !== 'Bearer mikka-local-synthetic-user-token') return reply({ message: 'The fixture owner must accept the pull request' }, 403)
        const pr = pullRequests.find(value => value.number === Number(path.split('/').at(-2)))
        if (!pr) return reply({ message: 'Fixture pull request not found' }, 404)
        const input = await readBody(request), head = await currentCommit(pr.head.ref)
        if (input.sha !== head) return reply({ message: 'Head branch was modified' }, 409)
        if (input.merge_method !== 'merge') return reply({ message: 'This fixture supports merge commits only' }, 422)
        const result = sha => ({ sha, merged: true, message: 'Pull request successfully merged' })
        if (pr.merged) return reply(result(pr.merge_commit_sha))
        if (pr.state !== 'open' || pr.draft) return reply({ message: 'Pull request is not mergeable' }, 405)
        const base = await currentCommit(pr.base.ref)
        let tree
        try { tree = await git(scenario.barePath, ['merge-tree', '--write-tree', base, head]) }
        catch (error) {
          if (error.code === 1) return reply({ message: 'Merge conflict' }, 405)
          throw error
        }
        const commit = await git(scenario.barePath, ['-c', 'user.name=Mikka fixture owner', '-c', 'user.email=fixture-owner@example.test',
          'commit-tree', tree, '-p', base, '-p', head, '-m', `Merge pull request #${pr.number}`])
        // Compare-and-swap the real default branch; a concurrent update cannot
        // be reported as a successful merge of this reviewed candidate.
        try { await git(scenario.barePath, ['update-ref', `refs/heads/${pr.base.ref}`, commit, base]) }
        catch { return reply({ message: 'Base branch was modified' }, 409) }
        Object.assign(pr, { state: 'closed', merged: true, merged_at: new Date().toISOString(), merge_commit_sha: commit })
        observe({ kind: 'pull-request-merged', requestId, number: pr.number, headSha: head, mergeCommitSha: commit })
        return reply(result(commit))
      }
      if (new RegExp(`^${REPO_PATH}/commits/[a-f0-9]{40}/check-runs$`).test(path) && method === 'GET') {
        readAccess()
        const commit = path.split('/').at(-2)
        const result = await checkCommit(commit)
        return reply({ total_count: 1, check_runs: [{ name: 'Local fixture diff (synthetic CI)', head_sha: commit, status: 'completed', conclusion: 'success', html_url: `${MVP_SERVICES}/observations`, ...result }] })
      }
      if (path.startsWith(`${REPO_PATH}/git/ref/heads/`) && method === 'GET') {
        readAccess()
        const branch = path.slice(`${REPO_PATH}/git/ref/heads/`.length)
        assert.match(branch, /^mikka\/[a-z0-9-]+-[1-9][0-9]*$/)
        const sha = await git(scenario.barePath, ['rev-parse', '--verify', `refs/heads/${branch}`]).catch(() => null)
        if (!sha) return reply({ message: 'Branch was not pushed' }, 404)
        observe({ kind: 'pushed-branch', branch, sha })
        return reply({ object: { sha } })
      }
      if (path === `${REPO_PATH}/pulls` && method === 'GET') {
        writeAccess()
        const head = url.searchParams.get('head')
        assert.equal(url.searchParams.get('state'), 'all')
        return reply(await Promise.all(pullRequests.filter(pr => !head || `mikka-e2e:${pr.head.ref}` === head).map(async pr => ({ ...pr, head: { ...pr.head, sha: await currentCommit(pr.head.ref) } }))))
      }
      if (path === `${REPO_PATH}/pulls` && method === 'POST') {
        writeAccess()
        const input = await readBody(request)
        assert.match(input.head, /^mikka\/[a-z0-9-]+-[1-9][0-9]*$/)
        assert.equal(input.base, 'trunk', 'PR must use the actual origin default branch')
        assert.match(input.body, /<!-- mikka-issue:[a-f0-9-]{36} -->$/)
        const commit = await git(scenario.barePath, ['rev-parse', '--verify', `refs/heads/${input.head}`])
        if (scenario.harness === 'mock') assert.match(await git(scenario.barePath, ['show', `${commit}:MIKKA_MOCK.md`]), /Written by the real Mikka mock harness/)
        const message = await git(scenario.barePath, ['show', '-s', '--format=%B', commit])
        const runId = message.match(/Mikka-Run: ([a-f0-9-]{36})/)?.[1]
        const issueId = message.match(/Mikka-Issue: ([a-f0-9-]{36})/)?.[1]
        const bodyIssueId = input.body.match(/<!-- mikka-issue:([a-f0-9-]{36}) -->$/)?.[1]
        if (scenario.harness === 'mock') assert.ok(runId && issueId, 'The mock commit must carry its real run/task provenance')
        if (issueId) assert.equal(bodyIssueId, issueId)
        assert.equal(pullRequests.some(pr => pr.head.ref === input.head), false, 'A replay must find the existing PR')
        const number = 41 + pullRequests.length
        const pr = { number, node_id: `MVP_PR_${number}`, title: input.title, html_url: `https://github.com/mikka-e2e/core-loop/pull/${number}`, state: 'open', draft: input.draft === true, merged: false, merged_at: null, merge_commit_sha: null, body: input.body, head: { ref: input.head, repo: { id: REPOSITORY_ID } }, base: { ref: 'trunk', repo: { id: REPOSITORY_ID } } }
        pullRequests.push(pr)
        observe({ kind: 'pull-request-created', requestId, ...(runId ? { runId } : {}), issueId: bodyIssueId, commit, branch: input.head, url: pr.html_url })
        return reply(pr, 201)
      }
      throw new Error(`Unexpected GitHub operation: ${method} ${path}`)
    } catch (error) {
      // Even assertion messages can contain headers. Retain only closed
      // provenance so the acceptance report can explain a refusal safely.
      if (errors.length < 16) errors.push(fixtureFailure(error, handler, request.method))
      reply({ error: 'fixture_request_failed' }, 500)
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    // In-process acceptance can fail promptly without reading private requests
    // or printing assertion messages from the synthetic provider boundary.
    hasFailures: () => errors.length > 0,
    failureDiagnostics: () => structuredClone(errors),
    async close() {
      for (const stream of streams.values()) stream.release()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      await finishMvpResources()
    },
  }
}
