// HttpServerLink and `mikka daemon login` against a scripted fetch: paths,
// headers, credentials (the device session everywhere), status handling and response
// decoding with the packages/protocol schemas.
import { afterEach, describe, expect, it, vi } from "vitest"

import { CLIENT_VERSION_HEADER, RUN_CREDENTIALS_HEADER, RUN_LEASE_MS, SUBSCRIPTION_MODEL_CATALOGUE_HEADER, emptyRunReport } from "@mikka/protocol"
import { defaultRunPolicy } from "@mikka/protocol/agent-policy"
import { TEAM_SKILL_HEADER } from '@mikka/protocol/skill'
import { RECOVERY_WORKTREE_HEADER, MODEL_GATEWAY_LOOPBACK_HEADER, CUSTOM_TASK_BRANCH_HEADER } from "@mikka/protocol/device"
import { TASK_SECRETS_HEADER, TASK_SECRETS_VERSION } from '@mikka/protocol/task-secrets'
import { MCP_CHECK_HEADER, type McpDeviceCheckCommand } from '@mikka/protocol/mcp-check'

import {
  DaemonError,
  DaemonUpgradeRequiredError,
  DeviceSessionRequiredError,
  RunNotPinnedHereError,
  ServerUnreachableError,
} from "../src/errors"
import { deviceLogin, LoginError } from "../src/login"
import { HttpServerLink, SessionRejectedError } from "../src/server-link-http"
import { Daemon } from "../src/main"
import { readJson, writeJsonAtomic } from "../src/fs-util"
import { createLogger } from "../src/log"
import { Outbox } from "../src/outbox"
import { DAEMON_VERSION } from "../src/paths"
import { blueprintGrant, cleanupTempDirs, gatewayCredential, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

interface Call {
  method: string
  path: string
  auth: string | null
  version: string | null
  body: unknown
  redirect: RequestInit["redirect"]
}

function scripted(respond: (call: Call) => Response | Promise<Response>): {
  fetch: typeof fetch
  calls: Call[]
} {
  const calls: Call[] = []
  const impl = (async (url: URL | string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const call: Call = {
      method: init?.method ?? "GET",
      path: new URL(String(url)).pathname + new URL(String(url)).search,
      auth: headers.get("authorization"),
      version: headers.get(CLIENT_VERSION_HEADER),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      redirect: init?.redirect,
    }
    if (call.path.includes("/policy-snapshot?")) return new Response(null,{status:404})
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { fetch: impl, calls }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

// Safe shape captured from the deployment-protection response; no credentials or access links.
const PROTECTION_401 = {
  access: "protected", error: { message: "Protected deployment", code: "401" },
  mcp: {}, message: "Protected deployment", protection: {},
}

const INFO = {
  name: "mac",
  platform: "darwin",
  arch: "arm64",
  daemonVersion: "0.0.1",
  protocolVersion: 1,
  harnesses: [],
}
const SOON = () => new Date(Date.now() + 10 * 60_000).toISOString()

const assignment = (runId: string) => ({
  runId,
  issueId: "issue-1",
  deviceId: "dev-1",
  repoId: "repo-1",
  baseBranch: "main",
  harness: "mock",
  prompt: "Do it",
  leaseExpiresAt: SOON(),
})

describe("HttpServerLink", () => {
  it('negotiates standalone claims and rejects an assignment for a different device', async () => {
    const threadId = crypto.randomUUID()
    const modelCredential = { kind: 'provider', protocol: 'openai', baseUrl: 'https://fixture.invalid/api/model-gateway/openai/v1',
      key: 'mkg_' + 'g'.repeat(43) }
    const link = new HttpServerLink('https://fixture.invalid', (async (_url, init) => {
      expect(new Headers(init?.headers).get('x-mikka-standalone-thread')).toBe('1')
      expect(new Headers(init?.headers).get('x-mikka-standalone-prelaunch')).toBe('1')
      return json({ ...assignment('run-1'), issueId: null, threadId, baseBranch: undefined,
        harness: 'codex', kind: 'implement', blueprint: blueprintGrant(), model: 'fixture-model', modelCredential, acceptsPrelaunchCancellation: true })
    }) as typeof fetch)
    await expect(link.claimRun('dev-1', 'run-1')).resolves.toMatchObject({ issueId: null, threadId, model: 'fixture-model', modelCredential, acceptsPrelaunchCancellation: true })
    await expect(link.claimRun('dev-2', 'run-1')).rejects.toThrow(/standalone thread/)
  })
  it.each(['begin', 'resume', 'send', 'complete'] as const)('cancels the capture %s transport with the final flush deadline', async stage => {
    let entered!: () => void, release!: (response: Response) => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let transportSignal: AbortSignal | null | undefined
    const fetcher: typeof fetch = async (_url, init) => {
      transportSignal = init?.signal
      entered()
      return new Promise<Response>((resolve, reject) => {
        release = resolve
        transportSignal?.addEventListener('abort', () => reject(transportSignal!.reason), { once: true })
      })
    }
    const link = new HttpServerLink('http://server.test', fetcher), deadline = new AbortController()
    const captureId = '00000000-0000-4000-8000-000000000001'
    const operation = stage === 'begin'
      ? link.beginCapture('run-1', { captureId, title: 'Evidence', contentType: 'image/png', size: 1, sha256: 'a'.repeat(64) }, deadline.signal)
      : stage === 'resume' ? link.resumeCapture('run-1', captureId, deadline.signal)
        : stage === 'send' ? link.sendCapture('run-1', captureId, { target: 'server' }, new Uint8Array([0]), 'image/png', deadline.signal)
          : link.completeCapture('run-1', captureId, deadline.signal)
    const result = operation.then(() => undefined, error => error)
    try {
      await started
      deadline.abort(new Error('Capture finalization deadline exceeded'))
      expect(transportSignal?.aborted).toBe(true)
      expect(await result).toBeInstanceOf(ServerUnreachableError)
    } finally { release(new Response(null, { status: 204 })); await result }
  })

  it('returns the authoritative checkpoint receipt through the authenticated upload', async () => {
    const checkpoint = { baseCommit: 'a'.repeat(40), patch: 'H4sIAAAAAAAAAwMAAAAAAAAAAAA=', files: 0, takenAt: '2099-01-01T00:00:00.000Z' }
    const receipt = { runId: 'run-1', takenAt: '2026-01-02T03:04:05.678Z' }
    const { fetch, calls } = scripted(call => call.path.endsWith('/register')
      ? json({ deviceId: 'dev-1', workspaceId: crypto.randomUUID() }, 201)
      : json(receipt))
    const link = new HttpServerLink('http://server.test', fetch)
    await link.registerDevice('fixture-checkpoint-device', INFO)
    expect(await link.checkpointRun('run-1', checkpoint)).toEqual(receipt)
    expect(calls[1]).toMatchObject({ method: 'POST', path: '/v1/runs/run-1/checkpoint',
      auth: 'Bearer fixture-checkpoint-device', body: checkpoint })
    expect(checkpoint.takenAt).toBe('2099-01-01T00:00:00.000Z')
  })

  it('keeps a legacy checkpoint 204 compatible without inventing a snapshot receipt', async () => {
    const checkpoint = { baseCommit: 'a'.repeat(40), patch: '', files: 0, takenAt: '2099-01-01T00:00:00.000Z' }
    const { fetch, calls } = scripted(() => new Response(null, { status: 204 }))
    expect(await new HttpServerLink('http://server.test', fetch).checkpointRun('run-1', checkpoint)).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  it('retains recovery and review when the turn would cross the 20 MiB JSON limit', async () => {
    const patch = 'A'.repeat(11_180_000)
    const review = { files: ['文'.repeat(500_000)], blobs: [{ base64: 'A'.repeat(5_580_000) }] }
    const checkpoint = { baseCommit: 'a'.repeat(40), files: 1, takenAt: '2026-01-01T00:00:00.000Z', patch, review }
    const { fetch, calls } = scripted(() => new Response(null, { status: 204 }))
    const link = new HttpServerLink('http://server.test', fetch)
    await link.checkpointRun('run-1', { ...checkpoint, turn: { state: 'ready', patch: 'A'.repeat(2_780_000) } })
    expect(calls[0]!.body).toEqual({ ...checkpoint, turn: { state: 'tooLarge' } })
  })

  it.each([
    ['another run', { runId: 'other-run', takenAt: '2026-01-02T03:04:05.678Z' }],
    ['missing server time', { runId: 'run-1' }],
    ['invalid server time', { runId: 'run-1', takenAt: 'not-a-time' }],
    ['noncanonical server time', { runId: 'run-1', takenAt: '2026-01-02T03:04:05.678+00:00' }],
    ['unknown fields', { runId: 'run-1', takenAt: '2026-01-02T03:04:05.678Z', unverified: true }],
  ] as const)('rejects a checkpoint response with %s', async (_reason, receipt) => {
    const checkpoint = { baseCommit: 'a'.repeat(40), patch: '', files: 0, takenAt: '2099-01-01T00:00:00.000Z' }
    const { fetch, calls } = scripted(() => json(receipt))
    await expect(new HttpServerLink('http://server.test', fetch).checkpointRun('run-1', checkpoint)).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('advertises strict local-worktree continuation and preserves the required assignment', async () => {
    const inputContext = [{ kind: 'plan', text: 'Approved work' }]
    const fetcher = (async (_url, init) => {
      expect(new Headers(init?.headers).get('x-mikka-run-input-context')).toBe('1')
      expect(new Headers(init?.headers).get('x-mikka-task-mcp')).toBe('1')
      expect(new Headers(init?.headers).get('x-mikka-task-mcp-tool-filter')).toBe('1')
      expect(new Headers(init?.headers).get(RECOVERY_WORKTREE_HEADER)).toBe('1')
      expect(new Headers(init?.headers).get(RUN_CREDENTIALS_HEADER)).toBe('1')
      expect(new Headers(init?.headers).get(SUBSCRIPTION_MODEL_CATALOGUE_HEADER)).toBe('1')
      expect(new Headers(init?.headers).get(TEAM_SKILL_HEADER)).toBe('1')
      expect(new Headers(init?.headers).get(MODEL_GATEWAY_LOOPBACK_HEADER)).toBe('1')
      expect(new Headers(init?.headers).get(TASK_SECRETS_HEADER)).toBe(TASK_SECRETS_VERSION)
      return json({...assignment('run-1'),inputContext,continuesRunId:'lost-run',requireWorktreeContinuation:true})
    }) as typeof fetch
    const result=await new HttpServerLink('http://server.test',fetcher).claimRun('dev-1','run-1')
    expect(result.inputContext).toEqual(inputContext)
    expect(result.requireWorktreeContinuation).toBe(true)
  })
  it('accepts a loopback gateway assignment only for the configured server origin', async () => {
    const key = 'mkg_' + 'a'.repeat(43)
    for (const origin of ['http://127.0.0.1:3000', 'http://127.0.0.1:3001', 'http://localhost:3000']) {
      const modelCredential = { kind: 'provider', protocol: 'openai', baseUrl: origin + '/mikka/api/model-gateway/openai/v1', key }
      const { fetch } = scripted(() => json({ ...assignment('run-1'), harness: 'codex', kind: 'implement', blueprint: blueprintGrant(), modelCredential }))
      const claimed = new HttpServerLink('http://127.0.0.1:3000/mikka', fetch).claimRun('dev-1', 'run-1')
      if (origin === 'http://127.0.0.1:3000') expect((await claimed).modelCredential).toEqual(modelCredential)
      else await expect(claimed).rejects.toThrow('Loopback model gateway unavailable')
    }
  })

  it('advertises and accepts the configured task branch for native GitHub delivery', async () => {
    const branch = 'team/changes/task-7'
    const fetcher = (async (_url, init) => {
      expect(new Headers(init?.headers).get(CUSTOM_TASK_BRANCH_HEADER)).toBe('1')
      return json({ ...assignment('run-1'), pushBranch: branch, github: { endpoint: 'http://server.test/api/runs/github-token', repository: 'owner/repo', branch } })
    }) as typeof fetch
    const result = await new HttpServerLink('http://server.test', fetcher).claimRun('dev-1', 'run-1')
    expect(result.pushBranch).toBe(branch)
    expect(result.github?.branch).toBe(branch)
  })
  it('a claim delivers task grants for the whole run; the report renews nothing', async () => {
    const grant = { name: 'VENDOR_KEY', capability: 'synthetic-opaque-initial', expiresAt: SOON(), origin: 'https://api.example.com' }
    const access = { version: 1, endpoint: 'http://server.test/v1/task-secrets/run-1', grants: [grant], unavailable: ['SIGNING_KEY'] }
    const github = { endpoint: 'http://server.test/api/runs/github-token', repository: 'owner/repo', token: 'synthetic-native-github', expiresAt: null }
    const modelCredential = gatewayCredential('openai')
    const { fetch, calls } = scripted(call => {
      if (call.path.endsWith('/register')) return json({ deviceId: 'dev-1', workspaceId: crypto.randomUUID() }, 201)
      expect(call.auth).toBe('Bearer fixture-task-device-session')
      if (call.path.endsWith('/claim')) return json({ ...assignment('run-1'), harness: 'codex', kind: 'implement', blueprint: blueprintGrant(), taskSecrets: access, github, modelCredential })
      expect(call.path).toBe('/v1/devices/dev-1/report')
      expect(call.body).toEqual({ harnesses: [], worktreeDiskBytes: 0 })
      return json({})
    })
    const link = new HttpServerLink('http://server.test', fetch)
    await link.registerDevice('fixture-task-device-session', INFO)
    const claimed = await link.claimRun('dev-1', 'run-1')
    expect(claimed.taskSecrets).toEqual(access)
    expect(claimed.github).toEqual(github)
    expect(claimed.modelCredential).toEqual(modelCredential)
    expect(await link.report('dev-1', { harnesses: [], worktreeDiskBytes: 0 })).toEqual({})
    expect(calls).toHaveLength(3)
  })
  it('uses only the claimed local lease for every provider/tool check', async () => {
    const fetcher = vi.fn(async () => { throw new Error('operation-time HTTP is forbidden') })
    const link = new HttpServerLink('http://server.test', fetcher)
    let live = true
    const check = vi.fn(() => { if (!live) throw new Error('local lease expired') })
    const gate = await link.prepareRunToolApproval({ ...assignment('run-1'), harness: 'codex', policy: defaultRunPolicy(), policyRevision: 'a'.repeat(64) }, new AbortController().signal, check)
    try {
      for (let i = 0; i < 100; i++) expect(await gate.checkLive()).toBe(true)
      live = false
      expect(await gate.checkLive()).toBe(false)
      expect(fetcher).not.toHaveBeenCalled()
      expect(check).toHaveBeenCalledTimes(101)
    } finally { gate.revoke() }
  })

  it('revokes a prepared approval gate when its run aborts, including before preparation', async () => {
    const { fetch, calls } = scripted(() => json({ live: true }))
    const link = new HttpServerLink('http://server.test', fetch)
    const run = { ...assignment('run-1'), harness:'codex' as const, policy:defaultRunPolicy(), policyRevision:'a'.repeat(64) }
    const before = new AbortController(); before.abort()
    const alreadyAborted = await link.prepareRunToolApproval(run, before.signal, () => {})
    expect(alreadyAborted.revoked).toBe(true)
    expect(await alreadyAborted.checkLive()).toBe(false)
    const during = new AbortController()
    const gate = await link.prepareRunToolApproval(run, during.signal, () => {})
    during.abort()
    expect(gate.revoked).toBe(true)
    expect(await gate.checkLive()).toBe(false)
    expect(calls).toHaveLength(0)
  })
  it('sends a private preview bypass only to the fixed HTTPS preview origin and refuses redirects', async () => {
    const previewSecret = 'fixture-preview-secret-1234567890'
    const fetcher: typeof fetch = async (url, init) => {
      expect(String(url)).toBe('https://fixture.vercel.app/mikka/v1/devices/register')
      expect(new Headers(init?.headers).get('x-vercel-protection-bypass')).toBe(previewSecret)
      expect(init?.redirect).toBe('error')
      return json({ deviceId: 'dev-1', workspaceId: crypto.randomUUID() }, 201)
    }
    await new HttpServerLink('https://fixture.vercel.app/mikka', fetcher, '1', previewSecret).registerDevice('session-1', INFO)
    expect(() => new HttpServerLink('https://attacker.example/mikka', fetcher, '1', previewSecret)).toThrow('Invalid preview transport')
    expect(() => new HttpServerLink('http://fixture.vercel.app/mikka', fetcher, '1', previewSecret)).toThrow('Invalid preview transport')
  })

  it("registers with the session and the client version header", async () => {
    const { fetch, calls } = scripted(() =>
      json({ deviceId: "dev-1", workspaceId: crypto.randomUUID() }, 201)
    )
    const link = new HttpServerLink("http://server.test", fetch, "1.2.3")
    expect(await link.registerDevice("session-1", INFO, "dev-old")).toEqual({
      deviceId: "dev-1",
    })
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/devices/register",
      auth: "Bearer session-1",
      version: "1.2.3",
      body: { ...INFO, deviceId: "dev-old" },
    })
  })

  it("uses the device session for the device's routes and the run's", async () => {
    const { fetch, calls } = scripted((call) => {
      if (call.path.endsWith("/claim")) return json(assignment("run-1"))
      if (call.path.endsWith("/events")) return json({ offset: "3" })
      if (call.path.endsWith("/report"))
        return json({})
      return new Response(null, { status: 204 })
    })
    const link = new HttpServerLink("http://server.test", fetch)
    await link.registerDevice("session-1", INFO).catch(() => undefined) // 204 has no body to decode; only sets the session
    calls.length = 0
    await link.claimRun("dev-1", "run-1")
    await link.appendRunChunks("run-1", {
      fromSeq: 1,
      chunks: [{ type: "start" }],
    })
    await link.report("dev-1", {
      harnesses: [],
      worktreeDiskBytes: 0,
    })
    await link.updateRun("run-1", { state: "running" })
    await link.completeRun("run-1", {
      stopReason: "error",
      report: emptyRunReport(),
    })
    expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
      ["POST", "/v1/devices/dev-1/runs/run-1/claim", "Bearer session-1"],
      ["POST", "/v1/runs/run-1/events", "Bearer session-1"],
      ["POST", "/v1/devices/dev-1/report", "Bearer session-1"],
      ["PATCH", "/v1/runs/run-1", "Bearer session-1"],
      ["POST", "/v1/runs/run-1/complete", "Bearer session-1"],
    ])
  })

  it("reads valid releases and device commands alongside run commands", async () => {
    const command = { id: "6f1c2b8e-2a8e-4c39-9d1a-3b5d7c9e1f20", kind: "update" }
    const answers = [
      { commands: [], daemonVersions: { min: "0.0.299", latest: "0.0.401" }, deviceCommands: [command] },
      { commands: [] }, // an older server
      { commands: [], daemonVersions: { min: "0.0.299", latest: "0.0.401; rm -rf ~" }, deviceCommands: [{ id: "x", kind: "format" }] },
    ]
    const { fetch, calls } = scripted(() => json(answers[calls.length - 1]))
    const link = new HttpServerLink("http://server.test", fetch)
    const result = await link.fetchCommands("d", { updates: { daemonLatest: "0.0.400", skipDeviceCommands: ["c1"] } })
    expect(calls[0]!.path).toBe("/v1/devices/d/commands?wait=0&daemonLatest=0.0.400&skipDeviceCommands=c1")
    expect(result).toEqual(answers[0])
    await expect(link.fetchCommands("d", { updates: { daemonLatest: "0.0.400" } })).resolves.toEqual({ commands: [] })
    expect(calls[1]!.path).toBe("/v1/devices/d/commands?wait=0&daemonLatest=0.0.400")
    await expect(link.fetchCommands("d")).resolves.toEqual({ commands: [] })
  })

  it("426 from a claim is the update-required refusal, with the release the server names", async () => {
    const { fetch } = scripted(() => json({ error: "daemonUpgradeRequired", daemonVersions: { min: "0.0.299", latest: "0.0.401" } }, 426))
    const error = await new HttpServerLink("http://server.test", fetch).claimRun("d", "r").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaemonUpgradeRequiredError)
    expect((error as DaemonUpgradeRequiredError).latest).toBe("0.0.401")
  })

  it('sends its hosted reader version and preserves upgrade causes on JSON and binary requests', async () => {
    const cause = { code: 'api_version_below_floor', version: 1, minimum: 2 }
    const fetcher: typeof fetch = async (_url, init) => {
      expect(new Headers(init?.headers).get('x-mikka-api-version')).toBe('1')
      return json({ error: 'update_required', minVersion: '2', minApiVersion: 2, message: 'Update Mikka before continuing.', cause }, 426)
    }
    const link = new HttpServerLink('http://server.test', fetcher)
    for (const operation of [() => link.claimRun('d', 'r'), () => link.sendCapture('r', 'capture', { target: 'server' }, Uint8Array.of(1), 'image/png')]) {
      const error = await operation().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(DaemonUpgradeRequiredError)
      expect(error).toMatchObject({ cause, message: 'This daemon is too old for the server; update it.' })
    }
  })

  it('decodes owner-requested STDIO checks only through the versioned device transport and accepts older servers', async () => {
    const command: McpDeviceCheckCommand = { id: '6f1c2b8e-2a8e-4c39-9d1a-3b5d7c9e1f20', expiresAt: SOON(),
      server: { name: 'mcp_fixture', transport: 'stdio', command: 'node', args: [], env: {} } }
    let response: unknown = { commands: [], mcpChecks: [command] }
    const link = new HttpServerLink('http://server.test', (async (_url, init) => {
      expect(new Headers(init?.headers).get(MCP_CHECK_HEADER)).toBe('1')
      return json(response)
    }) as typeof fetch)
    expect(await link.fetchCommands('device')).toEqual({ commands: [], mcpChecks: [command] })
    response = { commands: [] }
    expect(await link.fetchCommands('device')).toEqual({ commands: [] })
    response = { commands: [], mcpChecks: [{ ...command, server: { ...command.server, command: 'bad\u0000command' } }] }
    await expect(link.fetchCommands('device')).rejects.toThrow()
  })

  it("409 on a claim: no open session means redial; anything else is another device's run", async () => {
    for (const [body, kind] of [[{ error: "deviceSessionRequired" }, DeviceSessionRequiredError], [{ error: "Run is not queued for this device." }, RunNotPinnedHereError]] as const) {
      const { fetch } = scripted(() => json(body, 409))
      const error = await new HttpServerLink("http://server.test", fetch).claimRun("d", "r").catch((e: unknown) => e)
      expect(error).toBeInstanceOf(kind)
    }
  })

  it("replays the same prelaunch receipt if an older replica rejected it during rollout", async () => {
    let upgraded = false
    const { fetch, calls } = scripted(() => upgraded
      ? new Response(null, { status: 204 })
      : json({ error: "Invalid completion." }, 400))
    const link = new HttpServerLink("http://server.test", fetch)
    const outbox = new Outbox(tempDir(), link, createLogger())
    const cancelled = (observedAt: string) => ({
      stopReason: "cancelled",
      report: { ...emptyRunReport(), safePoint: {
        session: "not_started", workspace: "absent", checkpoint: "unavailable", observedAt,
      } },
    } as const)
    try {
      await expect(link.completeRun("expired", cancelled(new Date(Date.now() - RUN_LEASE_MS).toISOString())))
        .rejects.toMatchObject({ code: 400 })
      await expect(link.completeRun("other", { stopReason: "cancelled", report: emptyRunReport() }))
        .rejects.toMatchObject({ code: 400 })
      const completion = cancelled(new Date().toISOString())
      outbox.push("run-1", { kind: "complete", completion })
      await outbox.flushAll()
      expect(outbox.pending()).toBe(1)
      upgraded = true
      await outbox.flushAll()
      expect(outbox.pending()).toBe(0)
      expect(calls.at(-1)?.body).toEqual(completion)
    } finally {
      await outbox.close()
    }
  })

  it("maps statuses: 5xx/429/network retry later, 409 on claim, 401 needs login", async () => {
    const statuses = [503, 429, 409, 401, 400]
    let i = 0
    const { fetch } = scripted(() => {
      const status = statuses[i++]!
      return json({ error: status === 401 ? "Unauthorized" : "x" }, status)
    })
    const link = new HttpServerLink("http://server.test", fetch)
    await expect(link.pendingRuns("d")).rejects.toBeInstanceOf(
      ServerUnreachableError
    )
    await expect(link.pendingRuns("d")).rejects.toBeInstanceOf(
      ServerUnreachableError
    )
    await expect(link.claimRun("d", "r")).rejects.toBeInstanceOf(
      RunNotPinnedHereError
    )
    await expect(link.pendingRuns("d")).rejects.toBeInstanceOf(
      SessionRejectedError
    )
    const refused = await link.pendingRuns("d").catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(DaemonError)
    expect(refused).not.toBeInstanceOf(ServerUnreachableError)

    const offline = new HttpServerLink("http://server.test", (async () => {
      throw new TypeError("fetch failed")
    }) as typeof fetch)
    await expect(offline.listRepos("d")).rejects.toBeInstanceOf(
      ServerUnreachableError
    )
  })

  it("does not follow deployment SSO redirects or mistake their 401 for device rejection", async () => {
    let directRejection = false
    const { fetch, calls } = scripted(call => directRejection
      ? json({ error: "Unauthorized" }, 401)
      : call.redirect === "manual"
        ? Response.redirect("https://sso.example.test/login", 302)
        : json({ error: "Deployment SSO required" }, 401))
    const link = new HttpServerLink("https://preview.example.test/mikka", fetch)
    const redirected = await link.registerDevice("valid-device-session", INFO).catch((error: unknown) => error)
    expect(redirected).toBeInstanceOf(ServerUnreachableError)
    expect(redirected).not.toBeInstanceOf(SessionRejectedError)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ path: "/mikka/v1/devices/register", redirect: "manual" })
    await expect(link.claimRun("dev-1", "run-1", new AbortController().signal)).rejects.toBeInstanceOf(ServerUnreachableError)
    expect(calls[1]).toMatchObject({ method: "POST", path: "/mikka/v1/devices/dev-1/runs/run-1/claim", redirect: "manual" })
    directRejection = true
    await expect(link.claimRun("dev-1", "run-1")).rejects.toBeInstanceOf(SessionRejectedError)
    expect(calls.every(call => call.auth === "Bearer valid-device-session")).toBe(true)
    const ssoResponse = json({ error: "Deployment SSO required" }, 401)
    Object.defineProperty(ssoResponse, "redirected", { value: true })
    const followed = new HttpServerLink("https://preview.example.test/mikka", scripted(() => ssoResponse).fetch)
    await expect(followed.registerDevice("valid-device-session", INFO)).rejects.toBeInstanceOf(ServerUnreachableError)
  })

  it.each(["redirect", "protection401"] as const)("preserves the saved credential on %s and removes it only for the app's 401", async protection => {
    let directRejection = false
    // Default Fetch follows the deployment's 302 and receives the SSO endpoint's 401.
    const { fetch, calls } = scripted(call => directRejection
      ? json({ error: "Unauthorized" }, 401)
      : protection === "protection401" ? json(PROTECTION_401, 401)
      : call.redirect === "manual"
        ? Response.redirect("https://sso.example.test/login", 302)
        : json({ error: "Deployment SSO required" }, 401))
    const link = new HttpServerLink("https://preview.example.test/mikka", fetch)
    const daemon = new Daemon({ dataDir: tempDir(), flavor: "dev", agentSandbox: null, link, log: createLogger({ level: "silent" }) })
    const device = { credential: "valid-device-session" }
    // Exercise the sync boundary without starting the daemon's local RPC server.
    Reflect.set(daemon, "device", device)
    Reflect.set(daemon, "inventory", { harnesses: [] })
    writeJsonAtomic(daemon.paths.device, device)
    await daemon.syncWithServer()
    expect(calls).toHaveLength(1)
    expect(readJson(daemon.paths.device)).toEqual(device)
    expect(Reflect.get(daemon, "device").credential).toBe(device.credential)
    directRejection = true
    await daemon.syncWithServer()
    expect(readJson(daemon.paths.device)).toEqual({})
    expect(Reflect.get(daemon, "device").credential).toBeUndefined()
  })

  it.each([PROTECTION_401, { error: "Unauthorized", protection: {} }, { error: "Unknown gateway failure" }])(
    "does not revoke a session for an unrecognized direct 401 body %j", async body => {
      const { fetch } = scripted(() => json(body, 401))
      const link = new HttpServerLink("https://preview.example.test/mikka", fetch)
      await expect(link.registerDevice("valid-device-session", INFO)).rejects.toBeInstanceOf(ServerUnreachableError)
      await expect(link.claimRun("dev-1", "run-1", new AbortController().signal)).rejects.toBeInstanceOf(ServerUnreachableError)
    },
  )

  it.each(["Unauthorized", "authRequired"])("recognizes the app's exact %s 401 without consuming its response", async error => {
    const response = json({ error }, 401)
    const link = new HttpServerLink("https://preview.example.test/mikka", scripted(() => response).fetch)
    const call = error === "authRequired" ? link.validateSkillReceipt("run", "receipt") : link.registerDevice("revoked-session", INFO)
    await expect(call).rejects.toBeInstanceOf(SessionRejectedError)
    expect(response.bodyUsed).toBe(false)
    expect(await response.json()).toEqual({ error })
  })

  it("refuses a response that does not match the protocol", async () => {
    const { fetch } = scripted(() =>
      json({ ...assignment("r"), harness: "unknown" })
    )
    const link = new HttpServerLink("http://server.test", fetch)
    await expect(link.claimRun("d", "r")).rejects.toThrow(/unexpected response/)
  })
})

describe('machine run control without remote permission checks (#1505)', () => {
  afterEach(() => vi.useRealTimers())
  it('checks the local lease on demand and needs no timer or auth request', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn(async () => { throw new Error('no per-operation or idle HTTP') })
    const link = new HttpServerLink('http://server.test', fetcher)
    const controller = new AbortController()
    const check = vi.fn()
    const gate = await link.prepareRunToolApproval({ ...assignment('run-1'), harness: 'codex', policy: defaultRunPolicy(), policyRevision: 'a'.repeat(64) }, controller.signal, check)
    try {
      await vi.advanceTimersByTimeAsync(600_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(check).not.toHaveBeenCalled()
      expect(await gate.checkLive()).toBe(true)
      check.mockImplementationOnce(() => { throw Error('lease expired') })
      expect(await gate.checkLive()).toBe(false)
      controller.abort()
      expect(gate.revoked).toBe(true)
      expect(await gate.checkLive()).toBe(false)
      expect(check).toHaveBeenCalledTimes(2)
      expect(fetcher).not.toHaveBeenCalled()
    } finally { gate.revoke() }
  })
})

describe("mikka daemon login (device authorization)", () => {
  const grant = {
    device_code: "dc-1",
    user_code: "ABCD-EFGH",
    verification_uri: "https://server.test/mikka/device",
    verification_uri_complete: "https://server.test/mikka/device?user_code=ABCD-EFGH",
    expires_in: 600,
    interval: 5,
  }

  it("shows the code, polls until approved and returns only a device token", async () => {
    const answers = [
      json({ error: "authorization_pending" }, 400),
      json({ error: "slow_down" }, 400),
      json({ access_token: `orv_${'d'.repeat(43)}`, token_type: "Bearer" }),
    ]
    const { fetch, calls } = scripted((call) =>
      call.path === "/api/auth/device/code" ? json(grant) : answers.shift()!
    )
    const waits: number[] = []
    const shown: string[] = []
    const token = await deviceLogin({
      serverUrl: "http://server.test",
      fetchImpl: fetch,
      deviceName: "build-box",
      prompt: (code) => shown.push(code.user_code),
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(token).toBe(`orv_${'d'.repeat(43)}`)
    expect(shown).toEqual(["ABCD-EFGH"])
    // The approval page shows which machine asks (RFC 8628 §5.4).
    expect(calls[0]?.body).toEqual({
      client_id: "mikka-daemon",
      device_name: "build-box",
      device_platform: process.platform,
      device_arch: process.arch,
      client_version: DAEMON_VERSION,
    })
    expect(calls[1]?.body).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "dc-1",
      client_id: "mikka-daemon",
    })
    // slow_down adds 5 s to the interval (RFC 8628).
    expect(waits).toEqual([5_000, 5_000, 10_000])
  })

  it("stops on a denied or expired code", async () => {
    for (const error of ["access_denied", "expired_token"] as const) {
      const { fetch } = scripted((call) =>
        call.path === "/api/auth/device/code"
          ? json(grant)
          : json({ error }, 400)
      )
      const failure = await deviceLogin({
        serverUrl: "http://server.test",
        fetchImpl: fetch,
        prompt: () => undefined,
        sleep: async () => undefined,
      }).catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(LoginError)
      expect((failure as LoginError).reason).toBe(error)
    }
  })

  it("never persists a web session from an unupgraded server", async () => {
    const { fetch } = scripted(call => call.path === '/mikka/api/auth/device/code'
      ? json(grant) : json({ access_token: 'browser-session-token' }))
    await expect(deviceLogin({ serverUrl: 'https://server.test/mikka', fetchImpl: fetch, prompt: () => undefined, sleep: async () => undefined }))
      .rejects.toThrow('Device login failed')
  })

  it('CLI login sends its reader version and shows the update command with the server cause', async () => {
    const cause = { code: 'api_version_below_floor', version: 1, minimum: 2 }
    const prompt = vi.fn()
    const sleep = vi.fn()
    const fetchImpl: typeof fetch = async (_url, init) => {
      expect(new Headers(init?.headers).get('x-mikka-api-version')).toBe('1')
      return json({ error: 'update_required', minVersion: '2', minApiVersion: 2, message: 'Update Mikka before continuing.', cause }, 426)
    }
    await expect(deviceLogin({ serverUrl: 'https://server.test', fetchImpl, prompt, sleep }))
      .rejects.toMatchObject({ cause, message: 'This daemon is too old for the server. Update it first: npm install -g @aspectlylabs/mikka@latest' })
    expect(prompt).not.toHaveBeenCalled()
    expect(sleep).not.toHaveBeenCalled()
  })
})


const initialRepository = { repoId: 'repo-1', path: 'v2/github.com/fixture/repository', name: 'repository',
  remoteUrl: 'https://github.com/fixture/repository.git', setup: { approved: true, copyFiles: ['.env.local'], command: 'npm ci' }, networkAllow: ['registry.npmjs.org'] }

it('requests and decodes the initial repository only on the explicitly selected claim', async () => {
  const calls: { path: string; initial: string | null }[] = []
  const link = new HttpServerLink('https://fixture.invalid', (async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.push({ path, initial: new Headers(init?.headers).get('x-mikka-initial-repository') })
    return json(path.endsWith('/repos') ? { repos: [initialRepository] } : { ...assignment('run-1'), repo: initialRepository })
  }) as typeof fetch)
  const first = await link.claimRun('dev-1', 'run-1', undefined, { initialRepository: true })
  expect(first.repo).toEqual(initialRepository)
  await link.claimRun('dev-1', 'run-1')
  await link.listRepos('dev-1')
  expect(calls.map(call => call.initial)).toEqual(['1', null, null])
})

it.each([undefined, { ...initialRepository, setup: { ...initialRepository.setup, approved: 'wrong' } }])('drops unknown or malformed initial settings while retaining the assignment', async repo => {
  const link = new HttpServerLink('https://fixture.invalid', (async () => json({ ...assignment('run-1'), remoteUrl: initialRepository.remoteUrl, repo })) as typeof fetch)
  const result = await link.claimRun('dev-1', 'run-1', undefined, { initialRepository: true })
  expect(result.runId).toBe('run-1')
  expect(result.repo).toBeUndefined()
})
