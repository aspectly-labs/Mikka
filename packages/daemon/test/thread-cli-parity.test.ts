import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli'
import { writeFileAtomic, writeJsonAtomic } from '../src/fs-util'
import { accountDataDir, daemonPaths } from '../src/paths'
import { runThreadCli } from '../src/thread-cli'
import { cleanupTempDirs, tempDir } from './helpers'

afterEach(() => {
  cleanupTempDirs()
})

function makeIo() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    io: {
      out: (line: string) => stdout.push(line),
      err: (line: string) => stderr.push(line),
    },
  }
}

describe('mikka CLI parity: login, logout, new, stop', () => {
  it('logs in with mkp_ or mksvc_, persists 0600 cli-auth.json without leaking token, and reuses saved credentials across commands', async () => {
    const dir = tempDir()
    const selfHosted = 'https://mikka.internal.example/app'
    const secretPat = 'mkp_super_secret_pat_value_12345'
    const workspaceId = randomUUID()
    const botId = randomUUID()
    const threadId = randomUUID()
    const turnId = randomUUID()
    const seenAuthHeaders: { url: string; method: string; auth: string | null; version: string | null }[] = []

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      seenAuthHeaders.push({
        url,
        method,
        auth: headers.get('authorization'),
        version: headers.get('x-mikka-api-version'),
      })
      if (url === `${selfHosted}/api/v1/me`) {
        return Response.json({
          principalKind: 'account',
          workspaceId,
          userId: 'user_alice',
          scopes: ['threads:read', 'threads:write', 'bots:read'],
          apiVersion: 1,
        })
      }
      if (url === `${selfHosted}/api/v1/threads`) {
        if (method === 'GET') return Response.json({ threads: [] })
        return Response.json({
          threadId,
          eventId: turnId,
          duplicate: false,
          botId,
          workspaceId,
          requestId: headers.get('idempotency-key'),
          status: 'accepted',
        }, { status: 202 })
      }
      if (url === `${selfHosted}/api/v1/bots`) {
        return Response.json({
          bots: [{ id: botId, name: 'Main Factory', publicRole: 'Foreman', ownedByOwner: true }],
        })
      }
      if (url === `${selfHosted}/api/v1/threads/${threadId}/stop`) {
        return Response.json({
          threadId,
          stopped: true,
          alreadyIdle: false,
          stoppedRunIds: [],
          stoppedTurnId: turnId,
        })
      }
      return new Response('not found', { status: 404 })
    })

    const loginIo = makeIo()
    const loginCode = await runThreadCli(
      ['login', '--server', selfHosted, '--data-dir', dir, '--token-stdin', '--json'],
      loginIo.io,
      { fetch: mockFetch, env: {}, readStdin: async () => `${secretPat}\n` },
    )
    expect(loginCode).toBe(0)
    expect(loginIo.stderr).toEqual([])
    const combinedLoginOut = loginIo.stdout.join('\n')
    expect(combinedLoginOut).not.toContain(secretPat)
    expect(JSON.parse(combinedLoginOut)).toMatchObject({
      loggedIn: true,
      serverUrl: selfHosted,
      principalKind: 'account',
      workspaceId,
      userId: 'user_alice',
    })

    const authFile = daemonPaths(dir).cliAuth
    expect(existsSync(authFile)).toBe(true)
    expect(existsSync(daemonPaths(dir).device)).toBe(false)
    if (process.platform !== 'win32') {
      expect(statSync(authFile).mode & 0o777).toBe(0o600)
    }

    // Saved credentials seamlessly authenticate threads, new, and stop without --token or MIKKA_API_TOKEN.
    const listIo = makeIo()
    expect(await runThreadCli(['threads', '--data-dir', dir], listIo.io, { fetch: mockFetch, env: {} })).toBe(0)
    const newIo = makeIo()
    expect(await runThreadCli(['new', 'Audit', 'caches', '--data-dir', dir], newIo.io, { fetch: mockFetch, env: {} })).toBe(0)
    const stopIo = makeIo()
    expect(await runThreadCli(['stop', threadId, '--data-dir', dir], stopIo.io, { fetch: mockFetch, env: {} })).toBe(0)

    expect(seenAuthHeaders.every(call => call.auth === `Bearer ${secretPat}` && call.version === '1')).toBe(true)
    expect(newIo.stdout.join('\n')).toContain(`Created thread ${threadId}`)
    expect(stopIo.stdout.join('\n')).toContain(`Stopped thread ${threadId} (turn ${turnId})`)

    // Explicit --token / MIKKA_API_TOKEN overrides saved cli-auth.json.
    const overrideToken = 'mkp_override_token_999'
    const overrideIo = makeIo()
    expect(await runThreadCli(['threads', '--data-dir', dir], overrideIo.io, {
      fetch: mockFetch,
      env: { MIKKA_API_TOKEN: overrideToken },
    })).toBe(0)
    expect(seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${overrideToken}`)

    // Service key login via interactive hidden prompt also succeeds without echoing the token.
    const svcDir = tempDir()
    const svcToken = 'mksvc_service_identity_secret_42'
    const svcId = randomUUID()
    const svcFetch: typeof fetch = vi.fn(async () => Response.json({
      principalKind: 'service',
      workspaceId,
      serviceIdentityId: svcId,
      scopes: [],
      apiVersion: 1,
    }))
    const svcIo = makeIo()
    const svcCode = await runThreadCli(
      ['login', '--server', selfHosted, '--data-dir', svcDir],
      svcIo.io,
      { fetch: svcFetch, env: {}, promptSecret: async () => svcToken },
    )
    expect(svcCode).toBe(0)
    expect(svcIo.stdout.join('\n')).toContain(svcId)
    expect(svcIo.stdout.join('\n')).not.toContain(svcToken)
    expect(svcIo.stderr).toEqual([])
  })

  it('isolates self-hosted servers strictly: blocks cross-server login, cross-server token leakage, and orv_ tokens', async () => {
    const serverA = 'https://server-a.example/mikka'
    const serverB = 'https://server-b.example/mikka'
    const dirWithDevice = tempDir()
    writeJsonAtomic(daemonPaths(dirWithDevice).device, { serverUrl: serverA, ownerId: 'alice', credential: 'orv_device_cred' })

    const mockFetch = vi.fn()

    // 1. Refuse login to Server B inside a --data-dir bound to Server A via device.json.
    const mismatchLogin = makeIo()
    expect(await runThreadCli(
      ['login', '--server', serverB, '--data-dir', dirWithDevice, '--token', 'mkp_valid_token'],
      mismatchLogin.io,
      { fetch: mockFetch, env: {} },
    )).toBe(1)
    expect(mismatchLogin.stderr[0]).toContain('different server')
    expect(existsSync(daemonPaths(dirWithDevice).cliAuth)).toBe(false)

    // 2. Refuse daemon orv_ tokens on mikka login before touching the network.
    const orvLogin = makeIo()
    expect(await runThreadCli(
      ['login', '--server', serverA, '--data-dir', dirWithDevice, '--token', 'orv_daemon_secret'],
      orvLogin.io,
      { fetch: mockFetch, env: {} },
    )).toBe(1)
    expect(orvLogin.stderr[0]).toContain('mkp_...')
    expect(orvLogin.stderr.join('\n')).not.toContain('orv_daemon_secret')
    expect(mockFetch).not.toHaveBeenCalled()

    // 3. Refuse cross-server token reuse when cli-auth.json belongs to Server A and --server / MIKKA_PUBLIC_URL names Server B.
    const authDir = tempDir()
    writeJsonAtomic(daemonPaths(authDir).cliAuth, {
      serverUrl: serverA,
      token: 'mkp_server_a_only',
      principalKind: 'account',
      workspaceId: randomUUID(),
      userId: 'alice',
      scopes: ['threads:read'],
    })

    const leakViaFlag = makeIo()
    expect(await runThreadCli(
      ['threads', '--server', serverB, '--data-dir', authDir],
      leakViaFlag.io,
      { fetch: mockFetch, env: {} },
    )).toBe(1)
    expect(leakViaFlag.stderr[0]).toContain('different server')

    const leakViaEnv = makeIo()
    expect(await runThreadCli(
      ['threads', '--data-dir', authDir],
      leakViaEnv.io,
      { fetch: mockFetch, env: { MIKKA_PUBLIC_URL: serverB } },
    )).toBe(1)
    expect(leakViaEnv.stderr[0]).toContain('different server')

    // 4. Default per-server accountDataDir also isolates Server A from Server B and rejects tampered cli-auth.json.
    const xdgHome = tempDir()
    const env = { XDG_CONFIG_HOME: xdgHome, HOME: xdgHome }
    const defaultDirB = accountDataDir('prod', serverB, null, env)
    writeJsonAtomic(daemonPaths(defaultDirB).cliAuth, {
      serverUrl: serverA,
      token: 'mkp_tampered_from_a',
      principalKind: 'account',
      workspaceId: randomUUID(),
      userId: 'alice',
      scopes: ['threads:read'],
    })
    const tamperedIo = makeIo()
    expect(await runThreadCli(['threads', '--server', serverB], tamperedIo.io, { fetch: mockFetch, env })).toBe(1)
    expect(tamperedIo.stderr[0]).toContain('refusing to send token across servers')
    expect(mockFetch).not.toHaveBeenCalled()

    // 5. Logout removes cli-auth.json without touching device.json and refuses cross-server logout.
    writeJsonAtomic(daemonPaths(dirWithDevice).cliAuth, {
      serverUrl: serverA,
      token: 'mkp_valid_for_a',
      principalKind: 'account',
      workspaceId: randomUUID(),
      userId: 'alice',
    })
    const badLogout = makeIo()
    expect(await runThreadCli(['logout', '--server', serverB, '--data-dir', dirWithDevice], badLogout.io, { env: {} })).toBe(1)
    expect(existsSync(daemonPaths(dirWithDevice).cliAuth)).toBe(true)

    const goodLogout = makeIo()
    expect(await runThreadCli(['logout', '--data-dir', dirWithDevice], goodLogout.io, { env: {} })).toBe(0)
    expect(existsSync(daemonPaths(dirWithDevice).cliAuth)).toBe(false)
    expect(existsSync(daemonPaths(dirWithDevice).device)).toBe(true)
    expect(JSON.parse(readFileSync(daemonPaths(dirWithDevice).device, 'utf8')).credential).toBe('orv_device_cred')

    const repeatLogout = makeIo()
    expect(await runThreadCli(['logout', '--data-dir', dirWithDevice, '--json'], repeatLogout.io, { env: {} })).toBe(0)
    expect(JSON.parse(repeatLogout.stdout.join('\n'))).toEqual({ loggedOut: false, serverUrl: serverA })
  })

  it('supports mikka new with explicit --bot, repeatable --repo, --plan, Idempotency-Key, --follow SSE, and multi-bot disambiguation', async () => {
    const server = 'https://self.example/mikka'
    const botA = randomUUID()
    const botB = randomUUID()
    const threadId = randomUUID()
    const eventId = randomUUID()
    const workspaceId = randomUUID()
    const key = randomUUID()

    const requests: { url: string; method: string; headers: Headers; body?: Record<string, unknown> }[] = []
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      requests.push({ url, method, headers, body })

      if (url === `${server}/api/v1/threads` && method === 'POST') {
        return Response.json({
          threadId,
          eventId,
          duplicate: false,
          botId: (body?.botId as string) ?? botA,
          workspaceId,
          requestId: headers.get('idempotency-key'),
          status: 'accepted',
        }, { status: 202 })
      }
      if (url === `${server}/api/v1/threads/${threadId}/stream`) {
        const payload = [
          `event: status\ndata: ${JSON.stringify({ runId: threadId, status: 'running', summary: null })}\n\n`,
          `event: delta\ndata: ${JSON.stringify({ runId: threadId, delta: 'Working on plan...' })}\n\n`,
          `event: done\ndata: ${JSON.stringify({ status: 'succeeded' })}\n\n`,
        ].join('')
        return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
      }
      if (url === `${server}/api/v1/bots`) {
        return Response.json({
          bots: [
            { id: botA, name: 'Backend Factory', publicRole: 'Foreman', ownedByOwner: true },
            { id: botB, name: 'Frontend Factory', publicRole: 'Foreman', ownedByOwner: true },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    })

    // 1. Explicit --bot + --repo + --plan + --key + --follow
    const planIo = makeIo()
    const planCode = await runThreadCli([
      'new', 'Draft', 'migration', 'plan',
      '--bot', botA,
      '--repo', 'v2/github.com/aspectly-labs/Mikka',
      '--plan',
      '--key', key,
      '--follow',
      '--server', server,
      '--token', 'mkp_test',
    ], planIo.io, { fetch: mockFetch, env: {} })
    expect(planCode).toBe(0)
    expect(planIo.stderr).toEqual([])
    expect(requests).toHaveLength(2)
    expect(requests[0]!.url).toBe(`${server}/api/v1/threads`)
    expect(requests[0]!.headers.get('idempotency-key')).toBe(key)
    expect(requests[0]!.body).toEqual({
      message: 'Draft migration plan',
      botId: botA,
      repositoryKeys: ['v2/github.com/aspectly-labs/mikka'],
      repositoryKey: 'v2/github.com/aspectly-labs/mikka',
      needsSpec: true,
    })
    expect(requests[1]!.url).toBe(`${server}/api/v1/threads/${threadId}/stream`)
    expect(planIo.stdout.join('\n')).toContain(`Created thread ${threadId}`)
    expect(planIo.stdout.join('\n')).toContain('Working on plan...')
    expect(planIo.stdout.join('\n')).toContain('[done] succeeded')

    // 2. Repeatable --repo (multi-repo without --plan) omits guessed repositoryKey; multi-repo with --plan is rejected.
    const multiIo = makeIo()
    expect(await runThreadCli([
      'new', 'Sync contracts',
      '--bot', botA,
      '--repo', 'v2/github.com/aspectly-labs/mikka',
      '--repo', 'v2/github.com/aspectly-labs/mikka-frontend',
      '--json',
      '--server', server,
      '--token', 'mkp_test',
    ], multiIo.io, { fetch: mockFetch, env: {} })).toBe(0)
    expect(requests.at(-1)?.body).toEqual({
      message: 'Sync contracts',
      botId: botA,
      repositoryKeys: ['v2/github.com/aspectly-labs/mikka', 'v2/github.com/aspectly-labs/mikka-frontend'],
    })
    expect(JSON.parse(multiIo.stdout.join('\n')).threadId).toBe(threadId)

    const multiPlanIo = makeIo()
    expect(await runThreadCli([
      'new', 'Plan two repos',
      '--bot', botA,
      '--repo', 'v2/github.com/aspectly-labs/mikka',
      '--repo', 'v2/github.com/aspectly-labs/mikka-frontend',
      '--needs-spec',
      '--server', server,
      '--token', 'mkp_test',
    ], multiPlanIo.io, { fetch: mockFetch, env: {} })).toBe(2)
    expect(multiPlanIo.stderr[0]).toContain('--plan requires a single target repository')

    // 3. Multiple owned Bots with --bot omitted prints available Bots and exits 2.
    const multiBotIo = makeIo()
    expect(await runThreadCli(
      ['new', 'Ambiguous bot', '--server', server, '--token', 'mkp_test'],
      multiBotIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(2)
    expect(multiBotIo.stderr.join('\n')).toContain('Multiple Bots available')
    expect(multiBotIo.stderr.join('\n')).toContain(botA)
    expect(multiBotIo.stderr.join('\n')).toContain('Backend Factory')
    expect(multiBotIo.stderr.join('\n')).toContain(botB)

    // 4. Minimal PAT without bots:read (403 on GET /api/v1/bots) falls back to server default Bot.
    const minimalPatFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      if (url === `${server}/api/v1/bots`) return Response.json({ error: 'interop_scope_required' }, { status: 403 })
      return Response.json({
        threadId,
        eventId,
        duplicate: false,
        botId: botA,
        workspaceId,
        requestId: new Headers(init?.headers).get('idempotency-key'),
        status: 'accepted',
      }, { status: 202 })
    })
    const minimalIo = makeIo()
    expect(await runThreadCli(
      ['new', 'Minimal PAT thread', '--server', server, '--token', 'mkp_threads_write_only'],
      minimalIo.io,
      { fetch: minimalPatFetch, env: {} },
    )).toBe(0)
    expect(minimalIo.stdout[0]).toContain(`Created thread ${threadId}`)
  })

  it('supports mikka stop for active runs, already-idle idempotency, 404/403 propagation, and top-level runCli dispatch', async () => {
    const server = 'https://self.example/mikka'
    const threadId = randomUUID()
    const runId = randomUUID()
    let mode: 'running' | 'idle' | '404' | '403' = 'running'
    const seenKeys: string[] = []

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      expect(String(input)).toBe(`${server}/api/v1/threads/${threadId}/stop`)
      expect(init?.method).toBe('POST')
      const headers = new Headers(init?.headers)
      expect(headers.get('x-mikka-api-version')).toBe('1')
      seenKeys.push(headers.get('idempotency-key') ?? '')
      if (mode === '404') return Response.json({ error: 'interop_not_found' }, { status: 404 })
      if (mode === '403') return Response.json({ error: 'interop_scope_required' }, { status: 403 })
      if (mode === 'idle') {
        return Response.json({
          threadId,
          stopped: false,
          alreadyIdle: true,
          stoppedRunIds: [],
          stoppedTurnId: null,
        })
      }
      return Response.json({
        threadId,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds: [runId],
        stoppedTurnId: null,
      })
    })

    const activeIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--key', 'cli_stop_1', '--server', server, '--token', 'mkp_test'],
      activeIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(0)
    expect(seenKeys[0]).toBe('cli_stop_1')
    expect(activeIo.stdout[0]).toBe(`Stopped thread ${threadId} (runs ${runId})`)

    mode = 'idle'
    const idleIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--json', '--server', server, '--token', 'mkp_test'],
      idleIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(0)
    expect(JSON.parse(idleIo.stdout.join('\n'))).toEqual({
      threadId,
      stopped: false,
      alreadyIdle: true,
      stoppedRunIds: [],
      stoppedTurnId: null,
    })

    mode = '404'
    const notFoundIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--server', server, '--token', 'mkp_test'],
      notFoundIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(1)
    expect(notFoundIo.stderr[0]).toContain('HTTP 404')

    mode = '403'
    const forbiddenIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--server', server, '--token', 'mkp_test'],
      forbiddenIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(1)
    expect(forbiddenIo.stderr[0]).toContain('HTTP 403')

    // Top-level runCli routes login/new/stop to thread CLI without hijacking daemon login.
    const helpLoginIo = makeIo()
    expect(await runCli(['login', '--help'], helpLoginIo.io)).toBe(0)
    expect(helpLoginIo.stdout.join('\n')).toContain('mikka login')
    expect(helpLoginIo.stdout.join('\n')).toContain('mikka new')
    expect(helpLoginIo.stdout.join('\n')).toContain('mikka stop')
  })

  it('enforces 0700 profile dirs, 0600 auth files, symlink rejection, and atomic temp cleanup on write failure', async () => {
    const root = tempDir()
    const nestedProfile = join(root, 'new-profile')
    const server = 'https://self.example/mikka'
    const workspaceId = randomUUID()
    const mockFetch: typeof fetch = vi.fn(async () => Response.json({
      principalKind: 'account',
      workspaceId,
      userId: 'user_bob',
      scopes: ['threads:read'],
      apiVersion: 1,
    }))

    const loginIo = makeIo()
    expect(await runThreadCli(
      ['login', '--server', server, '--data-dir', nestedProfile, '--token', 'mkp_secret_perm_check'],
      loginIo.io,
      { fetch: mockFetch, env: {} },
    )).toBe(0)
    if (process.platform !== 'win32') {
      expect(statSync(nestedProfile).mode & 0o777).toBe(0o700)
      expect(statSync(daemonPaths(nestedProfile).cliAuth).mode & 0o777).toBe(0o600)
    }

    // writeFileAtomic cleans up its random O_EXCL temp file if rename fails (e.g. target is a directory).
    const collisionDir = join(root, 'collision-target')
    mkdirSync(collisionDir)
    expect(() => writeFileAtomic(collisionDir, 'mkp_must_not_leak')).toThrow()
    expect(readdirSync(root).filter(name => name.includes('.tmp'))).toEqual([])

    // Symlink at cli-auth.json must be rejected fail-closed without following target or calling fetch.
    const symlinkDir = tempDir()
    const decoyTarget = join(root, 'decoy-auth.json')
    writeFileSync(decoyTarget, JSON.stringify({
      serverUrl: server,
      token: 'mkp_symlink_target_token',
      principalKind: 'account',
      workspaceId,
      userId: 'user_decoy',
      scopes: ['threads:read'],
    }))
    symlinkSync(decoyTarget, daemonPaths(symlinkDir).cliAuth)

    const unusedFetch = vi.fn()
    const symlinkIo = makeIo()
    expect(await runThreadCli(
      ['threads', '--server', server, '--data-dir', symlinkDir],
      symlinkIo.io,
      { fetch: unusedFetch, env: {} },
    )).toBe(1)
    expect(symlinkIo.stderr[0]).toContain('Saved CLI credentials file is invalid')
    expect(unusedFetch).not.toHaveBeenCalled()

    // Logout removes only the symlink, never the target file.
    const logoutIo = makeIo()
    expect(await runThreadCli(['logout', '--server', server, '--data-dir', symlinkDir], logoutIo.io, { env: {} })).toBe(0)
    expect(existsSync(decoyTarget)).toBe(true)
  })

  it('fails closed on explicit empty --token or MIKKA_API_TOKEN without falling back to saved credentials', async () => {
    const dir = tempDir()
    const server = 'https://self.example/mikka'
    const threadId = randomUUID()
    writeJsonAtomic(daemonPaths(dir).cliAuth, {
      serverUrl: server,
      token: 'mkp_saved_ambient_token',
      principalKind: 'account',
      workspaceId: randomUUID(),
      userId: 'user_alice',
      scopes: ['threads:read', 'threads:write'],
    })

    const unusedFetch = vi.fn()

    const emptyFlagIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--data-dir', dir, '--token', ''],
      emptyFlagIo.io,
      { fetch: unusedFetch, env: { MIKKA_API_TOKEN: 'mkp_env_should_not_be_used' } },
    )).toBe(2)
    expect(emptyFlagIo.stderr[0]).toContain('Expected a non-empty API token for --token')

    const whitespaceFlagIo = makeIo()
    expect(await runThreadCli(
      ['threads', '--data-dir', dir, '--token', '   '],
      whitespaceFlagIo.io,
      { fetch: unusedFetch, env: {} },
    )).toBe(2)
    expect(whitespaceFlagIo.stderr[0]).toContain('Expected a non-empty API token for --token')

    const emptyEnvIo = makeIo()
    expect(await runThreadCli(
      ['stop', threadId, '--data-dir', dir],
      emptyEnvIo.io,
      { fetch: unusedFetch, env: { MIKKA_API_TOKEN: '   ' } },
    )).toBe(2)
    expect(emptyEnvIo.stderr[0]).toContain('MIKKA_API_TOKEN is set but empty')
    expect(unusedFetch).not.toHaveBeenCalled()
  })

  it('exits 1 cleanly without crashing when an upstream proxy returns non-JSON HTML on 200', async () => {
    const server = 'https://self.example/mikka'
    const threadId = randomUUID()
    const htmlFetch: typeof fetch = vi.fn(async () => new Response('<html><body>Proxy error</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }))

    for (const argv of [
      ['login', '--server', server, '--data-dir', tempDir(), '--token', 'mkp_test'],
      ['threads', '--server', server, '--token', 'mkp_test'],
      ['new', 'Hello', '--bot', randomUUID(), '--server', server, '--token', 'mkp_test'],
      ['stop', threadId, '--server', server, '--token', 'mkp_test'],
    ]) {
      const io = makeIo()
      expect(await runThreadCli(argv, io.io, { fetch: htmlFetch, env: {} })).toBe(1)
      expect(io.stderr[0]).toContain('invalid JSON response')
    }
  })

  it('rejects empty or null-byte --data-dir and refuses to remove a directory at cli-auth.json', async () => {
    const unusedFetch = vi.fn()
    for (const badDir of ['', '   ', '/tmp/mikka\0evil']) {
      const io = makeIo()
      expect(await runThreadCli(['logout', '--data-dir', badDir], io.io, { fetch: unusedFetch, env: {} })).toBe(2)
      expect(io.stderr[0]).toContain('--data-dir')
    }

    const dir = tempDir()
    const authDir = daemonPaths(dir).cliAuth
    mkdirSync(authDir)

    const logoutIo = makeIo()
    expect(await runThreadCli(['logout', '--data-dir', dir], logoutIo.io, { fetch: unusedFetch, env: {} })).toBe(1)
    expect(logoutIo.stderr[0]).toContain('not a file')
    expect(existsSync(authDir)).toBe(true)

    const threadsIo = makeIo()
    expect(await runThreadCli(['threads', '--data-dir', dir], threadsIo.io, { fetch: unusedFetch, env: {} })).toBe(1)
    expect(threadsIo.stderr[0]).toContain('Saved CLI credentials file is invalid')
    expect(unusedFetch).not.toHaveBeenCalled()
  })
})
