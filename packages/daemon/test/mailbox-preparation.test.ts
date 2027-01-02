import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { RunAssignment } from '@mikka/protocol'
import { BASELINE_ARTIFACT, BASELINE_SKILL } from './fixture-skill'
import type { AgentAdapter, StartOptions } from '../src/adapters/types'
import { checkoutEnvironmentRepositories, prepareThreadRepositories } from '../src/environment-repositories'
import { createLogger } from '../src/log'
import { headCommit } from '../src/agents/checkpoint'
import type { OutboxItem } from '../src/outbox'
import { RepositoryCache } from '../src/repositories'
import { createRunMailbox } from '../src/run-mailbox'
import { RunJournal } from '../src/runs/journal'
import { RunSupervisor, type SupervisorDeps } from '../src/runs/supervisor'
import { acquireCloudWorkspaceControl } from '../src/runs/workspace-control'
import { WorktreeManager } from '../src/worktrees'
import { blueprintGrant, cleanupTempDirs, gatewayCredential, loseDeviceSession, makeRepo, tempDir, waitFor } from './helpers'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  cleanupTempDirs()
})

async function fixture(options: { cloneFailure?: boolean; pausedMethod?: string; delayedAbort?: boolean; lateHandoff?: boolean } = {}) {
  const root = tempDir(), source = await makeRepo()
  const remote = pathToFileURL(options.cloneFailure ? join(root, 'missing.git') : source).href
  const repositories = new RepositoryCache(join(root, 'cache'), true)
  const worktrees = new WorktreeManager(join(root, 'worktrees'))
  const journal = new RunJournal(join(root, 'journal.json'))
  const endpoint = new URL('https://mikka.invalid/mikka/api/mcp')
  const assignment: RunAssignment = { runId: randomUUID(), issueId: randomUUID(), deviceId: randomUUID(), repoId: randomUUID(),
    harness: 'mock', prompt: 'The complete task prompt', remoteUrl: remote, baseBranch: 'main',
    leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    mcp: { url: endpoint.href, token: 'mkw_' + 'x'.repeat(43), mailbox: true } }
  const repositoryEntered = deferred<AbortSignal>(), repositoryRelease = deferred(), repositoryDone = deferred()
  const handshakeEntered = deferred<AbortSignal>(), handshakeRelease = deferred(), handshakeAborted = deferred(), abortDrain = deferred()
  const handoffEntered = deferred(), handoffRelease = deferred(), opened = deferred<StartOptions>()
  if (!options.delayedAbort) abortDrain.resolve()
  if (!options.lateHandoff) handoffRelease.resolve()
  const methods: string[] = [], records: OutboxItem[] = []
  const close = vi.fn(async () => {})
  const start = vi.fn<AgentAdapter['start']>(async value => {
    opened.resolve(value)
    return { sessionId: 'session', async *events() { yield { type: 'exit', outcome: 'cancelled' } }, async cancel() {}, async send() {} }
  })
  const transport: typeof fetch = async (_url, init) => {
    const packet = JSON.parse(String(init?.body)) as { id?: number; method: string }
    methods.push(packet.method)
    if (packet.method === (options.pausedMethod ?? 'tools/list')) {
      const signal = init!.signal!, abort = deferred()
      const onAbort = () => { handshakeAborted.resolve(); abort.resolve() }
      signal.addEventListener('abort', onAbort, { once: true })
      handshakeEntered.resolve(signal)
      try {
        if (signal.aborted) onAbort()
        await Promise.race([handshakeRelease.promise, abort.promise.then(async () => {
          await abortDrain.promise
          signal.throwIfAborted()
        })])
        signal.throwIfAborted()
      } finally { signal.removeEventListener('abort', onAbort) }
    }
    if (packet.method === 'notifications/initialized') return new Response(null, { status: 202 })
    return Response.json({ jsonrpc: '2.0', id: packet.id, result: packet.method === 'initialize'
      ? { protocolVersion: '2025-03-26' } : { tools: [{ name: 'mailbox_inbox' }, { name: 'untrusted_extra' }] } })
  }
  const prepareRunMailbox = vi.fn<NonNullable<SupervisorDeps['prepareRunMailbox']>>(async (claimed, signal, check) => {
    const mailbox = await createRunMailbox({ assignment: claimed, endpoint, signal, check, fetch: transport })
    if (!mailbox) return undefined
    handoffEntered.resolve()
    await handoffRelease.promise
    return { ...mailbox, async close() { await close(); await mailbox.close() } }
  })
  const deps: SupervisorDeps = { adapterStateDir: join(root, 'adapters'), journal, worktrees, log: createLogger({ level: 'silent' }),
    adapters: new Map([['mock', { harness: 'mock', capabilities: { supportsInterject: false, supportsResume: false }, envAllow: [],
      start, async resume() { throw Error('Unexpected resume') } }]]),
    outbox: { push(_id: string, record: OutboxItem) { records.push(record) }, async compact() {}, lastChunkSeq() { return 0 } } as unknown as SupervisorDeps['outbox'],
    repository: () => ({ repoId: assignment.repoId, name: 'fixture', path: repositories.pathFor(remote) }),
    baseRef: () => repositories.baseRef(remote, 'main'),
    prepareRepository: async (_claimed, signal) => {
      repositoryEntered.resolve(signal)
      const aborted = deferred()
      const onAbort = () => aborted.resolve()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        if (signal.aborted) onAbort()
        await Promise.race([repositoryRelease.promise, aborted.promise])
        signal.throwIfAborted()
        await repositories.prepare(remote, signal)
        repositoryDone.resolve()
      } finally { signal.removeEventListener('abort', onAbort) }
    }, prepareRunMailbox,
  }
  const supervisor = new RunSupervisor(deps)
  cleanups.push(async () => {
    repositoryRelease.resolve(); handshakeRelease.resolve(); handoffRelease.resolve(); abortDrain.resolve()
    await supervisor.stop(); await supervisor.idle()
  })
  return { root, supervisor, deps, assignment, methods, records, close, start, opened, prepareRunMailbox,
    repositoryEntered, repositoryRelease, repositoryDone, handshakeEntered, handshakeRelease, handshakeAborted, abortDrain, handoffEntered, handoffRelease }
}

it.each(['codex', 'claude_code'] as const)(
  'refuses a restored %s job before preparing a workspace when its Blueprint grant is missing or mismatched', async harness => {
    const f = await fixture()
    const adapter = f.deps.adapters.get('mock')!
    f.deps.adapters = new Map(f.deps.adapters).set(harness, { ...adapter, harness })
    const prepare = vi.spyOn(f.deps, 'prepareRepository')
    f.repositoryRelease.resolve()
    const assignments = [undefined, blueprintGrant('review')].map(blueprint => ({
      ...f.assignment, runId: randomUUID(), harness, kind: 'implement' as const, blueprint, mcp: undefined,
    }))
    for (const assignment of assignments) {
      f.deps.journal.put({ assignment, state: 'preparing', sessionId: null, worktree: null, lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
    }
    await f.supervisor.resumeAll()
    await f.supervisor.idle()
    for (const { runId } of assignments) expect(f.deps.journal.get(runId)?.error).toContain('Blueprint')
    expect(prepare).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
  },
)

it.each(['codex', 'claude_code'] as const)(
  'refuses a restored %s job without a matching gateway even when its Blueprint grant is valid', async harness => {
    const f = await fixture()
    const adapter = f.deps.adapters.get('mock')!
    f.deps.adapters = new Map(f.deps.adapters).set(harness, { ...adapter, harness })
    const prepare = vi.spyOn(f.deps, 'prepareRepository')
    f.repositoryRelease.resolve()
    const assignment = { ...f.assignment, harness, blueprint: blueprintGrant(), mcp: undefined }
    f.deps.journal.put({ assignment, state: 'preparing', sessionId: null, worktree: null, lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
    await f.supervisor.resumeAll()
    const mismatch = { ...assignment, runId: randomUUID(), modelCredential: gatewayCredential(harness === 'codex' ? 'anthropic' : 'openai') }
    f.supervisor.start(mismatch)
    await f.supervisor.idle()
    for (const { runId } of [assignment, mismatch]) expect(f.deps.journal.get(runId)?.error).toContain('gateway credential')
    expect(prepare).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
  },
)

it.each(['restart', 'missing worktree', 'managed credential', 'subscription'] as const)(
  'does not start a new native Goal after losing its exact activation boundary: %s', async scenario => {
    const f = await fixture()
    const adapter = f.deps.adapters.get('mock')!
    f.deps.adapters = new Map(f.deps.adapters).set('codex', { ...adapter, harness: 'codex', capabilities: { ...adapter.capabilities, supportsResume: true } })
    const assignment = { ...f.assignment, blueprint: blueprintGrant(), harness: 'codex' as const, mcp: undefined, modelCredential: gatewayCredential('openai'),
      codexGoal: { id: randomUUID(), runId: f.assignment.runId, objective: 'Verify the fixture', tokenBudget: 1_000 } }
    const managed = vi.fn<NonNullable<SupervisorDeps['startCredential']>>((_assignment, options) => adapter.start(options))
    if (scenario === 'restart') {
      f.deps.journal.put({ assignment, state: 'preparing', sessionId: null, worktree: null, lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
      await f.supervisor.resumeAll()
      expect(f.deps.journal.get(assignment.runId)?.stopReason).toBe('blocked')
    } else {
      const continuation = { ...assignment, continuesRunId: randomUUID(), resumeSessionId: 'native-original' }
      if (scenario !== 'missing worktree') {
        if (scenario === 'managed credential') f.deps.startCredential = managed
        else {
          continuation.subscriptionBinding = { bindingId: randomUUID(), ownerId: 'fixture-owner', workspaceId: randomUUID(), consumerId: randomUUID(), route: 'codex_cli' }
          continuation.subscriptionContext = { accountId: 'fixture-account', revision: 1, route: 'codex_cli', modelId: 'fixture-model', expiresAt: new Date(Date.now() + 60_000).toISOString() }
          f.deps.startSubscription = managed
        }
      }
      f.repositoryRelease.resolve()
      f.supervisor.start(continuation)
      await f.supervisor.idle()
      expect(f.deps.journal.get(assignment.runId)?.error).toContain('The original Codex Goal session is unavailable')
    }
    expect(f.start).not.toHaveBeenCalled()
    expect(managed).not.toHaveBeenCalled()
  },
)

it.each(['missing worktree', 'managed credential'] as const)(
  'keeps an unavailable native Claude Goal control from starting a fresh run: %s', async scenario => {
    const f = await fixture()
    const adapter = f.deps.adapters.get('mock')!
    f.deps.adapters = new Map(f.deps.adapters).set('claude_code', {
      ...adapter, harness: 'claude_code', capabilities: { ...adapter.capabilities, supportsResume: true },
    })
    const assignment: RunAssignment = {
      ...f.assignment, blueprint: blueprintGrant(), harness: 'claude_code', mcp: undefined, modelCredential: gatewayCredential('anthropic'),
      continuesRunId: randomUUID(), resumeSessionId: 'native-original',
      followUpControl: { kind: 'slash', name: 'goal', args: 'clear' },
    }
    const managed = vi.fn<NonNullable<SupervisorDeps['startCredential']>>((_assignment, options) => adapter.start(options))
    if (scenario === 'managed credential') f.deps.startCredential = managed
    f.repositoryRelease.resolve()
    f.supervisor.start(assignment)
    await f.supervisor.idle()
    expect(f.deps.journal.get(assignment.runId)?.error).toContain('Original Claude session is unavailable for Goal')
    expect(f.start).not.toHaveBeenCalled()
    expect(managed).not.toHaveBeenCalled()
  },
)

it('keeps a stopped Claude Goal worktree available for native status and resume', async () => {
  const f = await fixture()
  const assignment: RunAssignment = { ...f.assignment, harness: 'claude_code',
    followUpControl: { kind: 'slash', name: 'goal', args: 'Verify the fixture' } }
  f.deps.journal.put({ assignment, state: 'cancelled', stopReason: 'cancelled', sessionId: 'native-original',
    worktree: f.deps.worktrees.pathFor(assignment.runId), lastSeq: 0, error: null, updatedAt: new Date().toISOString() })
  const discard = vi.spyOn(f.deps.worktrees, 'discardIfEmpty').mockResolvedValue(true)
  expect(await f.supervisor.discardIfEmpty(assignment.runId)).toBe(false)
  expect(await f.supervisor.discardIfEmpty(assignment.runId, assignment.runId)).toBe(false)
  expect(discard).not.toHaveBeenCalled()
})

it.each(['repository', 'mailbox'] as const)('overlaps the enabled mailbox with clone and joins both when %s finishes first', async first => {
  const f = await fixture()
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).toHaveBeenCalledOnce()
  await f.handshakeEntered.promise
  expect(f.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
  expect(f.start).not.toHaveBeenCalled()
  if (first === 'repository') {
    f.repositoryRelease.resolve(); await f.repositoryDone.promise
  } else {
    f.handshakeRelease.resolve(); await f.handoffEntered.promise
  }
  await nextTurn()
  expect(f.start).not.toHaveBeenCalled()
  f.repositoryRelease.resolve(); f.handshakeRelease.resolve()
  const opened = await f.opened.promise
  expect(opened.prompt).toBe(f.assignment.prompt)
  expect(opened.mailbox?.tools.map(tool => tool.name)).toEqual(['mailbox_inbox'])
  await f.supervisor.idle()
  expect(f.close).toHaveBeenCalledOnce()
})

it('aborts and drains the read-ahead repository without starting mailbox or CLI when initial policy refuses', async () => {
  const f = await fixture(), entered = deferred(), release = deferred()
  f.deps.verifyRunPolicy = async () => { entered.resolve(); await release.promise; throw Error('Policy rejected') }
  f.supervisor.start(f.assignment)
  try {
    await entered.promise
    const repositorySignal = await f.repositoryEntered.promise
    expect(repositorySignal.aborted).toBe(false)
    expect(f.prepareRunMailbox).not.toHaveBeenCalled()
    expect(f.methods).toEqual([])
    expect(f.records).toEqual([])
    release.resolve()
    // Keep the fake clone's normal release blocked. Only the real abort
    // signal can settle its promise and allow the supervisor to drain it.
    await f.supervisor.idle()
    expect(repositorySignal.aborted).toBe(true)
    expect(f.prepareRunMailbox).not.toHaveBeenCalled()
    expect(f.methods).toEqual([])
    expect(f.start).not.toHaveBeenCalled()
    expect(f.supervisor.activeRunIds()).toEqual([])
    expect(f.supervisor.get(f.assignment.runId).error).toBe('Policy rejected')
  } finally {
    release.resolve(); f.repositoryRelease.resolve()
    await f.supervisor.idle()
  }
})

it.each(['digest', 'team-authorization'] as const)('keeps the initial Skill %s check before mailbox and clone', async mode => {
  const f = await fixture(), entered = deferred(), release = deferred()
  f.assignment.skills = [BASELINE_SKILL]
  if (!f.assignment.issueId) throw Error('Task fixture required')
  f.assignment.skillReceipt = { id: randomUUID(), runId: f.assignment.runId, issueId: f.assignment.issueId,
    deviceId: f.assignment.deviceId, repoId: f.assignment.repoId, agentId: randomUUID(), assignedAt: new Date().toISOString(),
    leaseExpiresAt: f.assignment.leaseExpiresAt!, artifact: { ...BASELINE_ARTIFACT,
      ...(mode === 'digest' ? { sha256: '0'.repeat(64) } : { registryId: 'mikka-team' }) } }
  f.deps.revalidateSkillAssignment = async () => { entered.resolve(); await release.promise; throw Error('Skill withdrawn') }
  f.supervisor.start(f.assignment)
  if (mode === 'team-authorization') {
    await entered.promise
    expect(f.prepareRunMailbox).not.toHaveBeenCalled()
    release.resolve()
  }
  await f.supervisor.idle()
  expect(f.prepareRunMailbox).not.toHaveBeenCalled()
  expect(f.start).not.toHaveBeenCalled()
  expect(f.supervisor.get(f.assignment.runId).error).toBe(mode === 'digest' ? 'Assigned Skill artifact digest mismatch' : 'Skill withdrawn')
})

it('aborts and drains a pending mailbox request when the actual clone fails', async () => {
  const f = await fixture({ cloneFailure: true, pausedMethod: 'initialize', delayedAbort: true })
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).toHaveBeenCalledOnce()
  const signal = await f.handshakeEntered.promise
  f.repositoryRelease.resolve()
  await f.handshakeAborted.promise
  expect(signal.aborted).toBe(true)
  let ended = false
  const ending = f.supervisor.idle().then(() => { ended = true })
  await nextTurn()
  expect(ended).toBe(false)
  expect(f.supervisor.activeRunIds()).toEqual([f.assignment.runId])
  f.abortDrain.resolve()
  await ending
  expect(f.methods).toEqual(['initialize'])
  expect(f.start).not.toHaveBeenCalled()
  expect(f.supervisor.get(f.assignment.runId)).toMatchObject({ state: 'failed', stopReason: 'error' })
  expect(f.records.filter(record => record.kind === 'complete')).toHaveLength(1)
})

it('closes a completed mailbox exactly once when clone fails afterwards', async () => {
  const f = await fixture({ cloneFailure: true })
  f.handshakeRelease.resolve()
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).toHaveBeenCalledOnce()
  await f.handoffEntered.promise
  f.repositoryRelease.resolve()
  await f.supervisor.idle()
  expect(f.close).toHaveBeenCalledOnce()
  expect(f.start).not.toHaveBeenCalled()
})

it.each(['cancel', 'revoke', 'shutdown'] as const)('aborts a late mailbox handoff on %s and closes it before releasing the run', async mode => {
  const f = await fixture({ lateHandoff: true })
  f.handshakeRelease.resolve()
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).toHaveBeenCalledOnce()
  await f.handoffEntered.promise
  const signal = f.prepareRunMailbox.mock.calls[0]![1]
  const stopping = mode === 'cancel' ? f.supervisor.cancel(f.assignment.runId)
    : mode === 'shutdown' ? f.supervisor.stop() : Promise.resolve(loseDeviceSession(f.supervisor))
  expect(signal.aborted).toBe(true)
  f.repositoryRelease.resolve()
  await nextTurn()
  expect(f.supervisor.activeRunIds()).toEqual([f.assignment.runId])
  expect(f.close).not.toHaveBeenCalled()
  f.handoffRelease.resolve()
  await stopping; await f.supervisor.idle()
  expect(f.close).toHaveBeenCalledOnce()
  expect(f.start).not.toHaveBeenCalled()
  expect(f.records.filter(record => record.kind === 'complete')).toHaveLength(mode === 'shutdown' ? 0 : 1)
})

it.each(['repository', 'mailbox'] as const)('certifies an unstarted standalone cancellation only after %s cleanup', async stage => {
  const f = await fixture({ lateHandoff: true })
  const { runId } = f.assignment
  const releasing = deferred(), released = deferred()
  const release = vi.fn(async () => { releasing.resolve(); await released.promise })
  f.deps.acquireWorkspaceControl = async () => ({ setWorktree() {}, release })
  f.deps.verifyRunPolicy = async () => {}
  f.supervisor.start({ ...f.assignment, issueId: null, threadId: randomUUID(), acceptsPrelaunchCancellation: true })
  const repository = await f.repositoryEntered.promise
  f.handshakeRelease.resolve()
  await f.handoffEntered.promise
  if (stage === 'mailbox') {
    f.repositoryRelease.resolve()
    await waitFor(() => f.deps.journal.get(runId)?.worktree ?? false)
  }
  const stopping = f.supervisor.cancel(runId)
  try {
    await nextTurn()
    expect(repository.aborted).toBe(true)
    expect(f.records.some(item => item.kind === 'complete')).toBe(false)
    expect(f.start).not.toHaveBeenCalled()
    f.handoffRelease.resolve()
    await releasing.promise
    expect(f.close).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledWith(false)
    expect(f.records.some(item => item.kind === 'complete')).toBe(false)
  } finally { released.resolve(); f.handoffRelease.resolve() }
  await stopping
  expect(f.start).not.toHaveBeenCalled()
  expect(f.supervisor.get(runId).sessionId).toBeNull()
  const completions = f.records.filter(item => item.kind === 'complete')
  expect(completions).toHaveLength(1)
  expect(completions[0]?.completion.stopReason).toBe('cancelled')
  expect(completions[0]?.completion.report.safePoint).toEqual({
    session: 'not_started', workspace: stage === 'repository' ? 'absent' : 'ready',
    checkpoint: 'unavailable', observedAt: expect.any(String),
  })
})

it.each(['legacy', 'lease loss', 'failed close', 'shutdown'] as const)('withholds standalone pre-launch evidence on %s', async mode => {
  const f = await fixture({ lateHandoff: true })
  if (mode === 'failed close') f.close.mockRejectedValueOnce(Error('Mailbox cleanup failed'))
  f.supervisor.start({ ...f.assignment, issueId: null, threadId: randomUUID(),
    acceptsPrelaunchCancellation: mode === 'legacy' ? undefined : true })
  await f.repositoryEntered.promise
  f.handshakeRelease.resolve()
  await f.handoffEntered.promise
  const stopping = mode === 'lease loss' ? loseDeviceSession(f.supervisor)
    : mode === 'shutdown' ? f.supervisor.stop() : f.supervisor.cancel(f.assignment.runId)
  f.repositoryRelease.resolve()
  f.handoffRelease.resolve()
  await stopping
  await f.supervisor.idle()
  expect(f.start).not.toHaveBeenCalled()
  expect(f.close).toHaveBeenCalledOnce()
  const completions = f.records.filter(item => item.kind === 'complete')
  expect(completions).toHaveLength(mode === 'shutdown' ? 0 : 1)
  expect(completions[0]?.completion.report.safePoint).toBeUndefined()
})

it.runIf(process.platform === 'linux' && process.getuid?.() === 0)('reaps a blocked flock contender before certifying an untouched workspace', async () => {
  const f = await fixture(), root = tempDir()
  const receipt = join(root, 'machine.json'), lock = join(root, 'machine.lock')
  writeFileSync(join(root, 'version'), '1\n')
  writeFileSync(lock, '')
  writeFileSync(receipt, '{}')
  const holder = await acquireCloudWorkspaceControl({ runId: randomUUID(), deviceId: f.assignment.deviceId,
    signal: new AbortController().signal, onLost: vi.fn() }, root)
  try {
    const original = readFileSync(receipt, 'utf8'), inode = statSync(lock).ino
    const prepare = vi.spyOn(f.deps, 'prepareRepository')
    f.deps.acquireWorkspaceControl = ({ runId, deviceId }, signal, onLost) =>
      acquireCloudWorkspaceControl({ runId, deviceId, signal, onLost }, root)
    f.supervisor.start({ ...f.assignment, issueId: null, threadId: randomUUID(), acceptsPrelaunchCancellation: true })
    const pid = await waitFor<number>(() => {
      const line = readFileSync('/proc/locks', 'utf8').split('\n')
        .find(row => row.includes('-> FLOCK') && row.includes(':' + inode + ' '))
      return line ? Number(line.trim().split(/\s+/)[5]) : false
    })
    expect(pid).toBeGreaterThan(1)
    await f.supervisor.cancel(f.assignment.runId)
    expect(existsSync('/proc/' + pid)).toBe(false)
    expect(readFileSync(receipt, 'utf8')).toBe(original)
    expect(prepare).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.records.find(item => item.kind === 'complete')?.completion.report.safePoint)
      .toMatchObject({ session: 'not_started', workspace: 'absent' })
  } finally { await holder.release(false) }
})

it.each(['unknown', 'lost', 'release failed'] as const)('rejects pre-launch evidence when workspace control is %s', async mode => {
  const f = await fixture(), entered = deferred(), drain = deferred()
  f.deps.acquireWorkspaceControl = async (_assignment, _signal, lost) => {
    entered.resolve()
    await drain.promise
    if (mode === 'unknown') throw Error('No confirmed acquisition')
    if (mode === 'lost') lost()
    return { setWorktree() {}, async release() { if (mode === 'release failed') throw Error('No release acknowledgement') } }
  }
  f.supervisor.start({ ...f.assignment, issueId: null, threadId: randomUUID(), acceptsPrelaunchCancellation: true })
  await entered.promise
  const stopping = f.supervisor.cancel(f.assignment.runId)
  drain.resolve()
  await stopping
  expect(f.start).not.toHaveBeenCalled()
  const completion = f.records.find(item => item.kind === 'complete')?.completion
  expect(completion?.stopReason).toBe(mode === 'lost' ? 'device_lost' : 'cancelled')
  expect(completion?.report.safePoint).toBeUndefined()
})

it.each(['complete', 'failed add', 'setup pending', 'include pending', 'clone pending'] as const)(
  'stops during the first repository-less git worktree add (%s)', async mode => {
    const f = await fixture(), threadId = randomUUID()
    const { runId, deviceId, repoId } = f.assignment
    const cache = new RepositoryCache(join(f.root, 'cache'))
    const path = cache.threadPath(deviceId, threadId)
    const socket = join(f.root, 'checkout.sock'), entered = deferred<Socket>()
    const barrier = createServer(connection => entered.resolve(connection))
    await new Promise<void>(resolve => barrier.listen(socket, resolve))
    f.deps.repository = () => ({ repoId, path, name: 'Workspace' })
    f.deps.baseRef = async () => 'HEAD'
    f.deps.prepareRepository = async (_assignment, signal) => {
      await cache.prepareThread(deviceId, threadId, signal)
      if (mode === 'include pending') writeFileSync(join(path, '.worktreeinclude'), '.env.local\n')
      // Hold real Git inside worktree add, before its exit status is known.
      const hooks = join(path, '.git', 'hooks')
      mkdirSync(hooks, { recursive: true })
      writeFileSync(join(hooks, 'post-checkout'), `#!/usr/bin/env node
const connection = require('node:net').connect(${JSON.stringify(socket)})
connection.on('end', () => process.exit(${mode === 'failed add' ? 1 : 0}))
connection.setTimeout(15000, () => process.exit(1))
connection.resume()
`, { mode: 0o700 })
    }
    const bootstrap = vi.spyOn(f.deps.worktrees, 'bootstrap')
    f.handshakeRelease.resolve()
    try {
      f.supervisor.start({ ...f.assignment, issueId: null, threadId, acceptsPrelaunchCancellation: true,
        remoteUrl: undefined, baseBranch: undefined, projectEnvironment: { id: randomUUID(), revision: 1,
          setup: mode === 'setup pending' ? { approved: true, copyFiles: [], command: 'exit 1' } : undefined,
          startupRepositories: mode === 'clone pending' ? [{ key: 'v2/github.com/owner/repo', baseBranch: null }] : undefined } })
      const connection = await entered.promise
      const cancelling = f.supervisor.cancel(runId)
      expect(f.records.some(item => item.kind === 'complete')).toBe(false)
      connection.end()
      await cancelling
      expect(f.start).not.toHaveBeenCalled()
      expect(bootstrap).not.toHaveBeenCalled()
      const completion = f.records.find(item => item.kind === 'complete')?.completion
      const saved = new RunJournal(join(f.root, 'journal.json')).get(runId)
      expect(completion?.stopReason).toBe('cancelled')
      expect(saved?.sessionId).toBeNull()
      if (mode === 'complete') {
        const worktree = f.deps.worktrees.pathFor(runId)
        expect(saved).toMatchObject({ worktree, baseCommit: await headCommit(path, worktree) })
        expect(completion?.report.safePoint).toMatchObject({ session: 'not_started', workspace: 'ready' })
      } else {
        expect(saved?.worktree).toBeNull()
        expect(completion?.report.safePoint).toBeUndefined()
      }
    } finally { barrier.close() }
  })

it.each([null, 'work-task'])('retains both repositories after cancelled turns and restarts for scoped thread (issue %s)', async issueId => {
  const f = await fixture()
  f.repositoryRelease.resolve()
  f.handshakeRelease.resolve()
  const second = await makeRepo()
  const key = 'v2/github.com/org/second'
  const repositories = [{ key, baseBranch: 'main' }]
  const readToken = vi.fn(async () => 'synthetic')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'url.' + pathToFileURL(second).href + '.insteadOf')
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/org/second.git')
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')
  const assignment = { ...f.assignment, issueId, threadId: randomUUID(),
    projectEnvironment: { id: randomUUID(), revision: 1, threadScoped: true as const, startupRepositories: repositories,
      setup: { approved: true, copyFiles: [], command: 'test -f "$ENVIRONMENT_REPOSITORIES/org/second/README.md" && touch setup-ran' } } }
  const turn = async (threadId: string, continuesRunId?: string) => {
    const worktrees = new WorktreeManager(join(f.root, 'worktrees'))
    const cache = new RepositoryCache(join(f.root, 'cache'), true)
    const supervisor = new RunSupervisor({ ...f.deps, worktrees, journal: new RunJournal(join(f.root, 'journal.json')),
      repository: claim => ({ ...f.deps.repository(claim), path: cache.pathFor(claim.remoteUrl!) }),
      prepareEnvironmentRepositories: async (_claim, _root, signal, existing) => {
        await prepareThreadRepositories(worktrees, cache, threadId, repositories, readToken, signal, existing)
      } })
    const runId = randomUUID()
    supervisor.start({ ...assignment, threadId, runId, continuesRunId })
    await supervisor.idle()
    const result = supervisor.get(runId)
    await supervisor.stop()
    return result
  }
  try {
    const signal = new AbortController().signal
    const cache = new RepositoryCache(join(f.root, 'cache'), true)
    const repo = await cache.prepare(assignment.remoteUrl!, signal)
    const prepared = await f.deps.worktrees.prepareThreadWorktree(assignment.threadId, assignment.remoteUrl, repo, 'origin/main', false, signal)
    writeFileSync(join(prepared, 'before-submit'), 'pending')
    const first = await turn(assignment.threadId)
    expect(first.state).toBe('cancelled')
    expect(first.worktree).toBe(prepared)
    expect(readFileSync(join(prepared, 'before-submit'), 'utf8')).toBe('pending')
    const primary = first.worktree!
    const sibling = join(f.start.mock.calls[0]![0].taskEnv!.ENVIRONMENT_REPOSITORIES!, 'org', 'second')
    expect(existsSync(join(primary, 'setup-ran'))).toBe(true)
    expect(sibling.startsWith(primary + '/')).toBe(false)
    for (const path of [primary, sibling]) {
      expect(statSync(join(path, '.git')).isFile()).toBe(true)
      writeFileSync(join(path, 'README.md'), 'dirty')
      writeFileSync(join(path, 'draft'), 'untracked')
    }
    const otherId = randomUUID()
    const other = await turn(otherId)
    const otherSibling = join(f.start.mock.calls[1]![0].taskEnv!.ENVIRONMENT_REPOSITORIES!, 'org', 'second')
    for (const [before, after] of [[primary, other.worktree!], [sibling, otherSibling]] as const) {
      expect(git(after, 'rev-parse', '--git-common-dir')).toBe(git(before, 'rev-parse', '--git-common-dir'))
      expect(git(after, 'branch', '--show-current')).not.toBe(git(before, 'branch', '--show-current'))
      expect(git(after, 'status', '--porcelain')).toBe('')
      writeFileSync(join(after, 'README.md'), 'second edit')
      writeFileSync(join(after, 'draft'), 'other draft')
    }
    expect((await turn(assignment.threadId, other.runId)).state).toBe('failed')
    readToken.mockRejectedValueOnce(new Error('Lease failed'))
    expect((await turn(assignment.threadId, first.runId)).state).toBe('failed')
    expect(f.start).toHaveBeenCalledTimes(2)
    const resumed = await turn(assignment.threadId, first.runId)
    expect(resumed.worktree).toBe(primary)
    expect(join(f.start.mock.calls[2]![0].taskEnv!.ENVIRONMENT_REPOSITORIES!, 'org', 'second')).toBe(sibling)
    expect(readToken).toHaveBeenCalledWith(key)
    for (const path of [primary, sibling]) {
      expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('dirty')
      expect(readFileSync(join(path, 'draft'), 'utf8')).toBe('untracked')
    }
    const otherResumed = await turn(otherId, other.runId)
    expect(otherResumed.worktree).toBe(other.worktree)
    expect(join(f.start.mock.calls[3]![0].taskEnv!.ENVIRONMENT_REPOSITORIES!, 'org', 'second')).toBe(otherSibling)
    for (const path of [other.worktree!, otherSibling]) {
      expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('second edit')
      expect(readFileSync(join(path, 'draft'), 'utf8')).toBe('other draft')
    }
    if (issueId) expect(git(primary, 'branch', '--show-current')).toBe('mikka/run-' + resumed.runId)
    for (const [path, foreign] of [[primary, other.worktree!], [sibling, otherSibling]] as const) {
      const own = git(path, 'symbolic-ref', 'HEAD')
      git(path, 'symbolic-ref', 'HEAD', git(foreign, 'symbolic-ref', 'HEAD'))
      expect((await turn(assignment.threadId, resumed.runId)).state).toBe('failed')
      git(path, 'symbolic-ref', 'HEAD', own)
    }
    const link = join(sibling, '.git')
    const original = readFileSync(link)
    writeFileSync(link, readFileSync(join(otherSibling, '.git')))
    expect((await turn(assignment.threadId, resumed.runId)).state).toBe('failed')
    writeFileSync(link, original)
    renameSync(sibling, sibling + '-lost')
    expect((await turn(assignment.threadId, resumed.runId)).state).toBe('failed')
    expect(existsSync(sibling)).toBe(false)
    expect(f.start).toHaveBeenCalledTimes(4)
  } finally { vi.unstubAllEnvs() }
}, 45000)

it.each(['continued', 'first', 'cleanup failed', 'lease lost'] as const)('drains auxiliary checkout before completing a %s preparation', async mode => {
  const f = await fixture()
  const environment = { id: randomUUID(), revision: 1 }
  const original = { ...f.assignment, issueId: null, threadId: randomUUID(), acceptsPrelaunchCancellation: true as const,
    projectEnvironment: environment }
  f.handshakeRelease.resolve()
  f.repositoryRelease.resolve()
  if (mode !== 'first') {
    f.supervisor.start(original)
    await f.supervisor.idle()
    expect(f.start).toHaveBeenCalledOnce()
    f.start.mockClear()
    f.records.length = 0
  }
  const source = f.deps.journal.get(original.runId)
  const runId = randomUUID(), entered = deferred<string>(), drain = deferred()
  const repositories = [{ key: 'v2/github.com/owner/repo', baseBranch: null }]
  const helper = join(f.root, 'ssh.cjs'), started = join(f.root, 'started'), stopped = join(f.root, 'stopped')
  // Like the policy-repository fixture, keep a real Git transport in flight.
  // Allow only the local SSH helper, even if Git rejects the URL rewrite.
  writeFileSync(helper, `const fs = require('node:fs')
process.once('SIGTERM', () => {
  for (const fd of [0, 1, 2]) fs.closeSync(fd)
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(stopped)}, fs.existsSync(process.argv[2]) ? 'retained' : 'removed')
    process.exit(0)
  }, 200)
})
fs.writeFileSync(${JSON.stringify(started)}, String(process.pid))
setTimeout(() => process.exit(1), 30000)`)
  f.deps.prepareEnvironmentRepositories = async (_assignment, root, signal) => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_PARAMETERS', '')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'url.ssh://git@fixture.invalid/.insteadOf')
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/')
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'ssh')
    vi.stubEnv('GIT_SSH_COMMAND', `exec "${process.execPath}" "${helper}" "${root}"`)
    vi.stubEnv('GIT_SSH_VARIANT', 'ssh')
    entered.resolve(root)
    try {
      return await checkoutEnvironmentRepositories(root, repositories, async () => 'synthetic', signal)
    } catch (error) {
      await drain.promise
      if (mode === 'cleanup failed') throw Error('Cleanup failed', { cause: error })
      throw error
    } finally { vi.unstubAllEnvs() }
  }
  f.supervisor.start({ ...original, runId, projectEnvironment: { ...environment, startupRepositories: repositories },
    ...(source ? { continuesRunId: original.runId } : {}) })
  try {
    const temporary = await entered.promise
    const pid = await waitFor<number>(() => existsSync(started) && Number(readFileSync(started, 'utf8')))
    expect(pid).toBeGreaterThan(1)
    expect(process.kill(pid, 0)).toBe(true)
    expect(existsSync(temporary)).toBe(true)
    if (source) {
      expect(source.sessionId).toBe('session')
      expect(source.baseCommit).toBeTruthy()
      expect(new RunJournal(join(f.root, 'journal.json')).get(runId))
        .toMatchObject({ worktree: source.worktree, baseCommit: source.baseCommit, sessionId: null })
    }
    const stopping = mode === 'lease lost' ? loseDeviceSession(f.supervisor) : f.supervisor.cancel(runId)
    await waitFor(() => existsSync(stopped) && !existsSync(temporary))
    expect(readFileSync(stopped, 'utf8')).toBe('retained')
    expect(() => process.kill(pid, 0)).toThrow()
    expect(f.records.some(item => item.kind === 'complete')).toBe(false)
    drain.resolve()
    await stopping
    await f.supervisor.idle()
    expect(existsSync(temporary)).toBe(false)
    expect(f.start).not.toHaveBeenCalled()
    const completion = f.records.find(item => item.kind === 'complete')?.completion
    expect(completion?.stopReason).toBe(mode === 'lease lost' ? 'device_lost' : 'cancelled')
    if (mode === 'continued') expect(completion?.report.safePoint).toMatchObject({ session: 'not_started', workspace: 'ready' })
    else expect(completion?.report.safePoint).toBeUndefined()
  } finally { drain.resolve() }
})

it('observes an early mailbox rejection and never starts the CLI after clone completes', async () => {
  const f = await fixture()
  f.prepareRunMailbox.mockRejectedValueOnce(Error('Mailbox rejected'))
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).toHaveBeenCalledOnce()
  // The runner reports unhandled rejections; keep clone held through an event-loop turn.
  expect(f.start).not.toHaveBeenCalled()
  f.repositoryRelease.resolve()
  await f.supervisor.idle()
  expect(f.supervisor.get(f.assignment.runId).error).toBe('Mailbox rejected')
  expect(f.start).not.toHaveBeenCalled()
})

it('runs without preparing a mailbox or contacting its service when disabled', async () => {
  const f = await fixture()
  delete f.assignment.mcp!.mailbox
  f.supervisor.start(f.assignment)
  await f.repositoryEntered.promise
  await nextTurn()
  expect(f.prepareRunMailbox).not.toHaveBeenCalled()
  f.repositoryRelease.resolve()
  const opened = await f.opened.promise
  expect(opened.mailbox).toBeUndefined()
  expect(opened.prompt).toBe(f.assignment.prompt)
  await f.supervisor.idle()
  expect(f.prepareRunMailbox).not.toHaveBeenCalled()
  expect(f.methods).toEqual([])
  expect(f.close).not.toHaveBeenCalled()
})
