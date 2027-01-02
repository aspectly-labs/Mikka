import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import type { RunCheckpoint, RunCheckpointReceipt, RunCompletion, StopReason } from '@mikka/protocol'
import type { AgentAdapter, AgentEvent, ExitEvent, StartOptions } from '../src/adapters/types'
import { CaptureUploader } from '../src/captures'
import { createLogger } from '../src/log'
import type { OutboxItem } from '../src/outbox'
import { runPolicy } from '../src/permissions'
import type { RunAssignment } from '../src/server-link'
import { RunJournal } from '../src/runs/journal'
import { RunSupervisor, type SupervisorDeps } from '../src/runs/supervisor'
import { WorktreeManager } from '../src/worktrees'
import { cleanupTempDirs, makeRepo, tempDir, waitFor } from './helpers'

afterEach(() => { vi.restoreAllMocks(); cleanupTempDirs() })

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

async function fixture(exit: ExitEvent = { type: 'exit', outcome: 'succeeded', stopReason: 'asked_human' },
  events?: () => AsyncIterable<AgentEvent>, finishing?: Pick<SupervisorDeps, 'captures' | 'publisher' | 'bootstrap' | 'saveCheckpoint'>,
  issueId: string | null = 'issue', policy = runPolicy(undefined),
  configure?: (deps: SupervisorDeps) => Partial<RunAssignment>) {
  const root = tempDir(), repo = await makeRepo(), runId = 'terminal-run'
  const journal = new RunJournal(join(root, 'journal.json'))
  const entered = deferred<StartOptions>(), release = deferred()
  const order: string[] = [], saved: RunCheckpoint[] = [], receipts: RunCheckpointReceipt[] = []
  let completion: RunCompletion | undefined
  const adapter: AgentAdapter = { harness: 'mock', capabilities: { supportsInterject: false, supportsResume: false }, envAllow: [],
    async start(options) {
      entered.resolve(options)
      await release.promise
      return { sessionId: 'session', events: events ?? (async function* () { yield exit }), async cancel() {}, async send() {} }
    }, async resume() { throw Error('Unexpected resume') },
  }
  const acknowledge = (id: string, checkpoint: RunCheckpoint): RunCheckpointReceipt => {
    saved.push(checkpoint)
    order.push('checkpoint confirmed')
    // The server upload clock is independent of the daemon's capture clock.
    const receipt = { runId: id, takenAt: '2026-01-02T03:04:05.678Z' }
    receipts.push(receipt)
    return receipt
  }
  const save = vi.fn<NonNullable<SupervisorDeps['saveCheckpoint']>>(async (id, checkpoint) => acknowledge(id, checkpoint))
  const deps: SupervisorDeps = { adapterStateDir: join(root, 'adapters'), journal, log: createLogger({ level: 'silent' }),
    worktrees: new WorktreeManager(join(root, 'worktrees')), adapters: new Map([['mock', adapter]]),
    repository: () => ({ repoId: 'repo', name: 'fixture', path: repo }),
    baseRef: async () => 'main', prepareRepository: async () => {}, saveCheckpoint: save, cancelGraceMs: 10, ...finishing,
    outbox: { push(_id: string, item: OutboxItem) {
      if (item.kind === 'complete') { completion = item.completion; order.push('complete') }
    }, async compact() {}, lastChunkSeq() { return 0 } } as unknown as SupervisorDeps['outbox'],
  }
  const extra = configure?.(deps)
  const supervisor = new RunSupervisor(deps)
  supervisor.start({ runId, deviceId: 'device', issueId, policy, repoId: 'repo', harness: 'mock', prompt: 'work',
    ...(issueId === null ? { threadId: crypto.randomUUID(), acceptsPrelaunchCancellation: true as const } : {}),
    leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), ...extra })
  return { supervisor, runId, entered, release, saved, receipts, acknowledge, save, order, completion: () => completion,
    deps, root, assignment: journal.get(runId)!.assignment }
}

function turnPatch(snapshot: RunCheckpoint) {
  if (snapshot.turn?.state !== 'ready') throw new Error('Expected a terminal turn patch')
  return gunzipSync(Buffer.from(snapshot.turn.patch, 'base64')).toString()
}

it('reports only this turn across edits, a repeated edit and an answer while retaining the full recovery patch', async () => {
  let edit = () => {}
  const f = await fixture(undefined, async function* () {
    edit()
    yield { type: 'exit', outcome: 'succeeded', report: { filesChanged: ['invented'] } }
  }, { async bootstrap(worktree) { writeFileSync(join(worktree, 'setup.txt'), 'prepared\n'); return 'done' } }, null)
  try {
    const { cwd } = await f.entered.promise
    writeFileSync(join(cwd, 'first.txt'), 'one\n')
    writeFileSync(join(cwd, '.env'), 'private\n')
    await f.supervisor.saveCheckpoints(f.save, Date.now() + 180_000)
    expect(f.saved[0]).not.toHaveProperty('turn')
    f.release.resolve()
    await f.supervisor.idle()
    const first = f.saved[1]!
    expect(turnPatch(first)).toContain('+one\n')
    expect(turnPatch(first)).not.toMatch(/setup\.txt|\.env|private/)
    expect(f.completion()?.report.filesChanged).toEqual(['first.txt'])

    let previous = f.runId
    const followUp = async (runId: string, change: () => void, files: string[]) => {
      edit = change
      f.supervisor.start({ ...f.assignment, runId, continuesRunId: previous })
      await f.supervisor.idle()
      expect(f.supervisor.get(runId).state).toBe('succeeded')
      expect(f.completion()?.report.filesChanged).toEqual(files)
      previous = runId
      const saved = f.saved.at(-1)!
      expect(saved.baseCommit).toBe(first.baseCommit)
      return turnPatch(saved)
    }
    const other = await followUp('second', () => writeFileSync(join(cwd, '说明.md'), 'two\n'), ['说明.md'])
    expect(other).toContain('diff --git a/说明.md b/说明.md')
    expect(other).not.toContain('first.txt')
    const same = await followUp('third', () => writeFileSync(join(cwd, 'first.txt'), 'three\n'), ['first.txt'])
    expect(same).toContain('-one\n+three\n')
    expect(same).not.toContain('说明.md')
    expect(await followUp('answer', () => {}, [])).toBe('')
    const full = gunzipSync(Buffer.from(f.saved.at(-1)!.patch, 'base64')).toString()
    expect(full).toContain('+prepared\n')
    expect(full).toContain('+two\n')
    expect(full).toContain('+three\n')
    expect(await followUp('private', () => renameSync(join(cwd, '.env'), join(cwd, 'moved.txt')), [])).toBe('')

    // A replacement machine reconstructs the worktree before establishing its baseline.
    edit = () => {}
    const { baseCommit, patch, files, takenAt } = first
    f.supervisor.start({ ...f.assignment, runId: 'restored', continuesRunId: 'elsewhere', resumeFrom: { baseCommit, patch, files, takenAt } })
    await f.supervisor.idle()
    const restored = f.supervisor.get('restored')
    expect(restored.state).toBe('succeeded')
    expect(readFileSync(join(restored.worktree!, 'first.txt'), 'utf8')).toBe('one\n')
    expect(f.completion()?.report.filesChanged).toEqual([])
    expect(turnPatch(f.saved.at(-1)!)).toBe('')
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it.each(['disabled', 'refused'])('reports standalone changes when checkpoint uploads are %s', async mode => {
  const f = await fixture({ type: 'exit', outcome: 'succeeded' }, undefined,
    mode === 'disabled' ? { saveCheckpoint: undefined } : undefined, null)
  try {
    const { cwd } = await f.entered.promise
    writeFileSync(join(cwd, 'draft.txt'), 'local change\n')
    if (mode === 'refused') f.save.mockRejectedValueOnce(new Error('Upload refused'))
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.report.filesChanged).toEqual(['draft.txt'])
    expect(f.completion()?.report.safePoint).toMatchObject({ session: 'exited', checkpoint: 'unavailable' })
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('keeps the pre-launch tree through a daemon restart during a standalone turn', async () => {
  const f = await fixture({ type: 'exit', outcome: 'succeeded' }, undefined, undefined, null)
  try {
    const { cwd } = await f.entered.promise
    writeFileSync(join(cwd, 'before-restart.txt'), 'already changed\n')
    const stopping = f.supervisor.stop()
    f.release.resolve()
    await stopping
    const resumed = new RunSupervisor({ ...f.deps, journal: new RunJournal(join(f.root, 'journal.json')) })
    try {
      await resumed.resumeAll()
      await resumed.idle()
      expect(turnPatch(f.saved[0]!)).toContain('+already changed\n')
      expect(f.completion()?.report.filesChanged).toEqual(['before-restart.txt'])
    } finally { await resumed.stop() }
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('masks deleted text even when the cumulative recovery patch is clean', async () => {
  const value = 'fixture-credential-value'
  const f = await fixture({ type: 'exit', outcome: 'succeeded' }, undefined, { async bootstrap(worktree) {
    writeFileSync(join(worktree, 'generated.txt'), `${value}\n${Buffer.from(value).toString('base64')}\n`)
    return 'done'
  } }, null)
  try {
    const start = await f.entered.promise
    start.onCredential!('FIXTURE', value)
    rmSync(join(start.cwd, 'generated.txt'))
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.saved[0]?.files).toBe(0)
    expect(turnPatch(f.saved[0]!)).toContain('-[secret:FIXTURE]\n-[secret:FIXTURE]\n')
    expect(f.completion()?.report.filesChanged).toEqual(['generated.txt'])
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

const stops: StopReason[] = ['asked_human', 'blocked', 'submitted', 'turn_ended', 'error']
it.each(stops)('uploads the final workspace before %s releases its lease', async stopReason => {
  const f = await fixture({ type: 'exit', outcome: 'succeeded', stopReason, report: {
    safePoint: { session: 'exited', checkpoint: 'ready', checkpointTakenAt: '2020-01-01T00:00:00.000Z', observedAt: '2020-01-01T00:00:00.000Z' },
  } })
  try {
    const start = await f.entered.promise
    writeFileSync(join(start.cwd, 'draft.txt'), 'final work before waiting\n')
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.order).toEqual(['checkpoint confirmed', 'complete'])
    expect(f.completion()?.stopReason).toBe(stopReason)
    expect(f.saved[0]?.files).toBe(1)
    expect(f.saved[0]).not.toHaveProperty('turn')
    expect(gunzipSync(Buffer.from(f.saved[0]!.patch, 'base64')).toString()).toContain('final work before waiting')
    expect(f.saved[0]!.takenAt).not.toBe(f.receipts[0]!.takenAt)
    expect(f.completion()?.report.safePoint).toEqual({
      session: 'exited', checkpoint: 'ready', checkpointTakenAt: f.receipts[0]!.takenAt, observedAt: f.receipts[0]!.takenAt,
    })
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('does not replace an unavailable final upload with an older heartbeat', async () => {
  const f = await fixture()
  try {
    const start = await f.entered.promise
    writeFileSync(join(start.cwd, 'draft.txt'), 'old checkpoint\n')
    await f.supervisor.saveCheckpoints(f.save, Date.now() + 180_000)
    writeFileSync(join(start.cwd, 'draft.txt'), 'unique unbacked work\n')
    f.save.mockRejectedValueOnce(new Error('Final checkpoint upload refused'))
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.save).toHaveBeenCalledTimes(2)
    expect(f.completion()?.report.safePoint).toEqual({ session: 'exited', checkpoint: 'unavailable', observedAt: expect.any(String) })
    expect(gunzipSync(Buffer.from(f.saved[0]!.patch, 'base64')).toString()).toContain('old checkpoint')
    expect(readFileSync(join(start.cwd, 'draft.txt'), 'utf8')).toBe('unique unbacked work\n')
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('cannot report completion before the final upload has been acknowledged', async () => {
  const f = await fixture(), uploading = deferred(), uploaded = deferred()
  f.save.mockImplementationOnce(async (id, snapshot) => {
    uploading.resolve()
    await uploaded.promise
    return f.acknowledge(id, snapshot)
  })
  try {
    await f.entered.promise
    f.release.resolve()
    await uploading.promise
    expect(f.completion()).toBeUndefined()
    expect(f.supervisor.get(f.runId).state).toBe('running')
    // A heartbeat during finishing cannot overwrite the final snapshot.
    await f.supervisor.saveCheckpoints(f.save, Date.now() + 180_000)
    expect(f.save).toHaveBeenCalledTimes(1)
    uploaded.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.report.safePoint?.checkpointTakenAt).toBe(f.receipts[0]?.takenAt)
    expect(f.saved[0]?.files).toBe(0)
  } finally { f.release.resolve(); uploaded.resolve(); await f.supervisor.stop() }
})

it('a legacy upload acknowledgement without a server receipt cannot certify retirement', async () => {
  const f = await fixture()
  try {
    const start = await f.entered.promise
    writeFileSync(join(start.cwd, 'draft.txt'), 'retained without an acknowledged snapshot identity\n')
    // Older servers return 204: the bytes may be stored, but the daemon does
    // not know the authoritative snapshot time that automatic retirement uses.
    f.save.mockResolvedValueOnce(undefined)
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.save).toHaveBeenCalledOnce()
    expect(f.completion()?.report.safePoint).toEqual({
      session: 'exited', checkpoint: 'unavailable', observedAt: expect.any(String),
    })
    expect(readFileSync(join(start.cwd, 'draft.txt'), 'utf8')).toBe('retained without an acknowledged snapshot identity\n')
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it.each([
  ['another run', { runId: 'different-run', takenAt: '2026-01-02T03:04:05.678Z' }],
  ['invalid server time', { runId: 'terminal-run', takenAt: 'not-a-time' }],
  ['noncanonical server time', { runId: 'terminal-run', takenAt: '2026-01-02T03:04:05.678+00:00' }],
  ['unknown receipt fields', { runId: 'terminal-run', takenAt: '2026-01-02T03:04:05.678Z', unverified: true }],
] as const)('does not certify retirement from %s in an upload receipt', async (_reason, receipt) => {
  const f = await fixture()
  try {
    await f.entered.promise
    // Deliberately malformed runtime input bypasses the TypeScript transport contract.
    f.save.mockResolvedValueOnce(receipt as unknown as RunCheckpointReceipt)
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.report.safePoint).toEqual({
      session: 'exited', checkpoint: 'unavailable', observedAt: expect.any(String),
    })
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('does not turn an exhausted stream into a confirmed session exit', async () => {
  const f = await fixture(undefined, async function* () {})
  try {
    await f.entered.promise
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.completion()?.report.safePoint).toBeUndefined()
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('does not certify an adapter error without a confirmed native exit', async () => {
  const f = await fixture({ type: 'exit', outcome: 'failed', sessionExited: false })
  try {
    await f.entered.promise
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.completion()?.report.safePoint).toBeUndefined()
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('does not certify retirement when capture upload fails after the CLI exits', async () => {
  const f = await fixture(undefined, undefined, { captures: { async flush() { throw Error('Capture upload refused') } } })
  try {
    await f.entered.promise
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.completion()?.report.safePoint).toBeUndefined()
    // Preserve the workspace even though the remaining artifact is not durable.
    expect(f.save).toHaveBeenCalledOnce()
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('cancels capture work at the final deadline and waits for cleanup before reporting completion', async () => {
  const uploading = deferred(), cleanup = deferred()
  let uploadSignal: AbortSignal | undefined
  let expire: (() => void) | undefined
  const schedule = setTimeout
  const f = await fixture(undefined, undefined, { captures: { async flush(_runId, _existingOnly, signal) {
    uploadSignal = signal
    uploading.resolve()
    await cleanup.promise
    signal?.throwIfAborted()
  } } })
  try {
    await f.entered.promise
    // Capture only the final budget; git and the run's other I/O keep real timers.
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === 60_000) expire = () => callback(...args)
      return schedule(callback, delay, ...args)
    })
    f.release.resolve()
    await uploading.promise
    expect(expire).toBeDefined()
    expire!()
    await Promise.resolve()
    expect(uploadSignal?.aborted).toBe(true)
    expect(f.completion()).toBeUndefined()
    expect(f.save).not.toHaveBeenCalled()
    timer.mockRestore()
    cleanup.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.completion()?.report.summary).toBe('Capture finalization deadline exceeded')
    expect(f.completion()?.report.safePoint).toBeUndefined()
  } finally { f.release.resolve(); cleanup.resolve(); await f.supervisor.stop() }
})

it('drains real video preparation after report failure before an error completion can close the upload fence', async () => {
  const dir = tempDir('capture-report-error-'), pending = tempDir('capture-report-error-pending-')
  const id = '00000000-0000-4000-8000-000000000001', source = join(dir, `${id}.mp4`)
  const bytes = readFileSync(new URL('../../../tests/fixtures/factory-visual-evidence.mp4', import.meta.url))
  writeFileSync(source, bytes)
  const atomSize = 200_000_001, header = Buffer.alloc(8)
  header.writeUInt32BE(atomSize); header.write('free', 4)
  appendFileSync(source, header); truncateSync(source, bytes.length + atomSize)
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ title: 'Synthetic cancellation fixture' }))
  const begin = vi.fn(async () => ({ captureId: id, upload: { target: 'server' as const } }))
  const uploader = new CaptureUploader(() => dir, {
    beginCapture: begin, sendCapture: async () => undefined, completeCapture: async () => ({} as never),
  }, createLogger({ level: 'silent' }), pending)
  const flush = vi.spyOn(uploader, 'flush'), pendingDir = join(pending, 'terminal-run')
  const snapshot = vi.fn(async () => { throw new Error('Report snapshot failed') })
  // This unverified hand-in needs an explicit draft push to reach the snapshot.
  const policy = runPolicy(undefined)
  const f = await fixture(undefined, async function* () {
    yield { type: 'chunk', chunk: { type: 'tool-output-available', toolCallId: 'capture', output: 'queued' } }
    await waitFor(() => existsSync(pendingDir) && readdirSync(pendingDir).some(name => name.startsWith('.capture-process-')), 15_000, 1)
    yield { type: 'exit', outcome: 'succeeded', stopReason: 'submitted' }
  }, { captures: uploader, publisher: { snapshot, publish: async () => { throw new Error('Unexpected publication') } } },
  'issue', { ...policy, permissions: { ...policy.permissions, git_push: 'allow' } })
  try {
    await f.entered.promise
    f.release.resolve()
    await f.supervisor.idle()
    await flush.mock.results[0]?.value
    expect(snapshot).toHaveBeenCalledOnce()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.completion()?.report.summary).toBe('Report snapshot failed')
    expect(f.completion()?.report.safePoint).toBeUndefined()
    expect(begin).not.toHaveBeenCalled()
    expect(existsSync(source)).toBe(true)
    expect(readdirSync(pendingDir)).toEqual([])
  } finally {
    f.release.resolve(); await f.supervisor.stop()
    await Promise.all(flush.mock.results.map(result => result.value?.catch(() => undefined)))
  }
})

it('drains captures after a standalone CLI acknowledges cancellation and exits', async () => {
  const waiting = deferred(), end = deferred()
  const flush = vi.fn(async (_id: string, _existingOnly?: boolean, signal?: AbortSignal) => signal?.throwIfAborted())
  const f = await fixture(undefined, async function* () {
    waiting.resolve()
    await end.promise
    yield { type: 'exit', outcome: 'cancelled' }
  }, { captures: { flush } }, null)
  try {
    await f.entered.promise
    f.release.resolve()
    await waiting.promise
    const cancellation = f.supervisor.cancel(f.runId)
    end.resolve()
    await cancellation
    await f.supervisor.idle()
    expect(flush).toHaveBeenCalled()
    expect(f.completion()?.stopReason).toBe('cancelled')
    expect(f.completion()?.report.safePoint).toMatchObject({ session: 'exited', checkpoint: 'unavailable' })
  } finally { f.release.resolve(); end.resolve(); await f.supervisor.stop() }
})

it.each(['issue', null])('does not certify a session detached after ignoring cancellation (issue %s)', async issueId => {
  const waiting = deferred(), end = deferred()
  const f = await fixture(undefined, async function* () { waiting.resolve(); await end.promise }, undefined, issueId)
  try {
    await f.entered.promise
    f.release.resolve()
    await waiting.promise
    await f.supervisor.cancel(f.runId)
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('cancelled')
    expect(f.completion()?.report.safePoint).toBeUndefined()
    expect(f.save).not.toHaveBeenCalled()
  } finally { f.release.resolve(); end.resolve(); await f.supervisor.stop() }
})

it.each([null, 'task'])('reports only selected repository edits without certifying single-tree recovery (issue %s)', async issueId => {
  const second = await makeRepo(), threadId = crypto.randomUUID()
  const siblingUrl = 'https://github.com/org/second.git'
  const firstUrl = 'https://github.com/org/first.git'
  const first = await makeRepo()
  const f = await fixture({ type: 'exit', outcome: 'succeeded', stopReason: 'asked_human' }, undefined,
    undefined, issueId, runPolicy(undefined), deps => {
      const primary = deps.repository
      deps.repository = assignment => !assignment.remoteUrl ? primary(assignment)
        : { ...primary(assignment), path: assignment.remoteUrl === siblingUrl ? second : first }
      deps.prepareEnvironmentRepositories = async (_assignment, _root, signal) => {
        const path = await deps.worktrees.prepareThreadWorktree(threadId, siblingUrl, second, 'main', false, signal)
        writeFileSync(join(path, 'old.txt'), 'pre-existing')
        if (!issueId) await deps.worktrees.prepareThreadWorktree(threadId, firstUrl, first, 'main', false, signal)
      }
      return { threadId, remoteUrl: issueId ? firstUrl : undefined,
        projectEnvironment: { id: crypto.randomUUID(), revision: 1, threadScoped: true,
          startupRepositories: (issueId ? ['second'] : ['first', 'second']).map(name => ({ key: 'v2/github.com/org/' + name, baseBranch: null })) } }
    })
  try {
    const { cwd } = await f.entered.promise
    for (const url of [firstUrl, siblingUrl]) {
      const path = f.deps.worktrees.threadWorktree(threadId, url)
      writeFileSync(join(path, 'README.md'), 'updated')
      writeFileSync(join(path, 'new file.txt'), 'draft')
    }
    const sibling = f.deps.worktrees.threadWorktree(threadId, siblingUrl)
    writeFileSync(join(sibling, '.env'), 'private')
    writeFileSync(join(sibling, '.env.local'), 'ignored')
    if (!issueId) writeFileSync(join(cwd, 'scratch.txt'), 'scratch')
    f.release.resolve()
    await f.supervisor.idle()
    const report = f.completion()?.report
    expect(report?.filesChanged.slice().sort()).toEqual(['org/first/README.md', 'org/first/new file.txt',
      'org/second/README.md', 'org/second/new file.txt'])
    expect(report?.repositoryChanges?.files.slice().sort((a, b) => {
      const ka = a.repositoryKey + '/' + a.path
      const kb = b.repositoryKey + '/' + b.path
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })).toEqual([
      { repositoryKey: 'v2/github.com/org/first', path: 'README.md', status: 'modified' },
      { repositoryKey: 'v2/github.com/org/first', path: 'new file.txt', status: 'untracked' },
      { repositoryKey: 'v2/github.com/org/second', path: 'README.md', status: 'modified' },
      { repositoryKey: 'v2/github.com/org/second', path: 'new file.txt', status: 'untracked' },
    ])
    expect(report?.repositoryChanges?.unavailable).toBeUndefined()
    expect(report?.safePoint?.checkpoint).toBe('unavailable')
    expect(f.saved).toHaveLength(issueId ? 1 : 0)
    if (issueId) {
      expect(f.saved[0]?.review).toBeDefined()
      expect(f.saved[0]?.turn).toBeUndefined()
      expect(gunzipSync(Buffer.from(f.saved[0]!.patch, 'base64')).toString()).not.toMatch(/private|old.txt|org\/second/)
    }
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('reports exact git statuses (added, modified, deleted, untracked, renamed) and preserves partial read failures', async () => {
  const { execFileSync } = await import('node:child_process')
  const first = await makeRepo(), second = await makeRepo(), threadId = crypto.randomUUID()
  const firstUrl = 'https://github.com/org/first.git', siblingUrl = 'https://github.com/org/second.git'
  writeFileSync(join(first, 'keep.txt'), 'original\n')
  writeFileSync(join(first, 'remove.txt'), 'bye\n')
  writeFileSync(join(first, 'rename-from.txt'), 'move me cleanly with enough content\n')
  execFileSync('git', ['add', '.'], { cwd: first })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'seed'], { cwd: first })
  const f = await fixture({ type: 'exit', outcome: 'succeeded', stopReason: 'asked_human' }, undefined,
    undefined, null, runPolicy(undefined), deps => {
      const primary = deps.repository
      deps.repository = assignment => !assignment.remoteUrl ? primary(assignment)
        : { ...primary(assignment), path: assignment.remoteUrl === siblingUrl ? second : first }
      deps.prepareEnvironmentRepositories = async (_assignment, _root, signal) => {
        await deps.worktrees.prepareThreadWorktree(threadId, firstUrl, first, 'main', false, signal)
        await deps.worktrees.prepareThreadWorktree(threadId, siblingUrl, second, 'main', false, signal)
      }
      return {
        threadId,
        projectEnvironment: {
          id: crypto.randomUUID(), revision: 1, threadScoped: true,
          startupRepositories: ['first', 'second'].map(name => ({ key: 'v2/github.com/org/' + name, baseBranch: null })),
        },
      }
    })
  try {
    await f.entered.promise
    const firstPath = f.deps.worktrees.threadWorktree(threadId, firstUrl)
    const siblingPath = f.deps.worktrees.threadWorktree(threadId, siblingUrl)
    writeFileSync(join(firstPath, 'keep.txt'), 'edited\n')
    writeFileSync(join(firstPath, 'staged.txt'), 'tracked add\n')
    execFileSync('git', ['add', 'staged.txt'], { cwd: firstPath })
    writeFileSync(join(firstPath, 'untracked.txt'), 'draft\n')
    rmSync(join(firstPath, 'remove.txt'))
    execFileSync('git', ['mv', 'rename-from.txt', 'rename-to.txt'], { cwd: firstPath })
    // Simulate sibling failure after turn baseline by removing its worktree directory.
    rmSync(siblingPath, { recursive: true, force: true })
    f.release.resolve()
    await f.supervisor.idle()
    const report = f.completion()?.report
    expect(report?.repositoryChanges?.files.slice().sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { repositoryKey: 'v2/github.com/org/first', path: 'keep.txt', status: 'modified' },
      { repositoryKey: 'v2/github.com/org/first', path: 'remove.txt', status: 'deleted' },
      { repositoryKey: 'v2/github.com/org/first', path: 'rename-to.txt', status: 'renamed' },
      { repositoryKey: 'v2/github.com/org/first', path: 'staged.txt', status: 'added' },
      { repositoryKey: 'v2/github.com/org/first', path: 'untracked.txt', status: 'untracked' },
    ])
    expect(report?.repositoryChanges?.unavailable).toEqual(['v2/github.com/org/second'])
    expect(report?.knownIssues).toContain('File changes unavailable for org/second')
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('refuses to silently recreate a deleted thread worktree when checkoutReady is true', async () => {
  const first = await makeRepo(), second = await makeRepo(), threadId = crypto.randomUUID()
  const firstUrl = 'https://github.com/org/first.git', siblingUrl = 'https://github.com/org/second.git'
  const f = await fixture({ type: 'exit', outcome: 'succeeded', stopReason: 'asked_human' }, undefined,
    undefined, null, runPolicy(undefined), deps => {
      const primary = deps.repository
      deps.repository = assignment => !assignment.remoteUrl ? primary(assignment)
        : { ...primary(assignment), path: assignment.remoteUrl === siblingUrl ? second : first }
      deps.prepareEnvironmentRepositories = async (_assignment, _root, signal, existing) => {
        await deps.worktrees.prepareThreadWorktree(threadId, firstUrl, first, 'main', existing, signal)
        await deps.worktrees.prepareThreadWorktree(threadId, siblingUrl, second, 'main', existing, signal)
      }
      return {
        threadId,
        projectEnvironment: {
          id: crypto.randomUUID(), revision: 1, threadScoped: true, checkoutReady: true,
          startupRepositories: ['first', 'second'].map(name => ({ key: 'v2/github.com/org/' + name, baseBranch: null })),
        },
      }
    })
  try {
    f.release.resolve()
    await f.supervisor.idle()
    expect(f.completion()?.stopReason).toBe('error')
    expect(f.deps.journal.get(f.runId)?.error).toContain('Original thread repository is unavailable')
  } finally { f.release.resolve(); await f.supervisor.stop() }
})

it('rejects an existing empty thread worktree directory lacking .git without leaking host paths', async () => {
  const repo = await makeRepo(), threadId = crypto.randomUUID(), url = 'https://github.com/org/first.git'
  const root = tempDir('wt-empty-')
  const worktrees = new WorktreeManager(root)
  const dir = worktrees.threadWorktree(threadId, url)
  mkdirSync(dir, { recursive: true })
  await expect(
    worktrees.prepareThreadWorktree(threadId, url, repo, 'main', false, new AbortController().signal),
  ).rejects.toThrow(/^Invalid thread worktree$/)
})
