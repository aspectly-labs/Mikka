import { execFileSync } from 'node:child_process'
import { execa } from 'execa'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, delimiter } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { agentPublishedReceipt, githubReceiptEnvironment, prepareGitHubEnvironment, withRunGitCredentials } from '../src/agents/github-runtime'
import { RunContext } from '../src/agents/run-context'
import { EventQueue } from '../src/agents/child'
import { RunSupervisor, type SupervisorDeps } from '../src/runs/supervisor'
import { RunJournal } from '../src/runs/journal'
import { createLogger } from '../src/log'
import { ClaudeAdapter } from '../src/adapters/claude'
import { CodexAdapter } from '../src/adapters/codex'
import { NoSandbox } from '../src/agents/sandbox'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { buildChildEnv } from '../src/env'
import type { AgentAdapter } from '../src/adapters/types'
import { snapshotTree, worktreeGitWritePaths } from '../src/agents/publish'
import { runPolicy } from '../src/permissions'
import { WorktreeManager } from '../src/worktrees'
import { cleanupTempDirs, makeRepo, tempDir, waitFor } from './helpers'

afterEach(cleanupTempDirs)
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const github = { endpoint: 'https://mikka.example/mikka/api/runs/github-token', repository: 'owner/repo', branch: 'mikka/mik-1', runToken: 'synthetic-run-token', issueId: '10000000-0000-4000-8000-000000000001' }

async function fixture() {
  const repo = await makeRepo()
  const worktree = await new WorktreeManager(tempDir()).create('github-test', repo, 'main')
  const root = tempDir()
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
if (process.argv[2] === 'pr' && process.argv[3] === 'view') console.log(JSON.stringify({headRefOid:process.env.TEST_HEAD,body:'result\\n\\n<!-- mikka-issue:${github.issueId} -->'}));
else if (process.argv[2] === 'api' && process.argv[3].startsWith('repos/')) console.log(JSON.stringify({sha:process.env.TEST_HEAD,tree:{sha:process.env.TEST_TREE}}));
else console.log(JSON.stringify({data:{repository:{object:{oid:process.env.TEST_CI_HEAD || process.env.TEST_HEAD,statusCheckRollup:{state:process.env.TEST_PENDING ? 'PENDING' : 'SUCCESS'}}}}}));
`, { mode: 0o700 })
  const path = `${bin}${delimiter}${process.env.PATH}`
  const runDir = join(root, 'run')
  mkdirSync(runDir)
  return { repo, worktree, root, path, runDir }
}

it('exchanges fresh credentials through the sandbox HTTP proxy in real helper children', async () => {
  const f = await fixture()
  let requests = 0
  const proxy = createServer((request, response) => {
    expect(['/api/runs/github-token', 'http://127.0.0.1:60999/api/runs/github-token']).toContain(request.url)
    expect(request.headers.authorization).toBe('Bearer synthetic-run-token')
    requests++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ repository: github.repository, token: 'synthetic-proxy-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() }))
  })
  proxy.on('connect', (request, socket, head) => {
    expect(request.url).toBe('127.0.0.1:60999')
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    proxy.emit('connection', socket)
    if (head.length) socket.unshift(head)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('Missing proxy address')
  const endpoint = 'http://127.0.0.1:60999/api/runs/github-token'
  const proxyURL = `http://127.0.0.1:${address.port}`
  try {
    // The unused target port has no application. Only a Node helper honoring HTTP_PROXY can
    // obtain a token here; no preseeded cache or provider response is used.
    const transport = githubReceiptEnvironment({ NODE_ENV: 'test', PATH: f.path,
      HTTP_PROXY: proxyURL, http_proxy: proxyURL, NO_PROXY: '', no_proxy: '', GITHUB_TOKEN: 'synthetic-host-token' })
    expect(transport.GITHUB_TOKEN).toBeUndefined()
    const env = { ...transport, ...prepareGitHubEnvironment(f.runDir, { ...github, endpoint }, f.path) }
    const result = await execa('git', ['credential', 'fill'], { env, extendEnv: false,
      input: 'protocol=https\nhost=github.com\npath=owner/repo.git\n\n', cwd: f.worktree })
    expect(result.stdout).toContain('password=synthetic-proxy-token')
    expect(requests).toBe(1)
    // A separate run has no reusable cache; the gh wrapper must also proxy
    // its exchange before delegating to the CLI.
    const other = tempDir()
    const ghEnv = { ...env, ...prepareGitHubEnvironment(other, { ...github, endpoint }, f.path) }
    await execa(join(other, 'github', 'bin', 'gh'), ['--version'], { env: ghEnv, extendEnv: false, cwd: f.worktree })
    expect(requests).toBe(2)
    // Reproduce the original failure with proxy handling disabled, proving
    // that success above did not come from direct networking or a cache.
    const original = tempDir()
    const directEnv = { ...transport, ...prepareGitHubEnvironment(original, { ...github, endpoint }, f.path) }
    const wrapper = join(original, 'github', 'bin', 'gh')
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace('NODE_USE_ENV_PROXY=1', 'NODE_USE_ENV_PROXY=0'))
    await expect(execa(wrapper, ['--version'], { env: directEnv, extendEnv: false, cwd: f.worktree })).rejects.toThrow('GitHub credentials')
    expect(requests).toBe(2)
  } finally { await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve())) }
})

it("gives the daemon's own clone and fetch the run's repository token, and nothing else", async () => {
  const f = await fixture()
  const seen: string[] = []
  const server = createServer((request, response) => {
    seen.push(String(request.headers.authorization))
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ repository: github.repository, token: 'synthetic-run-repository-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing server address')
  const endpoint = `http://127.0.0.1:${address.port}/api/runs/github-token`
  const privateDir = join(f.root, 'private')
  const assignment = { github: { endpoint, repository: github.repository, branch: github.branch }, mcp: { token: 'synthetic-run-token' }, issueId: github.issueId }
  const fill = (env: Record<string, string>, path: string) => execa('git', ['credential', 'fill'], {
    env: { PATH: f.path, HOME: f.root, GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', ...env }, extendEnv: false,
    input: `protocol=https\nhost=github.com\npath=${path}\n\n`, cwd: f.worktree, reject: false })
  // The legacy path discovers native gh before making its Git helper.
  // Exercise the fixture CLI even on a development machine without gh.
  vi.stubEnv('PATH', f.path)
  try {
    await withRunGitCredentials(assignment, privateDir, async env => {
      expect(Object.keys(env).every(key => key.startsWith('GIT_CONFIG_') || key === 'GIT_TERMINAL_PROMPT')).toBe(true)
      // The run's own repository, in any case the remote spells it.
      expect((await fill(env, 'OWNER/Repo.git')).stdout).toContain('password=synthetic-run-repository-token')
      // Any other github.com repository the person authorized gets the same, their own credential.
      expect((await fill(env, 'other-org/another.git')).stdout).toContain('password=synthetic-run-repository-token')
    })
    expect(seen).toEqual(['Bearer synthetic-run-token'])
    // The run token and the exchanged token leave nothing behind.
    expect(readdirSync(privateDir)).toEqual([])
    // Without GitHub delivery the machine's own git credentials apply, as before.
    expect(await withRunGitCredentials({ issueId: github.issueId }, privateDir, async env => env)).toEqual({})
  } finally {
    vi.unstubAllEnvs()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('supplies a private run-local helper to each real harness without modifying the repository', async () => {
  const f = await fixture()
  for (const harness of ['claude_code', 'codex', 'cursor'] as const) {
    const runDir = join(f.root, harness)
    const ctx = new RunContext({ harness, worktree: f.worktree, runDir, privateDir: tempDir(), github, childPath: f.path,
      gitWritePaths: await worktreeGitWritePaths(f.repo, f.worktree, 'github-test') })
    const env = ctx.tempEnv()
    expect(env.PATH.split(delimiter)[0]).toBe(join(runDir, 'github', 'bin'))
    expect(env.GIT_CONFIG_VALUE_0).toBe('')
    expect(env.GIT_CONFIG_VALUE_2).toBe('true')
    // The run's own settings follow the credential entries instead of replacing them.
    expect(env.GIT_CONFIG_COUNT).toBe('7')
    expect([env.GIT_CONFIG_KEY_5, env.GIT_CONFIG_VALUE_5, env.GIT_CONFIG_KEY_6, env.GIT_CONFIG_VALUE_6]).toEqual(['maintenance.auto', 'false', 'gc.auto', '0'])
    const config = join(runDir, 'github', 'config.json')
    expect(statSync(config).mode & 0o077).toBe(0)
    expect(JSON.parse(readFileSync(config, 'utf8')).runToken).toBe(github.runToken)
    expect(git(f.worktree, 'status', '--porcelain')).toBe('')
    expect(ctx.instructions()).toContain('gh pr checks <PR URL> --watch')
    expect(ctx.instructions()).not.toContain('Do not commit, push')
    expect(ctx.agentDelivers).toBe(true)
  }
})

it('lets the agent commit when the person signs commits with a program the sandbox cannot reach', async () => {
  const f = await fixture()
  const home = tempDir()
  // The person's own global config: every commit is signed by a program outside the sandbox.
  writeFileSync(join(home, '.gitconfig'), '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/signer\n')
  writeFileSync(join(f.worktree, 'signed.txt'), 'change\n')
  const base = { PATH: f.path, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
  const commit = (env: Record<string, string>) => execa('git', ['commit', '-qam', 'x', '--allow-empty'], { env, extendEnv: false, cwd: f.worktree, reject: false })
  git(f.worktree, 'add', 'signed.txt')
  expect((await commit({ ...base, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' })).exitCode).not.toBe(0)
  const result = await commit({ ...base, ...prepareGitHubEnvironment(f.runDir, github, f.path) })
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
})

it('gives plan and read-only sessions the same owner credential, without delivery, and respects network deny/ceiling', async () => {
  const f = await fixture()
  const policy = runPolicy(undefined)
  for (const options of [{ kind: 'plan' as const }, { policy: { ...policy, readOnly: true } }]) {
    const runDir = tempDir()
    const ctx = new RunContext({ harness: 'codex', worktree: f.worktree, runDir, privateDir: tempDir(), github, childPath: f.path, ...options })
    // The same helper and gh wrapper as any run; no repository is pinned.
    const env = ctx.tempEnv()
    expect(env.PATH.split(delimiter)[0]).toBe(join(runDir, 'github', 'bin'))
    expect(env.GH_HOST).toBe('github.com')
    expect(env.GH_REPO).toBeUndefined()
    expect(Object.values(env).join('\n')).not.toContain(github.runToken)
    expect(ctx.instructions()).toContain("Git and gh have the person's own GitHub credential")
    expect(ctx.instructions()).not.toContain('You own delivery')
    expect(ctx.agentDelivers).toBe(false)
  }
  const denied = new RunContext({ harness: 'codex', worktree: f.worktree, runDir: tempDir(), privateDir: tempDir(), github, childPath: f.path,
    policy: { ...policy, permissions: { ...policy.permissions, network: 'deny' } } })
  expect(denied.policy().allowDomains).not.toContain('github.com')
  const bounded = new RunContext({ harness: 'codex', worktree: f.worktree, runDir: tempDir(), privateDir: tempDir(), github, childPath: f.path,
    policy: { ...policy, networkCeiling: ['api.github.com'] } })
  expect(bounded.policy().allowDomains).not.toContain('github.com')
})

it('accepts only an already committed and pushed HEAD with passing PR checks; it never commits or pushes', async () => {
  const f = await fixture()
  const remote = join(f.root, 'origin.git')
  git(f.root, 'init', '--bare', '-q', remote)
  writeFileSync(join(f.worktree, 'delivered.txt'), 'agent delivery\n')
  git(f.worktree, 'add', '.')
  git(f.worktree, '-c', 'user.name=Test', '-c', 'user.email=test@mikka.invalid', 'commit', '-qm', 'Agent delivery')
  const head = git(f.worktree, 'rev-parse', 'HEAD')
  git(f.worktree, 'push', '-q', remote, `HEAD:refs/heads/${github.branch}`)
  const config = join(f.root, 'gitconfig')
  writeFileSync(config, `[url "${remote}"]\n\tinsteadOf = https://github.com/owner/repo.git\n`)
  prepareGitHubEnvironment(f.runDir, github, f.path)
  // A compromised run's wrapper must never execute in the outer daemon.
  const escaped = join(f.root, 'escaped')
  writeFileSync(join(f.runDir, 'github', 'bin', 'gh'), `#!/bin/sh\ntouch '${escaped}'\nexit 1\n`)
  writeFileSync(join(f.runDir, 'github', 'config.json'), JSON.stringify({ gh: join(f.runDir, 'github', 'bin', 'gh') }))
  const server = createServer((request, response) => {
    expect(request.headers.authorization).toBe('Bearer synthetic-run-token')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ repository: github.repository, token: 'synthetic-installation-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server address')
  const liveGithub = { ...github, endpoint: `http://127.0.0.1:${address.port}/api/runs/github-token` }
  try {
  const env = { NODE_ENV: 'test' as const, PATH: f.path, GIT_CONFIG_GLOBAL: config, TEST_HEAD: head, TEST_TREE: await snapshotTree(f.repo, f.worktree) }
  const input = { runId: 'github-test', repoPath: f.repo, worktree: f.worktree, tree: await snapshotTree(f.repo, f.worktree), github: liveGithub, privateDir: join(f.root, 'pids'), env }
  const before = git(f.worktree, 'rev-list', '--all', '--count')
  expect(await agentPublishedReceipt(input)).toEqual({ branch: github.branch, commit: head, pushed: true, remote: 'origin' })
  expect(git(f.worktree, 'rev-list', '--all', '--count')).toBe(before)
  expect(git(remote, 'rev-parse', `refs/heads/${github.branch}`)).toBe(head)
  expect(existsSync(escaped)).toBe(false)
  await expect(agentPublishedReceipt({ ...input, env: { ...env, TEST_PENDING: '1' } })).rejects.toThrow('successful CI')
  await expect(agentPublishedReceipt({ ...input, env: { ...env, TEST_HEAD: 'a'.repeat(40) } })).rejects.toThrow('successful CI')
  await expect(agentPublishedReceipt({ ...input, env: { ...env, TEST_CI_HEAD: 'b'.repeat(40) } })).rejects.toThrow('successful CI')
  // Hosted runs use their actual committed HEAD and ordinary gh binary.
  expect(await agentPublishedReceipt({ ...input, hosted: true })).toMatchObject({ commit: head, pushed: true })
  expect(git(f.worktree, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(f.worktree, 'status', '--porcelain')).toBe('')
  expect(existsSync(escaped)).toBe(false)
  writeFileSync(join(f.worktree, 'delivered.txt'), 'uncommitted after CI\n')
  await expect(agentPublishedReceipt(input)).rejects.toThrow('commit and verify every change')
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
})

it('real tool progress keeps a CI wait alive without disabling the watchdog or serializing a fake UI chunk', async () => {
  const f = await fixture()
  const events = new EventQueue()
  const records: unknown[] = []
  const journal = new RunJournal(join(f.root, 'journal.json'))
  const assignment = { runId: 'github-test', issueId: 'issue', deviceId: 'device', repoId: 'repo', harness: 'mock' as const, prompt: 'Wait for CI' }
  journal.put({ assignment, worktree: f.worktree, state: 'queued', sessionId: null, baseCommit: git(f.worktree, 'rev-parse', 'HEAD'), lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
  const adapter: AgentAdapter = { harness: 'mock', envAllow: [], capabilities: { supportsInterject: false, supportsResume: false },
    async start() { return { sessionId: 'watch-session', events: () => events.drain(), async send() {}, async cancel() { events.exit({ outcome: 'cancelled' }) } } },
    async resume() { throw new Error('Unexpected resume') },
  }
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const supervisor = new RunSupervisor({ journal, outbox: { push(_id: string, record: unknown) { records.push(record) }, lastChunkSeq() { return 0 }, async compact() {} },
    worktrees: new WorktreeManager(tempDir()), repository: () => ({ repoId: 'repo', name: 'test', path: f.repo }), async prepareRepository() {},
    adapters: new Map([['mock', adapter]]), log: createLogger({ level: 'silent' }), stallMs: 1000, cancelGraceMs: 10,
  } as unknown as SupervisorDeps)
  try {
    supervisor.resumeAll()
    await waitFor(() => supervisor.get('github-test').state === 'running')
    now += 600
    events.progress()
    await waitFor(() => supervisor.get('github-test').lastProgressAt === new Date(now).toISOString())
    now += 900
    supervisor.check(now)
    expect(supervisor.get('github-test').state).toBe('running')
    expect(JSON.stringify(records)).not.toContain('"type":"progress"')
    now += 1100
    supervisor.check(now)
    await supervisor.idle()
    expect(supervisor.get('github-test').stopReason).toBe('timeout')
  } finally { clock.mockRestore(); events.exit({ outcome: 'cancelled' }); await supervisor.idle() }
})

it.each(['codex', 'claude_code'] as const)('only current %s tool activity produces internal progress', async harness => {
  const root = tempDir(), worktree = await makeRepo()
  const binary = join(import.meta.dirname, 'fakes', harness === 'codex' ? 'fake-codex.mjs' : 'fake-claude.mjs')
  const common = { stateDir: join(root, 'adapters'), binary }
  const adapter = harness === 'codex' ? new CodexAdapter({ ...common, sandbox: new NoSandbox() }) : new ClaudeAdapter(common)
  const session = await adapter.start({ runId: 'progress-test', cwd: worktree, prompt: 'TOOL_PROGRESS_TEST', env: buildChildEnv(),
    log: createLogger({ level: 'silent' }), toolApproval: new ToolApprovalGate('progress-test', { isLive: () => true }) })
  const events = []
  try { for await (const event of session.events()) events.push(event) }
  finally { await session.cancel() }
  expect(events.filter(event => event.type === 'progress')).toEqual([{ type: 'progress' }])
  expect(events.at(-1)).toMatchObject({ type: 'exit', outcome: 'succeeded' })
})
