import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CLOUD_PRELOADER_WAKE_COMMAND, CLOUD_PRELOADER_WAKE_RECEIPT } from '../computer/worker-command'
import { threadWorkerPublication } from '../computer/registration-command'
import { logRuntimeRefreshFailure, readWorkerTail } from './thread-worker-logs'

test('the worker command keeps streaming and appends to the sandbox log', () => {
  const { start } = threadWorkerPublication('lease')
  assert.match(start, /node dist\/cloud\/cloud-worker\.js/)
  assert.ok(start.endsWith("2>&1 | tee -a /home/user/.mikka/thread-bootstrap.log'"))
})

test('the tail is read back bounded; a failing or hanging read gives null without throwing', async t => {
  const commands: string[] = []
  const box = (stdout: string) => ({ commands: { run: async (cmd: string) => { commands.push(cmd); return { stdout } } } })
  assert.equal(await readWorkerTail(box('worker said hi\n')), 'worker said hi')
  assert.match(commands[0], /tail -n 200 \/home\/user\/\.mikka\/thread-bootstrap\.log/)
  assert.equal(await readWorkerTail(box('first' + 'y'.repeat(8_000))), 'y'.repeat(8_000))
  assert.equal(await readWorkerTail(box('   \n')), null)
  assert.equal(await readWorkerTail({ commands: { run: async () => { throw new Error('sandbox gone') } } }), null)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = readWorkerTail({ commands: { run: () => new Promise(() => {}) } })
  t.mock.timers.tick(8_000)
  assert.equal(await pending, null)
})

test('refresh diagnostics allow only fixed error identifiers and bounded numeric status/exit codes', t => {
  const lines: string[] = []
  t.mock.method(console, 'warn', (line: string) => lines.push(line))
  for (const error of [null, 'PRIVATE-CREDENTIAL', {
    name: 'PRIVATE-CREDENTIAL', code: 'PRIVATE-CREDENTIAL', status: 9999, exitCode: -1,
    message: 'PRIVATE-CREDENTIAL', stack: 'PRIVATE-CREDENTIAL', cause: { token: 'PRIVATE-CREDENTIAL' },
  }]) logRuntimeRefreshFailure('run-4', 'connect', error)
  assert.equal(lines.length, 3)
  for (const line of lines) assert.deepEqual(JSON.parse(line), {
    event: 'thread_runtime_refresh_failed', runId: 'run-4', phase: 'connect', errorClass: 'unknown', errorCode: 'unknown',
  })
  logRuntimeRefreshFailure('run-4', 'connect', { name: 'E2BKeyError', code: 'e2b_key_invalid', statusCode: 403, detail: 'PRIVATE-CREDENTIAL' })
  assert.deepEqual(JSON.parse(lines.at(-1)!), {
    event: 'thread_runtime_refresh_failed', runId: 'run-4', phase: 'connect', errorClass: 'E2BKeyError', errorCode: 'e2b_key_invalid', status: 403,
  })
  let reads = 0
  logRuntimeRefreshFailure('run-4', 'connect', { get name() { return reads++ ? 'PRIVATE-CREDENTIAL' : 'Error' } })
  assert.deepEqual(JSON.parse(lines.at(-1)!), {
    event: 'thread_runtime_refresh_failed', runId: 'run-4', phase: 'connect', errorClass: 'Error', errorCode: 'unknown',
  })
  assert.doesNotMatch(lines.join('\n'), /PRIVATE-CREDENTIAL/)
})

test('runtime guard diagnostics keep their closed phase and never emit a provider payload', t => {
  const lines: string[] = []
  t.mock.method(console, 'warn', (line: string) => lines.push(line))
  logRuntimeRefreshFailure('run-guard', 'switch_release', {
    name: 'RuntimeRefreshError', code: 'runtime_journal_missing', runtimePhase: 'journal_before_stop', exitCode: 1,
    message: 'PRIVATE-CREDENTIAL', stderr: 'PRIVATE-CREDENTIAL', cause: { token: 'PRIVATE-CREDENTIAL' },
  })
  assert.deepEqual(JSON.parse(lines[0]), { event: 'thread_runtime_refresh_failed', runId: 'run-guard', phase: 'switch_release',
    errorClass: 'RuntimeRefreshError', errorCode: 'runtime_journal_missing', runtimePhase: 'journal_before_stop', exitCode: 1 })
  logRuntimeRefreshFailure('run-guard', 'rollback', { name: 'RuntimeRefreshError', code: 'runtime_PRIVATE_CREDENTIAL', runtimePhase: 'PRIVATE-CREDENTIAL', exitCode: 1 })
  assert.deepEqual(JSON.parse(lines[1]), { event: 'thread_runtime_refresh_failed', runId: 'run-guard', phase: 'rollback',
    errorClass: 'RuntimeRefreshError', errorCode: 'unknown', exitCode: 1 })
  assert.doesNotMatch(lines.join('\n'), /PRIVATE.CREDENTIAL/)
})

test('diagnostics never replace the original failure when reading or emitting a warning throws', async t => {
  const { subscribe, unsubscribe } = await import('node:diagnostics_channel')
  const events: unknown[] = []
  const onEvent = (message: unknown) => { events.push(message) }
  subscribe('mikka:cloud-computer:log-emit-failed', onEvent)
  try {
    const sink = t.mock.method(console, 'warn', () => { throw new Error('diagnostic sink failed') })
    logRuntimeRefreshFailure('run', 'connect', { get name() { throw new Error('private provider detail') } })
    assert.equal(sink.mock.callCount(), 0)
    logRuntimeRefreshFailure('run', 'connect', new Error('private provider detail'), 'start')
    assert.equal(sink.mock.callCount(), 1)

    let hostileNameReads = 0
    class HostileSinkError extends Error {
      get name(): string {
        hostileNameReads += 1
        throw new Error('hostile name getter in sink error')
      }
    }
    sink.mock.mockImplementation(() => { throw new HostileSinkError('broken sink') })
    logRuntimeRefreshFailure('run-hostile', 'rollback', new Error('primary failure'))
    assert.equal(hostileNameReads, 0)
    assert.deepEqual(events, [
      { event: 'thread_runtime_log_emit_failed', runId: 'run', phase: 'connect' },
      { event: 'thread_runtime_log_emit_failed', runId: 'run', phase: 'connect' },
      { event: 'thread_runtime_log_emit_failed', runId: 'run-hostile', phase: 'rollback' },
    ])
  } finally {
    unsubscribe('mikka:cloud-computer:log-emit-failed', onEvent)
  }
})

test('the preloader wake command signals only a live wait-bootstrap process and reports failed signals as fallback', { skip: process.platform !== 'linux', timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-bootstrap-wake-'))
  const pidFile = join(directory, 'preloaded.pid')
  const command = CLOUD_PRELOADER_WAKE_COMMAND.replaceAll('/home/user/.mikka/preloaded.pid', pidFile)
  const execute = promisify(execFile)
  const launch = async (preloader: boolean) => {
    const child = spawn(process.execPath, ['-e', `let wakes=0; process.on('SIGUSR1',()=>{wakes++;process.send('woken')}); process.on('message',()=>process.send(wakes)); process.send('ready')`,
      ...(preloader ? ['--', '--wait-bootstrap'] : [])], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    assert.deepEqual(await once(child, 'message'), ['ready', undefined])
    return child
  }
  const stop = async (child: ReturnType<typeof spawn>) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended
  }
  try {
    const absent = await execute('sh', ['-c', command])
    assert.equal(absent.stdout, ''); assert.equal(absent.stderr, '')
    const child = await launch(true)
    try {
      await writeFile(pidFile, `${child.pid}\n`)
      const woken = once(child, 'message')
      assert.equal((await execute('sh', ['-c', command])).stdout.trim(), CLOUD_PRELOADER_WAKE_RECEIPT)
      assert.deepEqual(await woken, ['woken', undefined])
      // Deterministically reproduce the exit-between-check-and-signal branch;
      // the real /proc and kill -0 checks still run against the live process.
      const failedSignal = 'kill() { if test "$1" = "-USR1"; then return 1; else command kill "$@"; fi; }; '
      assert.equal((await execute('sh', ['-c', failedSignal + command])).stdout, '')
      const count = once(child, 'message'); child.send?.('count')
      assert.deepEqual(await count, [1, undefined])
    } finally { await stop(child) }
    assert.equal((await execute('sh', ['-c', command])).stdout, '', 'an exited PID is not a wake acknowledgement')
    const unrelated = await launch(false)
    try {
      await writeFile(pidFile, `${unrelated.pid}\n`)
      assert.equal((await execute('sh', ['-c', command])).stdout, '')
      const count = once(unrelated, 'message'); unrelated.send?.('count')
      assert.deepEqual(await count, [0, undefined], 'another live process receives no signal')
    } finally { await stop(unrelated) }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
