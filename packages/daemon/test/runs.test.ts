import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { WorktreeManager } from "../src/worktrees"
import { pathToFileURL } from "node:url"
import { gzipSync } from 'node:zlib'
import { RepositoryCache } from "../src/repositories"
import { runPolicy } from "../src/permissions"
import { readOnlyRunPolicy } from '@mikka/protocol/agent-policy'
import { chatFileReference } from '@mikka/protocol/chat-attachments'
import { runIdHash } from "../src/tracing"

import { DAEMON_RPC_ERRORS, DEVICE_SESSION_LOCAL_GRACE_MS } from "@mikka/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { RunChunk } from "../src/chunks"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import { createLogger } from "../src/log"
import { Daemon } from "../src/main"
import { RunJournal } from "../src/runs/journal"
import { connectDaemonInDataDir } from "../src/rpc/client"
import type { RunCommand, SetupRecipe } from "../src/server-link"
import { MemoryServer } from "./memory-server"
import { blueprintGrant, gatewayCredential, loseDeviceSession, makeRepo, tempDir, waitFor } from "./helpers"

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const DEVICE = "device-1"
const daemons: Daemon[] = []

async function boot(
  server: MemoryServer,
  dataDir: string,
  speed = Number.POSITIVE_INFINITY,
  stallMs?: number,
  fixturesDir?: string,
  collectCliTiming?: boolean
) {
  const daemon = await new Daemon({
    dataDir,
    flavor: "dev",
    agentSandbox: null,
    link: server.link(),
    credential: "cred-1",
    harnesses: [{ harness: "mock", installed: true, version: "test" }],
    mockSpeed: speed,
    stallMs,
    fixturesDir,
    collectCliTiming,
    quotaSource: null,
  }).start()
  daemons.push(daemon)
  await daemon.syncWithServer()
  return daemon
}

async function setup(recipe?: SetupRecipe) {
  const repo = await makeRepo()
  const server = new MemoryServer(DEVICE)
  server.addRepo(DEVICE, {
    repoId: "repo-1",
    name: "sandbox",
    path: repo,
    setup: recipe,
  })
  return { repo, server, dataDir: tempDir() }
}

function queue(server: MemoryServer, fixture: string, repoId = "repo-1") {
  return server.queueRun(DEVICE, {
    issueId: `issue-${fixture}`, threadId: crypto.randomUUID(), blueprint: blueprintGrant(),
    repoId,
    baseBranch: "main",
    harness: "mock",
    prompt: "do it",
    fixture,
    verifyCommand: VERIFY,
  })
}

/** Fails when the agent left `BROKEN.md` behind (the verify-fails fixture). */
const VERIFY =
  "node -e \"process.exit(require('node:fs').existsSync('BROKEN.md') ? 1 : 0)\""

async function runToEnd(daemon: Daemon, server: MemoryServer, runId: string) {
  await daemon.syncWithServer()
  await waitFor(() => daemon.supervisor.list().find((r) => r.runId === runId))
  await daemon.supervisor.idle()
  await waitFor(() => daemon.status().pendingUploads === 0)
  return daemon.supervisor.get(runId)
}

function states(chunks: RunChunk[]) {
  return chunks.flatMap((c) =>
    c.type === "data-run-state" ? [c.data.state] : []
  )
}

function stages(chunks: RunChunk[]) {
  return chunks.flatMap((c) =>
    c.type === "data-run-stage" ? [[c.data.stage, c.data.ok] as const] : []
  )
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
})

describe('native questions', () => {
  const stallMs = 60_000
  async function start(harness: 'claude_code' | 'codex') {
    const { server, dataDir } = await setup()
    const link = server.link()
    link.prepareRunToolApproval = async claim => new ToolApprovalGate(claim.runId, { isLive: () => true })
    const pending: RunCommand[] = []
    const fetch = link.fetchCommands.bind(link)
    link.fetchCommands = async (...args) => {
      const response = await fetch(...args)
      response.commands.push(...pending.splice(0))
      return response
    }
    const claude = harness === 'claude_code'
    const daemon = await new Daemon({ dataDir, flavor: 'dev', link, credential: 'synthetic',
      harnessBinaries: { [harness]: resolve(import.meta.dirname, 'fakes', claude ? 'fake-claude.mjs' : 'fake-codex-commands.mjs') },
      stallMs, quotaSource: null, log: createLogger({ level: 'silent' }) }).start()
    daemons.push(daemon)
    const runId = server.queueRun(DEVICE, {
      issueId: 'issue-plan', repoId: 'repo-1', baseBranch: 'main', harness,
      modelCredential: gatewayCredential(claude ? 'anthropic' : 'openai'),
      ...(claude ? { kind: 'plan' as const, blueprint: blueprintGrant('spec'), policy: readOnlyRunPolicy(runPolicy(undefined)), prompt: 'PLAN_QUESTION_TEST_HOLD' }
        : { blueprint: blueprintGrant(), prompt: 'CONCURRENT_QUESTIONS' }),
    })
    await daemon.syncWithServer()
    const { patches } = server.runs.get(runId)!
    await waitFor(() => patches.find(p => p.inputRequest || p.stopReason))
    const input = () => patches.filter(p => p.inputRequest || p.inputResolved)
    expect(input().length, JSON.stringify(patches)).toBeGreaterThan(0)
    return { daemon, server, dataDir, runId, input, pending }
  }

  const answer = { method: 'AskUserQuestion' as const, requestId: 'plan-question', answers: {
    'Which target should the plan use?': 'Custom answer from owner', 'Which checks?': 'Unit, Build',
  } }
  it('preserves a live read-only planner past the stall deadline, then resumes the watchdog after one answer', async () => {
    const { daemon, server, runId, dataDir, input, pending } = await start('claude_code')
    const sessionId = input()[0]!.sessionId
    expect(sessionId).toBeTruthy()
    expect(input()).toMatchObject([{ state: 'waiting_input', inputRequest: { requestId: answer.requestId } }])
    const now = Date.now.bind(Date)
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + stallMs * 2)
    try {
      daemon.supervisor.check()
      pending.push({ kind: 'answer', runId, answer: { ...answer, requestId: 'expired' } },
        { kind: 'answer', runId, answer }, { kind: 'answer', runId, answer })
      server.pushWork(DEVICE)
      await waitFor(() => JSON.stringify(server.chunksFor(runId)).includes('Received'))
      expect(input()).toMatchObject([{ sessionId }, { state: 'running', sessionId, inputResolved: answer.requestId }])
      expect(daemon.supervisor.answer(runId, answer)).toBe(false)
      expect(readFileSync(join(dataDir, 'runs.json'), 'utf8')).not.toContain('Custom answer from owner')
      daemon.supervisor.check()
      expect(daemon.supervisor.get(runId).state).toBe('running')
      daemon.supervisor.check(Date.now() + stallMs + 1)
      await daemon.supervisor.idle()
      expect(daemon.supervisor.get(runId).stopReason).toBe('timeout')
    } finally { clock.mockRestore() }
  })

  it.each(['device_lost', 'cancelled'])('stops a waiting planner on %s and refuses late answers', async reason => {
    const { daemon, server, runId, pending } = await start('claude_code')
    if (reason === 'device_lost') loseDeviceSession(daemon.supervisor)
    else {
      pending.push({ kind: 'answer', runId, answer })
      server.requestStop(runId)
    }
    await daemon.supervisor.idle()
    expect(daemon.supervisor.get(runId).stopReason).toBe(reason)
    expect(daemon.supervisor.answer(runId, answer)).toBe(false)
    expect(JSON.stringify(server.chunksFor(runId))).not.toContain('Received')
  })

  it('streams during concurrent Codex questions, retires the resolved RPC and blocks only for blocking requests', async () => {
    const { daemon, server, runId, input } = await start('codex')
    const reply = (requestId: string, text: string) => daemon.supervisor.answer(runId, {
      method: 'item/tool/requestUserInput', requestId, answers: { what: { answers: [text] } },
    })
    await waitFor(() => input().length === 2 && JSON.stringify(server.chunksFor(runId)).includes('Working while waiting'))
    expect(daemon.supervisor.get(runId).state).toBe('running')
    expect(reply('first', 'First answer')).toBe(true)
    await waitFor(() => input().length === 6)
    expect(reply('expired', 'Late answer')).toBe(false)
    expect(reply('fourth', 'Fourth answer')).toBe(true)
    await waitFor(() => input().length === 7)
    expect(reply('third', 'Third answer')).toBe(true)
    await daemon.supervisor.idle()
    await waitFor(() => daemon.status().pendingUploads === 0)
    expect(input().map(p => [p.state, p.inputRequest?.requestId ?? `resolved:${p.inputResolved}`])).toEqual([
      ['running', 'first'], ['running', 'expired'], ['running', 'resolved:first'], ['running', 'resolved:expired'],
      ['waiting_input', 'third'], ['waiting_input', 'fourth'], ['waiting_input', 'resolved:fourth'], ['running', 'resolved:third'],
    ])
    expect(new Set(input().map(p => p.sessionId))).toEqual(new Set(['codex-cmd-thread-1']))
    expect(states(server.chunksFor(runId)).filter(state => state === 'waiting_input')).toHaveLength(1)
  })
})

describe("mock runs", () => {
  it.each([false, true])('executes a read-only hosted delivery without desktop authority (late registration: %s)', async late => {
    const { server, dataDir, repo } = await setup()
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, 'readonly-delivery.jsonl'), JSON.stringify({ t: 0, submit: { summary: 'Inspected the workspace without changes.', nextStep: 'Independent review.' } })+'\n')
    const link = server.link()
    const list = link.listRepos.bind(link)
    let registered = !late
    link.listRepos = async (...args) => registered ? list(...args) : []
    const claim = link.claimRun.bind(link)
    link.claimRun = async (...args) => {
      const assignment = await claim(...args)
      registered = true
      return { ...assignment, remoteUrl: undefined }
    }
    link.nativeContext = async () => { throw new Error('Mock delivery must not request a model credential') }
    const daemon = await new Daemon({ dataDir, flavor: 'dev', agentSandbox: null, link, credential: 'cred-1',
      hostedSubscriptions: true, harnesses: [{ harness: 'mock', installed: true, version: 'test' }],
      harnessBinaries: { claude_code: resolve(import.meta.dirname, 'fakes/fake-claude-subscription.mjs') },
      fixturesDir, mockSpeed: Number.POSITIVE_INFINITY, quotaSource: null }).start()
    daemons.push(daemon)
    await daemon.syncWithServer()
    const runId = server.queueRun(DEVICE, { issueId: 'readonly-delivery', repoId: 'repo-1', baseBranch: 'main',
      harness: 'mock', prompt: 'Inspect the registered workspace', fixture: 'readonly-delivery',
      factoryExecuteKind: 'deliverable',
      policy: { ...runPolicy(undefined), readOnly: true, permissions: { ...runPolicy(undefined).permissions, computer_use: 'deny', git_push: 'deny' } } })
    const client = await connectDaemonInDataDir(dataDir, { name: 'hosted-delivery', version: '0' })
    try { await client.request('runs.start', { runId }) } finally { client.close() }
    await daemon.supervisor.idle()
    await daemon.syncWithServer()
    await waitFor(() => server.runs.get(runId)?.completion)
    expect(server.runs.get(runId)?.completion).toMatchObject({ stopReason: 'submitted',
      report: { summary: 'Inspected the workspace without changes.', verify: { status: 'not_run' } } })
    expect(new RunJournal(join(dataDir, 'runs.json')).get(runId)!.assignment.computer).toBeUndefined()
    expect(git(repo, 'status', '--porcelain')).toBe('')
    // A read-only flag alone grants no hosted workspace authority.
    const refused = server.queueRun(DEVICE, { ...server.runs.get(runId)!.assignment, runId: undefined, factoryExecuteKind: undefined })
    await daemon.syncWithServer()
    await waitFor(() => server.runs.get(refused)?.completion)
    expect(server.runs.get(refused)?.completion).toMatchObject({ stopReason: 'error',
      report: { summary: 'Repository URL required; dispatch a new thread.' } })
  })

  it.each([false, true])('reviews a hosted delivery snapshot without interactive computer authority (pinned origin: %s)', async pinOrigin => {
    const { server, dataDir, repo } = await setup()
    writeFileSync(join(repo, 'DELIVERY.txt'), 'hosted-file-check-marker\n')
    git(repo, 'add', 'DELIVERY.txt')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'delivery snapshot')
    const snapshot = git(repo, 'rev-parse', 'HEAD')
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, 'review.jsonl'), JSON.stringify({ t: 0, submit: {
      summary: 'Inspected the fixed delivery.', reviewVerdict: 'passed',
      criteria: [{ text: 'DELIVERY.txt is present', passed: true, evidence: 'DELIVERY.txt' }],
    } }) + '\n')
    const expectedRemote = 'https://github.com/fixture/delivery.git'
    git(repo, 'remote', 'add', 'origin', expectedRemote)
    const link = server.link()
    const claim = link.claimRun.bind(link)
    link.nativeContext = async () => { throw new Error('Mock file checks must not request a model credential') }
    // A no-repository cloud workspace has no remote URL. MemoryServer normally
    // supplies a file URL for local fixtures; reproduce the actual claim instead.
    link.claimRun = async (...args) => ({ ...await claim(...args), remoteUrl: undefined,
      ...(pinOrigin ? { expectedRepoRemote: expectedRemote } : {}) })
    const daemon = await new Daemon({ dataDir, flavor: 'dev', agentSandbox: null, link, fixturesDir, credential: 'cred-1',
      hostedSubscriptions: true, harnesses: [{ harness: 'mock', installed: true, version: 'test' }],
      harnessBinaries: { claude_code: resolve(import.meta.dirname, 'fakes/fake-claude-subscription.mjs') },
      mockSpeed: Number.POSITIVE_INFINITY, quotaSource: null }).start()
    daemons.push(daemon)
    await daemon.syncWithServer()
    const runId = server.queueRun(DEVICE, { issueId: 'hosted-delivery', repoId: 'repo-1', baseBranch: snapshot,
      harness: 'mock', prompt: 'Independently inspect DELIVERY.txt', kind: 'acceptance', fixture: 'review',
      factoryCheck: { stage: 'review', reportOnly: true, inferCommand: false },
      policy: readOnlyRunPolicy(runPolicy(undefined)) })
    await daemon.syncWithServer()
    await waitFor(() => server.runs.get(runId)?.completion)
    expect(server.runs.get(runId)?.completion, 'File inspection must not require a remote URL or desktop grant').toMatchObject({
      stopReason: 'submitted', report: { check: { sha: snapshot, readOnly: true }, verify: { status: 'not_run' }, reviewVerdict: 'passed' },
    })
    const run = daemon.supervisor.get(runId)
    expect(server.runs.get(runId)?.completion?.report?.publish).toBeUndefined()
    expect(server.chunksFor(runId).some(c => c.type === 'tool-input-available' && c.toolName === 'bash')).toBe(false)
    expect(new RunJournal(join(dataDir, 'runs.json')).get(runId)!.assignment.computer).toBeUndefined()
    expect(readFileSync(join(run.worktree!, 'DELIVERY.txt'), 'utf8')).toBe('hosted-file-check-marker\n')
    expect(git(run.worktree!, 'rev-parse', 'HEAD')).toBe(snapshot)
    // Omitting desktop authority must not bypass an approved-origin mismatch.
    if (pinOrigin) {
      link.claimRun = async (...args) => ({ ...await claim(...args), remoteUrl: undefined,
        expectedRepoRemote: 'https://github.com/fixture/another.git' })
      const refused = server.queueRun(DEVICE, { ...server.runs.get(runId)!.assignment, runId: undefined })
      await daemon.syncWithServer()
      await waitFor(() => server.runs.get(refused)?.completion)
      expect(server.runs.get(refused)?.completion).toMatchObject({ stopReason: 'error',
        report: { summary: 'Repository origin does not match the approved repository' } })
      expect(existsSync(join(dataDir, 'worktrees', refused))).toBe(false)
    }
  })

  it.each([false, true])('records the actual fixed snapshot of an unsubmitted review without inventing a verdict (dirty: %s)', async dirty => {
    const { server, dataDir, repo } = await setup()
    const snapshot = git(repo, 'rev-parse', 'HEAD')
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, 'unfinished-review.jsonl'), JSON.stringify({ t: 0,
      ...(dirty ? { write: { path: 'unexpected.txt', content: 'not the fixed candidate\n' } } : {}),
      chunk: { type: 'text-delta', id: 'unfinished', delta: 'Inspected the candidate; no result was submitted.' },
    }) + '\n')
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixturesDir)
    const runId = server.queueRun(DEVICE, { issueId: 'unfinished-review', repoId: 'repo-1', baseBranch: snapshot,
      harness: 'mock', prompt: 'Independently review the fixed candidate', kind: 'acceptance', fixture: 'unfinished-review',
      factoryCheck: { stage: 'review', reportOnly: true, inferCommand: false },
      policy: readOnlyRunPolicy(runPolicy(undefined)) })
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe('stopped')
    expect(run.stopReason).toBe('turn_ended')
    const report = server.runs.get(runId)!.completion!.report!
    expect(report.verify).toEqual({ status: 'not_run' })
    expect(report.criteria).toBeUndefined()
    expect(report.check).toEqual(dirty ? undefined : { sha: snapshot, readOnly: true })
    expect(git(run.worktree!, 'rev-parse', 'HEAD')).toBe(snapshot)
    expect(stages(server.chunksFor(runId))).toEqual([['repository', true], ['worktree', true], ['agent_start', true]])
  })

  it('retains actual no-repository delivery files for an independent fixed-snapshot check', async () => {
    const { server, dataDir } = await setup()
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, 'delivery.jsonl'), [
      { t: 0, write: { path: 'DELIVERY.txt', content: 'independent-marker\n' }, chunk: { type: 'text-delta', id: 'delivery', delta: 'Wrote delivery.' } },
      { t: 1, submit: { summary: 'Wrote DELIVERY.txt.', nextStep: 'Independent inspection.', deliverableCommit: 'f'.repeat(40) } },
    ].map(line=>JSON.stringify(line)).join('\n')+'\n')
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixturesDir)
    const runId = server.queueRun(DEVICE, { issueId: 'delivery', repoId: 'repo-1', baseBranch: 'main', harness: 'mock', prompt: 'Write DELIVERY.txt', fixture: 'delivery', factoryExecuteKind: 'deliverable' })
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe('succeeded')
    expect(readFileSync(join(run.worktree!, 'DELIVERY.txt'),'utf8')).toBe('independent-marker\n')
    const report = server.runs.get(runId)!.completion!.report!
    const snapshot = report.deliverableCommit!
    expect(snapshot).toMatch(/^[a-f0-9]{40}$/)
    expect(snapshot).not.toBe('f'.repeat(40))
    expect(snapshot).not.toBe(report.sourceCommit)
    expect(report.publish).toBeUndefined()
    expect(report.verify.status).toBe('not_run')
    const common = resolve(run.worktree!,git(run.worktree!, 'rev-parse', '--git-common-dir'))
    const check = await new WorktreeManager(tempDir()).create('independent-delivery', dirname(common), snapshot)
    expect(existsSync(join(check,'DELIVERY.txt')), 'independent check must receive actual delivery, not just its producing report').toBe(true)
    expect(readFileSync(join(check,'DELIVERY.txt'),'utf8')).toBe('independent-marker\n')
  })

  it("completes a read-only investigation without running the repository's build or verify command", async () => {
    const { server, dataDir } = await setup()
    const fixturesDir = tempDir()
    writeFileSync(join(fixturesDir, "investigation.jsonl"), JSON.stringify({ t: 0, submit: {
      summary: "Found the cause; no files changed.",
    } }) + "\n")
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixturesDir)
    const policy = { ...runPolicy(undefined), readOnly: true }
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-investigation", repoId: "repo-1", baseBranch: "main", harness: "mock",
      prompt: "Investigate and report only", kind: "implement", fixture: "investigation", policy,
      verifyCommand: "node -e 'process.exit(42)'",
    })
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("succeeded")
    expect(run.error).toBeNull()
    expect(server.runs.get(runId)?.completion).toMatchObject({
      stopReason: "submitted", report: { summary: "Found the cause; no files changed.", verify: { status: "not_run" } },
    })
    expect(server.runs.get(runId)?.completion?.report.publish).toBeUndefined()
  })

  it("keeps criterion commands and preview branch through daemon reporting without trusting the agent verify", async () => {
    const { server, dataDir } = await setup()
    const fixturesDir = tempDir()
    const criterionId = "10000000-0000-4000-8000-000000000001"
    writeFileSync(join(fixturesDir, "details.jsonl"), JSON.stringify({ t: 0, submit: {
      summary: "Checked criterion", previewDatabaseBranch: "  preview/541  ", reviewVerdict: "needs_judgment",
      verify: { status: "failed", command: "forged" },
      criteria: [
        { criterionId, passed: true, command: "  pnpm check:criterion  ", exitCode: 0, evidence: "passed" },
        { text: "Contradictory", passed: true, status: "failed" },
        { text: "Untyped", passed: "true" },
        { text: " ", passed: true },
        { text: 'A criterion with no UUID', passed: false, status: 'unverified', reason: 'No executable command exists.', resolution: 'Documented the missing observation.' },
      ],
    } }) + "\n")
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixturesDir)
    const runId = queue(server, "details")
    await runToEnd(daemon, server, runId)
    expect(server.runs.get(runId)?.completion?.report).toMatchObject({
      previewDatabaseBranch: "preview/541", reviewVerdict: "needs_judgment",
      criteria: [{ criterionId, command: "pnpm check:criterion", exitCode: 0 }, { text: 'A criterion with no UUID', passed: false, status: 'unverified', reason: 'No executable command exists.', resolution: 'Documented the missing observation.' }],
      verify: { status: "passed", command: VERIFY, exitCode: 0 },
    })
  })

  it("starts from the issue branch only when the trusted push policy permits it", async () => {
    const source = await makeRepo()
    git(source, "checkout", "-b", "mikka/issue-1")
    writeFileSync(join(source, "issue-branch.txt"), "earlier work\n")
    git(source, "add", "issue-branch.txt")
    git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "earlier work")
    git(source, "checkout", "main")
    const origin = join(tempDir(), "origin.git")
    git(source, "clone", "--bare", source, origin)
    const cases = [
      // Only the server's allow (an admitted GitHub App grant) fetches and pushes the issue branch; a local approval no longer stands in.
      { decision: "allow", approved: false, expected: true },
      { decision: "allow", approved: false, expected: false, fresh: true },
      { decision: "ask", approved: true, expected: false },
      { decision: "ask", approved: false, expected: false },
      { decision: "deny", approved: true, expected: false },
    ] as const
    for (const item of cases) {
      const { decision, approved, expected } = item
      const server = new MemoryServer(DEVICE)
      server.addRepo(DEVICE, { repoId: "repo-1", name: "fixture", path: origin, push: { approved, remote: "origin" } })
      const daemon = await boot(server, tempDir())
      const defaults = runPolicy(undefined)
      const runId = server.queueRun(DEVICE, {
        issueId: `issue-${decision}-${approved}`, repoId: "repo-1",
        remoteUrl: pathToFileURL(origin).href, harness: "mock", prompt: "inspect",
        pushBranch: "mikka/issue-1", fixture: "turn-ended", ...("fresh" in item ? { freshEnvironmentCheckout: true as const } : {}),
        // ask is what an older server could still send over the wire; it carries no push authority.
        policy: { ...defaults, permissions: { ...defaults.permissions, git_push: decision as "allow" | "deny" } },
      })
      const run = await runToEnd(daemon, server, runId)
      // An isolated child process observes the same checkout a CLI receives.
      const observed = execFileSync(process.execPath, ["-e", "process.stdout.write(String(require('node:fs').existsSync('issue-branch.txt')))"], { cwd: run.worktree as string, encoding: "utf8" })
      expect(observed).toBe(String(expected))
      await daemon.stop()
    }
  })
  it("runs a fixture in its own worktree and reports the verified change", async () => {
    const { server, dataDir, repo } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "success-edit")
    const client = await connectDaemonInDataDir(dataDir, {
      name: "t",
      version: "0",
    })
    const started = await client.request("runs.start", { runId })
    expect(started.runId).toBe(runId)
    await daemon.supervisor.idle()
    await waitFor(() => daemon.status().pendingUploads === 0)

    const run = daemon.supervisor.get(runId)
    expect(run.state).toBe("succeeded")
    expect(run.worktree).toBe(join(dataDir, "worktrees", runId))
    expect(
      readFileSync(join(run.worktree as string, "MIKKA_MOCK.md"), "utf8")
    ).toContain("mock")
    // The main checkout is untouched.
    expect(existsSync(join(repo, "MIKKA_MOCK.md"))).toBe(false)

    const chunks = server.chunksFor(runId)
    expect(states(chunks)).toEqual([
      "preparing",
      "running",
      "finishing",
      "succeeded",
    ])
    // Each start-up stage is stored with its duration, in order.
    expect(stages(chunks)).toEqual([["repository", true], ["worktree", true], ["agent_start", true]])
    expect(chunks.filter((c) => c.type === "data-run-stage").every((c) => !("transient" in c) && typeof (c.data as { ms: number }).ms === "number")).toBe(true)
    const stageChunks = chunks.filter(c => c.type === "data-run-stage")
    expect(stageChunks).toHaveLength(3)
    expect(stageChunks[0].data.startupTiming).toBeUndefined()
    expect(stageChunks[1].data.startupTiming).toBeUndefined()
    expect(stageChunks[2].data.startupTiming).toBeUndefined()
    const finalMessage = chunks.findLast(c => c.type === "finish")
    expect(finalMessage).toEqual({ type: 'finish' })
    expect(chunks.some((c) => c.type === "data-file-change")).toBe(true)
    expect(server.runs.get(runId)?.state).toBe("succeeded")
    expect(run.stopReason).toBe("submitted")
    expect(server.runs.get(runId)?.completion).toMatchObject({
      stopReason: "submitted",
      report: {
        summary: "Added MIKKA_MOCK.md with a short usage note.",
        filesChanged: ["MIKKA_MOCK.md"],
        verify: { status: "passed", command: VERIFY },
      },
    })
    client.close()
  })

  it("includes failed adapter startup timing in the same stored stage event", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, undefined, undefined, undefined, true)
    const runId = queue(server, "missing-startup-fixture")
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("failed")
    const stageChunks = server.chunksFor(runId).filter(c => c.type === "data-run-stage")
    expect(stageChunks).toHaveLength(3)
    expect(stageChunks[2].data).toMatchObject({ stage: "agent_start", ok: false,
      startupTiming: { version: 1, runIdHash: runIdHash(runId), harness: "mock", outcome: "error", truncated: false } })
  })

  it("masks injected secrets (raw + base64, split across deltas) before upload; env vars and unlisted names are left", async () => {
    const SECRET = "fixture_sk_live_0123456789abcdef"
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-secret-output", repoId: "repo-1", baseBranch: "main", harness: "mock", prompt: "do it",
      fixture: "secret-output", verifyCommand: VERIFY,
      taskEnv: { API_TOKEN: SECRET, REGION: "us-east-1-region" }, taskSecretNames: ["API_TOKEN"],
    })
    await runToEnd(daemon, server, runId)
    const chunks = server.chunksFor(runId)
    const uploaded = JSON.stringify([chunks, server.runs.get(runId)?.patches, server.runs.get(runId)?.completion])
    expect(uploaded).not.toContain(SECRET)
    expect(uploaded).not.toContain(Buffer.from(SECRET).toString("base64"))
    const text = chunks.flatMap((c) => (c.type === "text-delta" ? [c.delta] : [])).join("")
    expect(text).toBe("Using the token [secret:API_TOKEN] now; b64 [secret:API_TOKEN] done. Trailing fixture_sk_live")
    expect(JSON.stringify(chunks.find((c) => c.type === "tool-input-available"))).toContain("curl -H [secret:API_TOKEN]")
    expect(server.runs.get(runId)?.completion?.report).toMatchObject({ summary: "Deployed with [secret:API_TOKEN].", nextStep: "Rotate [secret:API_TOKEN]." })
  })
  it("rejects an assignment whose repository URL differs from its approved identity", async () => {
    const { server, dataDir, repo } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-origin-mismatch", repoId: "repo-1", baseBranch: "main", harness: "mock",
      prompt: "do it", fixture: "success-edit", verifyCommand: VERIFY,
      remoteUrl: pathToFileURL(repo).href,
      expectedRepoRemote: "https://github.com/example/expected",
    })
    await daemon.syncWithServer()
    await waitFor(() => server.runs.get(runId)?.completion)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("error")
    expect(daemon.supervisor.list().some(run => run.runId === runId)).toBe(false)
    expect(existsSync(join(dataDir, "worktrees", runId))).toBe(false)
    expect(existsSync(join(repo, "MIKKA_MOCK.md"))).toBe(false)
  })

  it("a run whose repository cannot be fetched records that stage as failed, and nothing after it", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const missing = join(dataDir, "no-such-repo")
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-missing-repo", repoId: "repo-1", baseBranch: "main", harness: "mock",
      prompt: "do it", fixture: "success-edit", verifyCommand: VERIFY,
      remoteUrl: pathToFileURL(missing).href,
    })
    await daemon.syncWithServer()
    await waitFor(() => server.runs.get(runId)?.completion)
    await waitFor(() => daemon.status().pendingUploads === 0)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("error")
    expect(stages(server.chunksFor(runId))).toEqual([["repository", false]])
  })

  it("accepts an approved repository URL delivered at claim without registering a checkout", async () => {
    const repo = await makeRepo()
    const remoteUrl = pathToFileURL(repo).href
    const server = new MemoryServer(DEVICE)
    const link = server.link()
    const claim = link.claimRun.bind(link)
    link.claimRun = async (deviceId, runId) => ({
      ...await claim(deviceId, runId), remoteUrl, expectedRepoRemote: remoteUrl,
    })
    const daemon = await new Daemon({ dataDir: tempDir(), flavor: "dev", agentSandbox: null, link, credential: "cred-1",
      harnesses: [{ harness: "mock", installed: true, version: "test" }], mockSpeed: Number.POSITIVE_INFINITY,
     quotaSource: null }).start()
    daemons.push(daemon)
    await daemon.syncWithServer()
    const runId = server.queueRun(DEVICE, { issueId: "issue-new-repo", repoId: "repo-new", baseBranch: "main",
      harness: "mock", prompt: "do it", fixture: "success-edit", verifyCommand: VERIFY })
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.list().find(run => run.runId === runId))
    await daemon.supervisor.idle()
    await waitFor(() => server.runs.get(runId)?.completion)
    expect(server.repos.size).toBe(0)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("submitted")
    expect(existsSync(join(repo, "MIKKA_MOCK.md"))).toBe(false)
  })

  it("rejects a fixed acceptance assignment with a writable policy before preparing its tree", async () => {
    const { server, dataDir, repo } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-fixed-candidate", repoId: "repo-1", baseBranch: git(repo, "rev-parse", "HEAD"),
      harness: "mock", prompt: "Check candidate", kind: "acceptance", fixture: "check-pass",
      policy: { ...runPolicy(undefined), readOnly: false },
    })
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("failed")
    expect(run.error).toContain("read-only policy")
    expect(run.worktree).toBeFalsy()
    expect(server.runs.get(runId)?.completion?.report?.check).toBeUndefined()
  })

  it("checks the fixed candidate in its cache after the remote default branch advances", async () => {
    const { server, dataDir, repo } = await setup()
    writeFileSync(join(repo, "acceptance.mjs"), "console.log('pinned candidate checked')\n")
    git(repo, "add", "acceptance.mjs")
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "candidate")
    const candidate = git(repo, "rev-parse", "HEAD")
    writeFileSync(join(repo, "later-work.txt"), "outside the fixed candidate\n")
    git(repo, "add", "later-work.txt")
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later work")
    const daemon = await boot(server, dataDir)
    const runId = server.queueRun(DEVICE, {
      issueId: "issue-fixed-candidate", repoId: "repo-1", baseBranch: candidate, harness: "mock",
      prompt: "Check the fixed candidate", kind: "acceptance", fixture: "check-pass",
      verifyCommand: "node acceptance.mjs", policy: { ...runPolicy(undefined), readOnly: true },
    })
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("succeeded")
    expect(existsSync(join(run.worktree as string, "later-work.txt"))).toBe(false)
    expect(server.runs.get(runId)?.completion?.report).toMatchObject({
      sourceCommit: candidate,
      check: { sha: candidate, readOnly: true },
      verify: { status: "passed", exitCode: 0 },
    })
    expect(server.runs.get(runId)?.completion?.report.publish).toBeUndefined()
  })

  it("refuses a local assignment without a repository URL", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "success-edit", "repo-elsewhere")
    const client = await connectDaemonInDataDir(dataDir, {
      name: "t",
      version: "0",
    })
    const error = (await client
      .request("runs.start", { runId })
      .catch((e: unknown) => e)) as {
      code: number
      message: string
    }
    expect(error.code).toBe(DAEMON_RPC_ERRORS.repoNotAllowed)
    expect(error.message).toMatch(/Repository URL required/)
    expect(existsSync(join(dataDir, "worktrees", runId))).toBe(false)
    await waitFor(() => daemon.status().pendingUploads === 0)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe('error')
    client.close()
  })

  it("refuses a run pinned to another device", async () => {
    const { server, dataDir } = await setup()
    await boot(server, dataDir)
    const runId = server.queueRun("device-2", {
      issueId: "i",
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      prompt: "p",
    })
    const client = await connectDaemonInDataDir(dataDir, {
      name: "t",
      version: "0",
    })
    const error = (await client
      .request("runs.start", { runId })
      .catch((e: unknown) => e)) as {
      code: number
    }
    expect(error.code).toBe(DAEMON_RPC_ERRORS.runNotPinnedHere)
    client.close()
  })

  it("runs approved setup from the cache without copying a user checkout file", async () => {
    const { server, dataDir } = await setup({
      copyFiles: [".env.local"],
      command: "node -e \"const fs=require('fs');fs.writeFileSync('.env.local','CACHE=1\\n');fs.writeFileSync('setup-ran','')\"",
      approved: true,
    })
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "run-tests")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.list().find((r) => r.runId === runId))
    await daemon.supervisor.idle()
    const worktree = daemon.supervisor.get(runId).worktree as string
    expect(readFileSync(join(worktree, ".env.local"), "utf8")).toBe(
      "CACHE=1\n"
    )
    const output = server
      .chunksFor(runId)
      .find((c) => c.type === "tool-output-available")
    expect(output).toMatchObject({ output: { exitCode: 0 } })
  })

  it("loses no chunks while the server is unreachable", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, 50)
    const runId = queue(server, "long-running")
    await daemon.syncWithServer()
    await waitFor(() => server.chunksFor(runId).length > 5)
    server.online = false
    const before = server.chunksFor(runId).length
    await waitFor(() => daemon.status().pendingUploads > 5)
    expect(server.chunksFor(runId).length).toBe(before)
    server.online = true
    await daemon.supervisor.idle()
    await waitFor(() => daemon.status().pendingUploads === 0)

    const chunks = server.chunksFor(runId)
    expect(chunks.length).toBe(daemon.supervisor.get(runId).chunks)
    const deltas = chunks.flatMap((c) =>
      c.type === "text-delta" ? [c.delta] : []
    )
    expect(deltas).toEqual(
      Array.from({ length: 60 }, (_, i) => `step ${i + 1}. `)
    )
    expect(states(chunks).at(-1)).toBe("succeeded")
  })

  it("resumes an active run after the daemon restarts", async () => {
    const { server, dataDir } = await setup()
    const first = await boot(server, dataDir, 50)
    const runId = queue(server, "long-running")
    await first.syncWithServer()
    await waitFor(() => first.supervisor.get(runId).chunks > 10)
    await first.stop()
    daemons.splice(daemons.indexOf(first), 1)
    const sessionId = first.supervisor.get(runId).sessionId
    expect(first.supervisor.get(runId).state).toBe("running")

    const second = await boot(server, dataDir, 50)
    await waitFor(
      () => second.supervisor.activeRunIds().includes(runId) || undefined,
      5_000
    ).catch(() => undefined)
    await second.supervisor.idle()
    const run = second.supervisor.get(runId)
    expect(run.state).toBe("succeeded")
    expect(run.sessionId).toBe(sessionId)
    expect(existsSync(join(run.worktree as string, "notes/long-run.md"))).toBe(
      true
    )
    await waitFor(() => second.status().pendingUploads === 0)
    const deltas = server
      .chunksFor(runId)
      .flatMap((c) => (c.type === "text-delta" ? [c.delta] : []))
    // At-least-once across a restart: every step arrives, in order.
    expect([...new Set(deltas)]).toEqual(
      Array.from({ length: 60 }, (_, i) => `step ${i + 1}. `)
    )
  }, 30_000)

  it("cancels a running session", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, 1)
    const runId = queue(server, "long-running")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")
    const run = await daemon.supervisor.cancel(runId)
    expect(run.state).toBe("cancelled")
    expect(run.stopReason).toBe("cancelled")
    await waitFor(() => daemon.status().pendingUploads === 0)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("cancelled")
    expect(server.runs.get(runId)?.state).toBe(run.state)
  })

  it("removes the worktree and branch of a cancelled run that changed nothing", async () => {
    const { repo, server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, 1)
    const runId = queue(server, "long-running")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")
    await daemon.supervisor.cancel(runId)
    const cached = new RepositoryCache(join(dataDir, 'repos')).pathFor(pathToFileURL(repo).href)
    await waitFor(
      () => git(cached, 'branch', '--list', `mikka/run-${runId}`) === '' && git(cached, 'worktree', 'list').split('\n').length === 1
    )
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1)
  })
})

// A planning run writes no code: it hands in a spec and the split it
// proposes, and the daemon turns both into the conversation's two cards
// (ADR ORV-205). Real CLIs get there through the `mikka` submit tool
// (test/real-agents.test.ts, opt-in); the fixture keeps the emission itself
// — the step that puts the cards in front of a person — covered every run.
describe("plan runs", () => {
  const SPEC_ID = "0f2a1c9e-6b1d-4a53-9d2f-8c7e5b0a4d31"

  function queuePlan(server: MemoryServer) {
    return server.queueRun(DEVICE, {
      issueId: "issue-plan",
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      kind: "plan",
      prompt: "Plan snoozing an issue.",
      fixture: "plan",
      // Set on purpose: a plan run must not run it (ADR ORV-205).
      verifyCommand: VERIFY,
    })
  }

  it("leaves a spec card and a split card, and changes no file", async () => {
    const { repo, server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queuePlan(server)
    const run = await runToEnd(daemon, server, runId)

    expect(run.state).toBe("succeeded")
    expect(run.stopReason).toBe("submitted")
    const chunks = server.chunksFor(runId)
    const spec = chunks.find((c) => c.type === "data-spec")
    const split = chunks.find((c) => c.type === "data-split")
    const specData = spec?.type === "data-spec" ? spec.data : null
    expect(specData).toMatchObject({
      specId: SPEC_ID,
      title: "Snooze an issue until tomorrow",
      summary:
        "A member can push an issue's next scheduled run to tomorrow, and the issue shows that it is snoozed.",
    })
    // The agent's own sections reach the card unchanged, in its order.
    expect(specData?.sections).toEqual([
      {
        heading: "User stories",
        items: [
          "As a member, I want to snooze an issue, so that an agent does not start it today.",
          "Given an issue in Todo, when I snooze it until tomorrow, then no run is dispatched before tomorrow.",
        ],
      },
      {
        heading: "Requirements",
        items: [
          "FR-1: An issue can carry a snooze date.",
          "FR-2: A snoozed issue is not dispatched while the date is in the future.",
        ],
      },
      {
        heading: "Success criteria",
        items: ["SC-1: A snoozed issue produces no run before its date."],
      },
      { heading: "Out of scope", items: ["Recurring snoozes."] },
    ])
    expect(split?.type === "data-split" && split.data).toEqual({
      specId: SPEC_ID,
      summary: "Storage first, then the scheduler gate.",
      issues: [
        {
          key: "schema",
          title: "Add the snooze column and its mutator",
          note: "Store the snooze date on the issue.",
          criteria: [
            "An issue row can hold a snooze date.",
            "A member can set and clear it.",
          ],
          blockedBy: [],
        },
        {
          key: "gate",
          title: "Hold a snoozed issue out of dispatch",
          note: "The orchestrator skips an issue whose snooze date is in the future.",
          criteria: [
            "No run is dispatched for an issue snoozed until tomorrow.",
          ],
          blockedBy: ["schema"],
          parentKey: "schema",
        },
      ],
    })
    // Both cards name the same spec: the row a person approves.
    expect(
      chunks.every((c) => c.type !== "data-split" || c.data.specId === SPEC_ID)
    ).toBe(true)

    // No code: nothing changed, nothing was committed or pushed, and the
    // issue's verify command did not run.
    expect(git(repo, "status", "--porcelain")).toBe("")
    expect(chunks.some((c) => c.type === "data-publish")).toBe(false)
    expect(server.runs.get(runId)?.completion).toMatchObject({
      stopReason: "submitted",
      report: {
        filesChanged: [],
        verify: { status: "not_run" },
        plan: {
          specId: SPEC_ID,
          // The fixture omits the first issue’s blockers. The report and cards use the same protocol default.
          split: { issues: [{ key: "schema", blockedBy: [] }, { key: "gate", blockedBy: ["schema"] }] },
        },
      },
    })
  })
})

describe("clean-up of earlier leftovers", () => {
  it("sweeps empty run branches at start and keeps one with a commit", async () => {
    const { repo, server, dataDir } = await setup()
    const cached = await new RepositoryCache(join(dataDir, 'repos')).prepare(pathToFileURL(repo).href)
    // Left by runs this daemon has no record of: one empty, one with work.
    git(cached, "branch", "mikka/run-empty1", "main")
    git(cached, "branch", "mikka/run-work1", "main")
    git(
      cached,
      "worktree",
      "add",
      "-q",
      join(tempDir(), "wt"),
      "mikka/run-work1"
    )
    const wt = git(cached, "worktree", "list", "--porcelain")
      .split("\n")
      .find((l) => l.endsWith("/wt"))
      ?.slice("worktree ".length)
    expect(wt).toBeTruthy()
    git(
      wt!,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@mikka.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "work"
    )
    await boot(server, dataDir)
    expect(git(cached, "branch", "--list", "mikka/run-empty1")).toBe("")
    expect(git(cached, "branch", "--list", "mikka/run-work1")).not.toBe("")
  })
})

// A follow-up run (a person's message, an answer, a fix) goes on with the
// earlier run's conversation in the earlier run's worktree.
describe("follow-up runs", () => {
  const BRIEF = "do it\n\nA person sent you a message.\n\nalso the docs"
  const FOLLOW_UP = "A person sent you a message.\n\nalso the docs"

  function mockSession(dataDir: string, sessionId: string) {
    return JSON.parse(
      readFileSync(join(dataDir, "adapters", `mock-${sessionId}.json`), "utf8")
    ) as { messages: string[] }
  }

  function lineage(server: MemoryServer, continuesRunId: string) {
    const prior = server.runs.get(continuesRunId)?.assignment
    return { threadId: prior?.threadId ?? crypto.randomUUID(), blueprint: { ...(prior?.blueprint ?? blueprintGrant()), attemptId: crypto.randomUUID() } }
  }

  function queueFollowUp(
    server: MemoryServer,
    continuesRunId: string,
    resumeSessionId: string | undefined,
    requireSessionResume = false
  ) {
    return server.queueRun(DEVICE, {
      issueId: "issue-success-edit", ...lineage(server, continuesRunId),
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      prompt: BRIEF,
      followUp: FOLLOW_UP,
      continuesRunId,
      resumeSessionId,
      requireSessionResume,
      fixture: "success-edit",
      verifyCommand: VERIFY,
    })
  }

  it("continues the earlier session with only the follow-up", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    const earlier = await runToEnd(daemon, server, first)
    const sessionId = earlier.sessionId as string

    const second = queueFollowUp(server, first, sessionId)
    const run = await runToEnd(daemon, server, second)
    expect(run).toMatchObject({ state: "succeeded", sessionId })
    expect(run.worktree).toBe(earlier.worktree)
    expect(
      server.runs.get(second)?.patches.some((p) => p.sessionId === sessionId)
    ).toBe(true)
    expect(mockSession(dataDir, sessionId).messages).toEqual([
      "do it",
      FOLLOW_UP,
    ])

    // The chain keeps going with the same session.
    const third = queueFollowUp(server, second, sessionId)
    expect(await runToEnd(daemon, server, third)).toMatchObject({ sessionId })
    expect(mockSession(dataDir, sessionId).messages).toHaveLength(3)
  })

  it('retains a continued delivery at its actual content commit while preserving the original diff baseline', async () => {
    const { server, dataDir } = await setup()
    const fixturesDir = tempDir()
    const content = 'factory-1146-codex-d8f3d3f2 resume-1146-recheck-6a265954\n7 - 4 = 3\nverified artifact\n'
    writeFileSync(join(fixturesDir, 'delivery-question.jsonl'), [
      { t: 0, write: { path: 'DELIVERY.txt', content: 'Awaiting the owner answer.\n' }, chunk: { type: 'text-delta', id: 'question', delta: 'Need the owner answer.' } },
      { t: 1, exit: { outcome: 'failed', stopReason: 'blocked', report: { summary: 'Waiting for the owner.', blockedOn: 'fixture_answer' } } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
    writeFileSync(join(fixturesDir, 'delivery-answer.jsonl'), [
      { t: 0, write: { path: 'DELIVERY.txt', content }, chunk: { type: 'text-delta', id: 'answer', delta: 'Applied the answer.' } },
      { t: 1, submit: { summary: 'The answered delivery is ready.', deliverableCommit: 'f'.repeat(40) } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixturesDir)
    const first = server.queueRun(DEVICE, { issueId: 'continued-delivery', threadId: crypto.randomUUID(), blueprint: blueprintGrant(), repoId: 'repo-1', baseBranch: 'main', harness: 'mock',
      prompt: 'Produce the delivery.', fixture: 'delivery-question', factoryExecuteKind: 'deliverable', preserveQuestionWorktree: true })
    const earlier = await runToEnd(daemon, server, first)
    expect(earlier.stopReason).toBe('blocked')
    const firstCompletion = structuredClone(server.runs.get(first)!.completion!)
    const baseline = firstCompletion.report!.sourceCommit!
    const second = server.queueRun(DEVICE, { issueId: 'continued-delivery', ...lineage(server, first), repoId: 'repo-1', baseBranch: 'main', harness: 'mock',
      prompt: 'Continue the answered delivery.', followUp: 'Apply the owner answer.', fixture: 'delivery-answer',
      continuesRunId: first, resumeSessionId: earlier.sessionId!, factoryExecuteKind: 'deliverable', preserveQuestionWorktree: true })
    const run = await runToEnd(daemon, server, second)
    expect(run).toMatchObject({ state: 'succeeded', sessionId: earlier.sessionId, worktree: earlier.worktree })
    expect(server.runs.get(first)!.completion).toEqual(firstCompletion)
    const report = server.runs.get(second)!.completion!.report!
    expect(report.sourceCommit).toBe(baseline)
    const snapshot = report.deliverableCommit!
    expect(snapshot).toMatch(/^[a-f0-9]{40}$/)
    expect(snapshot).not.toBe(baseline)
    expect(snapshot).not.toBe('f'.repeat(40))
    expect(git(run.worktree!, 'rev-parse', 'HEAD')).toBe(snapshot)
    expect(git(run.worktree!, 'status', '--porcelain')).toBe('')
    const common = resolve(run.worktree!, git(run.worktree!, 'rev-parse', '--git-common-dir'))
    expect(git(dirname(common), 'ls-tree', '--name-only', baseline, '--', 'DELIVERY.txt')).toBe('')
    const check = await new WorktreeManager(tempDir()).create('independent-continued-delivery', dirname(common), snapshot)
    expect(check).not.toBe(run.worktree)
    expect(readFileSync(join(check, 'DELIVERY.txt'))).toEqual(Buffer.from(content, 'utf8'))
    expect(readFileSync(join(check, 'DELIVERY.txt')).length).toBe(85)
  })

  it("Factory external blockers retain their empty worktree for a later exact-session answer", async () => {
    const {server,dataDir}=await setup()
    const daemon=await boot(server,dataDir)
    const first=server.queueRun(DEVICE,{issueId:"issue-blocked",repoId:"repo-1",baseBranch:"main",harness:"mock",prompt:"do it",fixture:"quota",preserveQuestionWorktree:true})
    const run=await runToEnd(daemon,server,first)
    expect(run.stopReason).toBe("blocked")
    expect(await daemon.supervisor.discardIfEmpty(first)).toBe(false)
    expect(existsSync(run.worktree!)).toBe(true)
  })

  it("required question continuation rejects a mock harness even with its exact earlier session", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    const earlier = await runToEnd(daemon, server, first)
    const sessionId = earlier.sessionId as string
    const second = queueFollowUp(server, first, sessionId, true)
    expect(await runToEnd(daemon, server, second)).toMatchObject({state:"failed",sessionId:null,worktree:null})
    expect(mockSession(dataDir,sessionId).messages).toEqual(["do it"])
    expect(server.runs.get(second)?.completion?.report.summary).toContain('original resumable session')
  })

  it("required question continuation cannot use a missing worktree to start a fresh mock session", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    const earlier = await runToEnd(daemon, server, first)
    const sessionId=earlier.sessionId as string
    const second=queueFollowUp(server,"run-unknown",sessionId,true)
    expect(await runToEnd(daemon,server,second)).toMatchObject({state:"failed"})
    expect(mockSession(dataDir,sessionId).messages).toEqual(["do it"])
    expect(server.runs.get(second)?.completion?.report?.summary ?? '').toContain('original resumable session')
  })

  it("required question continuation rejects an unknown mock session before adapter fallback", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    await runToEnd(daemon, server, first)
    const second=queueFollowUp(server,first,"mock-unknown",true)
    expect(await runToEnd(daemon,server,second)).toMatchObject({state:"failed"})
    expect(server.runs.get(second)?.completion?.report?.summary ?? '').toContain('original resumable session')
  })

  it("never downloads historical files when a continued task succeeds or loses its session", async () => {
    const { server, dataDir } = await setup()
    const link = server.link()
    const file = { id: crypto.randomUUID(), name: 'history.md', size: 12, mediaType: 'text/markdown', text: 'old text', expired: true as const }
    const downloads: string[] = []
    link.downloadChatFile = async (assignment, id) => {
      downloads.push(assignment.runId)
      if (id !== file.id) throw Error('Historical attachment unavailable')
      return file
    }
    vi.spyOn(server, 'link').mockReturnValue(link)
    const daemon = await boot(server, dataDir)
    const first = queue(server, 'success-edit')
    const earlier = await runToEnd(daemon, server, first)
    const followUp = (continuesRunId: string, resumeSessionId: string) => server.queueRun(DEVICE, {
      issueId: 'issue-success-edit', repoId: 'repo-1', baseBranch: 'main', harness: 'mock', fixture: 'success-edit', verifyCommand: VERIFY,
      prompt: BRIEF, inputContext: [{ kind: 'message', text: chatFileReference(file) }], followUp: FOLLOW_UP,
      ...lineage(server, continuesRunId), continuesRunId, resumeSessionId,
    })
    const resumed = followUp(first, earlier.sessionId!)
    expect(await runToEnd(daemon, server, resumed)).toMatchObject({ state: 'succeeded', sessionId: earlier.sessionId })
    expect(downloads).toEqual([])
    expect(mockSession(dataDir, earlier.sessionId!).messages).toEqual(['do it', FOLLOW_UP])
    expect(await runToEnd(daemon, server, followUp(resumed, 'mock-gone'))).toMatchObject({ state: 'failed' })
    expect(downloads).toEqual([])
    expect(mockSession(dataDir, earlier.sessionId!).messages).toEqual(['do it', FOLLOW_UP])
  })

  it.each(['worktree', 'session', 'worker', 'thread'])("stops for a missing or different %s without replaying a task", async mismatch => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    const earlier = await runToEnd(daemon, server, first)
    const sessionId = earlier.sessionId as string
    const second = queueFollowUp(server, mismatch === 'worktree' ? 'run-unknown' : first, mismatch === 'session' ? 'mock-unknown' : sessionId)
    const assignment = server.runs.get(second)!.assignment
    if (mismatch === 'worker') assignment.blueprint = blueprintGrant('review')
    if (mismatch === 'thread') assignment.threadId = crypto.randomUUID()
    expect(await runToEnd(daemon, server, second)).toMatchObject({ state: "failed" })
    expect(mockSession(dataDir, sessionId).messages).toEqual(["do it"])
  })

  it("starts a new turn in the previous checkout when no session is requested", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "success-edit")
    const earlier = await runToEnd(daemon, server, first)
    const second = queueFollowUp(server, first, undefined)
    const run = await runToEnd(daemon, server, second)
    expect(run).toMatchObject({ state: "succeeded", worktree: earlier.worktree })
    expect(run.sessionId).not.toBe(earlier.sessionId)
    expect(mockSession(dataDir, run.sessionId as string).messages).toEqual([BRIEF])
  })
})

// Every terminal run must deliver its stop reason and handoff report to the server.
describe("run stops", () => {
  it("publishes the local supervisor activity snapshot and final idle edge", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, 60_000)
    const control = await connectDaemonInDataDir(dataDir, { name: "activity-control", version: "1" })
    const watcher = await connectDaemonInDataDir(dataDir, { name: "activity-observer", version: "1" })
    try {
      const runId = queue(server, "stall")
      await control.request("runs.start", { runId })
      await waitFor(() => daemon.supervisor.activeRunIds().includes(runId))
      const active: boolean[] = []
      await watcher.watchRunActivity(value => active.push(value))
      expect(active).toEqual([true])
      await control.request("runs.cancel", { runId })
      await waitFor(() => active.length === 2)
      expect(active).toEqual([true, false])
    } finally {
      watcher.close()
      control.close()
    }
  })

  it.each(['blocked', 'cancelled'] as const)('retains a clean repository-selection handoff only when it ended blocked (%s)', async stopReason => {
    const { repo, server, dataDir } = await setup()
    // The daemon clones this real local fixture into its own repository cache.
    const origin = pathToFileURL(repo).href
    const head = git(repo, 'rev-parse', 'HEAD')
    const fixtures = tempDir()
    writeFileSync(join(fixtures, 'repository-selection.jsonl'), JSON.stringify({ t: 0, exit: {
      outcome: stopReason === 'blocked' ? 'failed' : 'cancelled', stopReason,
      report: { summary: 'This is the wrong repository.', repositorySelection: {
        repository: 'example/correct', reason: 'The README identifies the wrong repository.', observedRemote: origin, observedHead: head,
      } },
    } }) + '\n')
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, undefined, fixtures)
    const runId = server.queueRun(DEVICE, { issueId: 'repository-selection', repoId: 'repo-1', baseBranch: 'main', harness: 'mock',
      kind: 'implement', prompt: 'Inspect this checkout', fixture: 'repository-selection', policy: { ...runPolicy(undefined), readOnly: true } })
    const run = await runToEnd(daemon, server, runId)
    expect(run).toMatchObject({ state: stopReason === 'blocked' ? 'stopped' : 'cancelled', stopReason })
    expect(server.runs.get(runId)?.completion?.report.repositorySelection).toMatchObject({ observedRemote: origin, observedHead: head })
    expect(await daemon.supervisor.discardIfEmpty(runId)).toBe(stopReason !== 'blocked')
    const worktree = run.worktree as string
    expect(existsSync(worktree)).toBe(stopReason === 'blocked')
    if (stopReason === 'blocked') {
      expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(`mikka/run-${runId}`)
      expect(git(worktree, 'status', '--porcelain')).toBe('')
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head)
      expect(git(worktree, 'remote', 'get-url', 'origin')).toBe(origin)
      expect(new RunJournal(join(dataDir, 'runs.json')).get(runId)?.assignment.preserveQuestionWorktree).toBe(true)
      expect(await daemon.supervisor.discardIfEmpty(runId, runId)).toBe(true)
      expect(existsSync(worktree)).toBe(false)
    }
  })

  it("preserves a blocked question's empty worktree durably until explicit cancellation", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "blocked-question")
    const run = await runToEnd(daemon, server, runId)
    expect(run.stopReason).toBe("blocked")
    expect(await daemon.supervisor.discardIfEmpty(runId)).toBe(false)
    expect(existsSync(run.worktree as string)).toBe(true)
    const journal = new RunJournal(join(dataDir, "runs.json"))
    expect(journal.get(runId)?.waitingQuestionId).toBe(
      "8ebea126-b259-46b1-afca-7fe845576de1"
    )
    expect(await daemon.supervisor.discardIfEmpty(runId, runId)).toBe(true)
    expect(existsSync(run.worktree as string)).toBe(false)
  })

  it.each([
    ["turn-ended", "stopped", "turn_ended"],
    ["crash", "failed", "error"],
    ["failure", "failed", "error"],
    ["quota", "stopped", "blocked"],
  ] as const)(
    "%s ends %s and reports %s",
    async (fixture, state, stopReason) => {
      const { server, dataDir } = await setup()
      const daemon = await boot(server, dataDir)
      const runId = queue(server, fixture)
      const run = await runToEnd(daemon, server, runId)

      expect(run).toMatchObject({ state, stopReason })
      const completion = server.runs.get(runId)?.completion
      expect(completion?.stopReason).toBe(stopReason)
      if (fixture === "quota") expect(completion?.report.blockedOn).toBe("quota_exhausted")
      expect(server.runs.get(runId)?.state).toBe(run.state)
    }
  )

  it("verify-fails: the submission is kept but verify failed", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "verify-fails")
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("failed")
    expect(run.stopReason).toBe("submitted")
    expect(run.error).toBe(
      `Submitted, but the verify command failed: \`${VERIFY}\` exited with code 1`
    )
    expect(server.runs.get(runId)?.state).toBe(run.state)
    expect(server.runs.get(runId)?.completion).toMatchObject({
      stopReason: "submitted",
      report: { filesChanged: ["BROKEN.md"], verify: { status: "failed" } },
    })
  })

  it("asks: the question reaches the server in the report", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "ask")
    const run = await runToEnd(daemon, server, runId)
    expect(run).toMatchObject({ state: "stopped", stopReason: "asked_human" })
    expect(server.runs.get(runId)?.completion).toMatchObject({
      stopReason: "asked_human",
      report: { openQuestions: ["Keep YAML config support, or move everything to JSON?"] },
    })
    expect(server.runs.get(runId)?.state).toBe(run.state)
  })

  it("stall: the watchdog stops a run with no progress as timeout", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir, Number.POSITIVE_INFINITY, 300)
    const runId = queue(server, "stall")
    const run = await runToEnd(daemon, server, runId)
    expect(run.state).toBe("failed")
    expect(run.stopReason).toBe("timeout")
    expect(server.runs.get(runId)?.state).toBe(run.state)
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("timeout")
  })

  it("lease: a run keeps going while its session is open and stops as device_lost a minute after the socket is lost", async () => {
    const { server, dataDir } = await setup()
    // Git/child startup on a busy runner is not a lease-timer assertion. Keep
    // real I/O/timers, but advance the host clock deliberately.
    let now = Date.now()
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
    try {
      const daemon = await boot(server, dataDir)
      const runId = queue(server, "stall")
      await daemon.syncWithServer()
      await waitFor(() => daemon.supervisor.get(runId).state === "running")
      await waitFor(() => daemon.status().session === "open")
      // Minutes with the socket open (inside the watchdog limit): nothing to renew, the run holds.
      now += 5 * 60_000
      daemon.supervisor.check()
      expect(daemon.supervisor.get(runId).state).toBe("running")
      expect(daemon.supervisor.computerRunAllowed(runId)).toBe(true)

      // The network goes: the socket drops and cannot be redialed.
      server.online = false
      const dropped = now
      server.closeSessions()
      await waitFor(() => daemon.status().session === "connecting")
      expect(Date.parse(daemon.supervisor.get(runId).leaseExpiresAt!)).toBe(dropped + DEVICE_SESSION_LOCAL_GRACE_MS)
      now = dropped + DEVICE_SESSION_LOCAL_GRACE_MS - 1
      daemon.supervisor.check()
      expect(daemon.supervisor.computerRunAllowed(runId)).toBe(true)
      now = dropped + DEVICE_SESSION_LOCAL_GRACE_MS + 1
      expect(daemon.supervisor.computerRunAllowed(runId)).toBe(false)
      daemon.supervisor.check()
      await daemon.supervisor.idle()
      expect(daemon.supervisor.get(runId).stopReason).toBe("device_lost")

      server.online = true
      await waitFor(() => daemon.status().pendingUploads === 0)
      expect(server.runs.get(runId)?.completion?.stopReason).toBe("device_lost")
      expect(server.runs.get(runId)?.state).toBe(daemon.supervisor.get(runId).state)
    } finally {
      clock.mockRestore()
    }
  })

  it("lease: a socket back within the grace keeps the run", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = queue(server, "stall")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")
    await waitFor(() => daemon.status().session === "open")
    server.closeSessions()
    // The memory gateway takes the redial at once.
    await waitFor(() => daemon.status().session === "open")
    daemon.supervisor.check(Date.now() + 2 * DEVICE_SESSION_LOCAL_GRACE_MS)
    expect(daemon.supervisor.get(runId).state).toBe("running")
  })

  it("lease: the retry works on in the lost attempt's worktree", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "stall")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(first).state === "running")
    const worktree = daemon.supervisor.get(first).worktree as string
    // Work the agent had not committed when the machine went offline.
    writeFileSync(join(worktree, "PARTIAL.md"), "half done\n")
    const held = server.runs.get(first)
    if (held) held.state = "failed"
    // The socket stayed down past the local grace: the run stopped here too.
    loseDeviceSession(daemon.supervisor)
    daemon.supervisor.sessionOpened() // and the socket is back for the next claim
    const retry = server.queueRun(DEVICE, {
      issueId: "issue-stall",
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      prompt: "do it",
      followUp: "Your machine went offline; continue.",
      continuesRunId: first,
      requireWorktreeContinuation: true,
      fixture: "success-edit",
      verifyCommand: VERIFY,
    })
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.list().find((r) => r.runId === retry))
    await daemon.supervisor.idle()
    expect(daemon.supervisor.get(first).stopReason).toBe("device_lost")
    const run = daemon.supervisor.get(retry)
    expect(run.state).toBe("succeeded")
    expect(run.worktree).toBe(worktree)
    expect(readFileSync(join(worktree, "PARTIAL.md"), "utf8")).toBe(
      "half done\n"
    )
  })

  it('checkpoint: required local continuation blocks when the original worktree is missing', async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const runId = server.queueRun(DEVICE, { issueId: 'missing-original', repoId: 'repo-1', baseBranch: 'main',
      harness: 'mock', prompt: 'do it', continuesRunId: 'lost-worktree', requireWorktreeContinuation: true,
      fixture: 'success-edit', verifyCommand: VERIFY })
    const result = await runToEnd(daemon, server, runId)
    expect(result.stopReason).toBe('blocked')
    expect(result.sessionId).toBe(null)
    expect(result.worktree).toBe(null)
    expect(server.runs.get(runId)?.completion?.report.verify.status).toBe('not_run')
  })

  it("checkpoint: another machine takes over from the saved work", async () => {
    const { server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const first = queue(server, "stall")
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(first).state === "running")
    const worktree = daemon.supervisor.get(first).worktree as string
    writeFileSync(join(worktree, "PARTIAL.md"), "half done\n")
    // Binary content must survive the trip.
    writeFileSync(join(worktree, "blob.bin"), Buffer.from([0, 1, 2, 255, 0]))
    const link = server.link()
    await daemon.supervisor.saveCheckpoints(
      (runId, checkpoint) => link.checkpointRun!(runId, checkpoint),
      Date.now() + 10 * 60_000
    )
    const checkpoint = server.runs.get(first)?.checkpoint
    expect(checkpoint?.files).toBe(2)
    // Nothing changed since: no second upload.
    const held = server.runs.get(first)
    if (held) held.checkpoint = undefined
    await daemon.supervisor.saveCheckpoints(
      (runId, cp) => link.checkpointRun!(runId, cp),
      Date.now() + 20 * 60_000
    )
    expect(server.runs.get(first)?.checkpoint).toBeUndefined()

    // The machine is gone; the run goes on elsewhere with only the checkpoint.
    if (held) held.state = "failed"
    loseDeviceSession(daemon.supervisor)
    daemon.supervisor.sessionOpened() // and the socket is back for the next claim
    const takeover = server.queueRun(DEVICE, {
      issueId: "issue-stall",
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      prompt: "do it",
      resumeFrom: checkpoint,
      continuesRunId: 'missing-prior-worktree',
      fixture: "success-edit",
      verifyCommand: VERIFY,
    })
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.list().find((r) => r.runId === takeover))
    await daemon.supervisor.idle()
    const run = daemon.supervisor.get(takeover)
    expect(run.state).toBe("succeeded")
    expect(run.worktree).not.toBe(worktree)
    const moved = run.worktree as string
    expect(readFileSync(join(moved, "PARTIAL.md"), "utf8")).toBe("half done\n")
    expect([...readFileSync(join(moved, "blob.bin"))]).toEqual([0, 1, 2, 255, 0])
  })

  it.each(['missing-base', 'conflict', 'stale', 'unavailable'])('checkpoint: %s blocks before any agent starts', async failure => {
    const { repo, server, dataDir } = await setup()
    const daemon = await boot(server, dataDir)
    const checkpoint = {
      baseCommit: failure === 'missing-base' ? 'f'.repeat(40) : git(repo, 'rev-parse', 'HEAD'),
      patch: gzipSync(Buffer.from(failure === 'conflict' ? 'not a valid git patch\n' : '')).toString('base64'),
      files: failure === 'conflict' || failure === 'unavailable' ? 1 : 0,
      takenAt: new Date(Date.now() - (failure === 'stale' ? 31 * 60_000 : 0)).toISOString(),
      ...(failure === 'unavailable' ? { unavailableReason: 'too_large' as const } : {}),
    }
    const runId = server.queueRun(DEVICE, { issueId: 'blocked-recovery', repoId: 'repo-1', baseBranch: 'main',
      harness: 'mock', prompt: 'do it', resumeFrom: checkpoint, fixture: 'success-edit', verifyCommand: VERIFY })
    const result = await runToEnd(daemon, server, runId)
    expect(result.stopReason).toBe('blocked')
    expect(result.sessionId).toBe(null)
    expect(server.runs.get(runId)?.completion?.report.verify.status).toBe('not_run')
  })
})
