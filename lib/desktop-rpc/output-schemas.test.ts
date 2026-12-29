import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { mikkaHostCommands } from '@mikka/protocol/slash-commands'
import { CONTEXT_SEGMENT_KEYS, contextUsageFromCounts, PROMPT_BUDGET_TOKENS } from '../context-usage'
import { parseUnifiedDiff } from '../thread-changes'
import { desktopActionOutputSchemas } from './output-schemas'
import { desktopActionSchemas } from './schemas'

const owner = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0001'
const workspace = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0002'
const artifact = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0003'
const run = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0004'
const issue = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0005'
const bot = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0006'
const capture = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0007'
const stamp = '2026-12-05T23:00:00.000Z'

test('thread commands reject execution aliases and require a stop precondition', () => {
  const reply = desktopActionSchemas['agents.replyToThread']
  const stop = desktopActionSchemas['agents.stopThread']
  const input = { threadId: artifact, text: 'Continue', requestId: capture }
  assert.ok(reply.safeParse([input]).success)
  for (const extra of [{ issueId: null }, { runId: run }]) assert.equal(reply.safeParse([{ ...input, ...extra }]).success, false)
  assert.equal(stop.safeParse([{ threadId: artifact }]).success, false)
  assert.ok(stop.safeParse([{ threadId: artifact, expectedLatestRunId: run }]).success)
  assert.ok(schema('agents.replyToThread').safeParse({ sent: true, continued: true, runId: run }).success)
  assert.ok(schema('agents.stopThread').safeParse({ stoppedRunIds: [run] }).success)
  assert.equal(schema('agents.stopThread').safeParse({ stoppedRunIds: [run, capture] }).success, false)
})

test('thread lifecycle receipts reject extra data, wrong outcomes and invalid share links', () => {
  assert.equal(schema('task-runs.restoreThread').safeParse({ restored: true, deletedAt: null }).success, false)
  assert.equal(schema('task-runs.updateThread').safeParse({ updated: false }).success, false)
  assert.equal(schema('task-runs.shareThread').safeParse({ shareId: run, url: '/threads/shared/invalid' }).success, false)
  assert.equal(schema('task-runs.revokeThreadShare').safeParse({ revoked: -1 }).success, false)
  assert.equal(schema('task-runs.restoreThread').safeParse({ error: 'runNotFound', userId: owner }).success, false)
})

test('startThread binds a workspace and replay key and returns only a durable Thread receipt', () => {
  const args = desktopActionSchemas['agents.startThread']
  const input = { expectedOwnerId: owner, expectedWorkspaceId: workspace, message: 'Investigate', requestId: capture }
  assert.ok(args.safeParse([input]).success)
  assert.ok(args.safeParse([{ ...input, botId: null, environmentId: null, machine: { kind: 'device', deviceId: run } }]).success)
  for (const invalid of [{ issueId: issue }, { requestId: undefined }, { message: ' ' }, { expectedWorkspaceId: undefined }])
    assert.equal(args.safeParse([{ ...input, ...invalid }]).success, false)
  const result = schema('agents.startThread')
  for (const duplicate of [false, true]) assert.ok(result.safeParse({ threadId: artifact, duplicate }).success)
  assert.equal(result.safeParse({ threadId: artifact, runId: run, duplicate: false }).success, false)
})


function schemaNormalizationProblems(schema: z.ZodType, path = 'root', seen = new Set<z.ZodType>()): string[] {
  if (seen.has(schema)) return []
  seen.add(schema)
  const def = schema._zod.def as Record<string, unknown> & { type?: string; checks?: unknown[]; shape?: Record<string, unknown> }
  const problems = []
  if (['default', 'prefault', 'pipe', 'transform', 'catch'].includes(def.type ?? '')) problems.push(`${path}: ${def.type}`)
  for (const check of def.checks ?? []) {
    const checkDef = (check as { _zod?: { def?: { check?: string } } })._zod?.def
    if (checkDef?.check === 'overwrite') problems.push(`${path}: overwrite`)
  }
  const children: [string, z.ZodType][] = []
  const isSchema = (value: unknown): value is z.ZodType => Boolean(value && typeof value === 'object' && (value as z.ZodType)._zod?.def)
  for (const key of ['innerType', 'in', 'out', 'element', 'catchall', 'keyType', 'valueType', 'left', 'right', 'base', 'schema']) {
    const value = def[key]
    if (isSchema(value)) children.push([key, value])
  }
  if (def.shape) for (const [key, value] of Object.entries(def.shape)) if (isSchema(value)) children.push([`shape.${key}`, value])
  for (const key of ['options', 'items']) {
    const value = def[key]
    if (Array.isArray(value)) value.forEach((item, index) => { if (isSchema(item)) children.push([`${key}[${index}]`, item]) })
  }
  return [...problems, ...children.flatMap(([key, child]) => schemaNormalizationProblems(child, `${path}.${key}`, seen))]
}

function schema(name: keyof typeof desktopActionOutputSchemas) {
  const found = desktopActionOutputSchemas[name]
  assert.ok(found, `${name} has a frozen output schema`)
  return found
}

test('initial frozen output fixtures pass their producer schemas', () => {
  const user = { id: 'user_1', name: 'User', email: 'user@example.com', image: null, emailVerified: true }
  assert.equal(schema('desktop.session').safeParse({ user, session: { id: 'session_1' } }).success, true)
  assert.equal(schema('desktop.session').safeParse(null).success, true)
  assert.equal(schema('desktop.accounts').safeParse([{ id: 'account_1', providerId: 'github' }]).success, true)
  assert.equal(schema('issues.getDispatchedTaskReceipt').safeParse({ version: 1, taskId: owner, identifier: 'MIK-1', dispatch: { sourceEventId: run, botId: bot } }).success, true)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: [run] }).success, true)
  assert.equal(schema('artifacts.getArtifactText').safeParse('# Report').success, true)
  assert.equal(schema('artifacts.getArtifactText').safeParse(null).success, true)
})

test('initial frozen output schemas reject additive and malformed fields before wire encoding', () => {
  const user = { id: 'user_1', name: 'User', email: 'user@example.com', image: null, emailVerified: true }
  assert.equal(schema('desktop.session').safeParse({ user, session: { id: 'session_1' }, extra: true }).success, false)
  assert.equal(schema('desktop.accounts').safeParse([{ id: 'account_1', providerId: 'github', extra: true }]).success, false)
  assert.equal(schema('issues.getDispatchedTaskReceipt').safeParse({ version: 1, taskId: owner, identifier: 'MIK-1', dispatch: { sourceEventId: run, botId: bot }, extra: true }).success, false)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: [run], extra: true }).success, false)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: ['not-a-uuid'] }).success, false)
})

test('create task output fixtures pass frozen success and typed refusal schemas', () => {
  assert.equal(schema('issues.createTaskOnly').safeParse({ version: 1, taskId: issue, identifier: 'MIK-1', dispatch: null }).success, true)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'submissionConflict', params: { requestId: run } }).success, true)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'issueMetadataInvalid' }).success, true)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'teamIssueRetry', requestId: run }).success, true)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'accessChangeConfirmationRequired', confirmable: true }).success, true)
})

test('create task output schemas reject additive fields and unknown error taxonomy', () => {
  assert.equal(schema('issues.createTaskOnly').safeParse({ version: 1, taskId: issue, identifier: 'MIK-1', dispatch: null, extra: true }).success, false)
  assert.equal(schema('issues.createTaskOnly').safeParse({ version: 1, taskId: 'not-a-uuid', identifier: 'MIK-1', dispatch: null }).success, false)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'unknownFailure' }).success, false)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'submissionConflict', extra: true }).success, false)
  assert.equal(schema('issues.createTaskOnly').safeParse({ error: 'teamIssueRetry', requestId: 'not-a-uuid' }).success, false)
})

test('thread reply output fixtures pass frozen success and typed refusal schemas', () => {
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: true }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({
    sent: true,
    runId: run,
    continued: false,
    blocked: { command: 'terminal', originalText: '/terminal uptime', validCommands: ['compact', 'review'], reason: 'terminal_only' },
  }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'threadCannotContinue', params: undefined }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'threadSubmissionOutcomeUnconfirmed' }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'agentHarnessMissing' }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'agentNoDevice' }).success, true)
})

test('thread reply output schemas reject additive fields, malformed commands and unknown errors', () => {
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: true, extra: true }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: 'not-a-uuid', continued: true }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({
    sent: true,
    runId: run,
    continued: false,
    blocked: { command: 'terminal', originalText: '/terminal uptime', validCommands: ['compact'], reason: 'terminal_only', extra: true },
  }).success, false)
  const blocked = { command: 'terminal', originalText: '/terminal uptime', validCommands: ['compact'], reason: 'terminal_only' }
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: true, blocked }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: false }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: false, blocked: { ...blocked, validCommands: Array.from({ length: 500 }, (_, index) => `c${index}`) } }).success, true)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ sent: true, runId: run, continued: false, blocked: { ...blocked, validCommands: Array.from({ length: 501 }, (_, index) => `c${index}`) } }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'unknownFailure' }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'threadCannotContinue', requestId: run }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'threadCannotContinue', params: { reason: 'x' } }).success, false)
  assert.equal(schema('agents.sendIssueThreadReply').safeParse({ error: 'threadCannotContinue', extra: true }).success, false)
})


test('thread machine read and option output fixtures pass frozen schemas', () => {
  const compute = { provider: 'e2b', pricingVersion: '2026-11-26', size: 'medium', cpuCount: 2, memoryMB: 8192, hourlyMicroUsd: 230400 }
  assert.equal(schema('agents.getThreadMachine').safeParse(null).success, true)
  assert.equal(schema('agents.getThreadMachine').safeParse({ kind: 'laptop', state: 'online', name: 'Mac', platform: 'darwin', arch: 'arm64', hostname: null, lastSeenAt: stamp, cloud: null }).success, true)
  assert.equal(schema('agents.getThreadMachine').safeParse({ kind: 'cloud', state: 'running', name: null, platform: null, arch: null, hostname: null, lastSeenAt: null, cloud: { sandboxId: 'sb_1', template: 'tpl', createdAt: stamp, endedAt: null, compute } }).success, true)
  assert.equal(schema('agents.getThreadMachine').safeParse({ kind: 'cloud', state: 'ended', name: null, platform: null, arch: null, hostname: null, lastSeenAt: null, cloud: null }).success, true)
  assert.equal(schema('agents.getThreadMachineOptions').safeParse({ current: 'standard-3', options: [
    { id: 'standard-1', vcpu: 0.5, ramGib: 4, hourlyUsd: 0.1, isDefault: false },
    { id: 'standard-3', vcpu: 2, ramGib: 8, hourlyUsd: 0.2, isDefault: true },
  ] }).success, true)
  assert.equal(schema('agents.getThreadMachineOptions').safeParse({ current: 'standard-3', options: [] }).success, true)
  assert.equal(schema('agents.getThreadMachineOptions').safeParse({ current: 'standard-4-16', options: [] }).success, true,
    'a stored quota-gated legacy preference remains representable even when it is not selectable')
})

test('thread machine output schemas reject additive malformed or non-contract values', () => {
  const machine = { kind: 'server', state: 'online', name: 'builder', platform: 'linux', arch: 'x64', hostname: 'host', lastSeenAt: stamp, cloud: null }
  for (const candidate of [
    { ...machine, extra: true },
    { ...machine, kind: 'desktop' },
    { ...machine, state: 'unknown' },
    { ...machine, lastSeenAt: 'not-a-date' },
    { ...machine, cloud: {} },
    { ...machine, cloud: { sandboxId: 'sb', template: '', createdAt: stamp, endedAt: null } },
    { ...machine, cloud: { sandboxId: 'sb', template: 'tpl', createdAt: stamp, endedAt: null, extra: true } },
    { ...machine, cloud: { sandboxId: 'sb', template: 'tpl', createdAt: stamp, endedAt: null, compute: { provider: 'cloudflare', pricingVersion: 'x', size: 'medium', cpuCount: 2, memoryMB: 8192, hourlyMicroUsd: 1 } } },
    { ...machine, cloud: { sandboxId: 'sb', template: 'tpl', createdAt: stamp, endedAt: null, compute: { provider: 'e2b', pricingVersion: 'x', size: 'medium', cpuCount: 1, memoryMB: 8192, hourlyMicroUsd: 230400 } } },
    { ...machine, cloud: { sandboxId: 'sb', template: 'tpl', createdAt: stamp, endedAt: null, compute: { provider: 'e2b', pricingVersion: 'x', size: 'medium', cpuCount: 2, memoryMB: 4096, hourlyMicroUsd: 230400 } } },
  ]) assert.equal(schema('agents.getThreadMachine').safeParse(candidate).success, false)
  const valid = { current: 'standard-3', options: [{ id: 'standard-3', vcpu: 2, ramGib: 8, hourlyUsd: 0.2, isDefault: true }] }
  for (const candidate of [
    { ...valid, extra: true },
    { ...valid, current: 'standard-5' },
    { ...valid, options: [{ ...valid.options[0], extra: true }] },
    { ...valid, options: [{ ...valid.options[0], id: 'standard-4-16' }] },
    { ...valid, options: [{ ...valid.options[0], vcpu: 99 }] },
    { ...valid, options: [{ ...valid.options[0], ramGib: 999 }] },
    { ...valid, options: [{ ...valid.options[0], hourlyUsd: 999 }] },
    { ...valid, options: [{ ...valid.options[0], hourlyUsd: 0 }] },
    { ...valid, options: Array.from({ length: 5 }, () => valid.options[0]) },
  ]) assert.equal(schema('agents.getThreadMachineOptions').safeParse(candidate).success, false)
})

test('thread commands output fixtures pass frozen catalog schema', () => {
  const hostMax = Math.max(
    mikkaHostCommands({ threadSurface: 'coding', canStop: false, hasTask: true }).length,
    mikkaHostCommands({ threadSurface: 'coding', canStop: true, hasTask: true }).length,
  )
  assert.equal(hostMax, 9, 'the output cap remains the runtime 500 plus the current fixed coding host catalogue')
  const command = { name: 'compact', description: 'Compact the thread', input: { hint: '[instructions]' }, _meta: { source: 'claude-code', aliases: ['compactify'], server: 'local' } }
  const valid = { harness: 'claude_code', commands: [command], discovering: false, terminalSlashCommands: ['terminal'] }
  assert.equal(schema('agents.getThreadCommands').safeParse(valid).success, true)
  assert.equal(schema('agents.getThreadCommands').safeParse({ ...valid, harness: 'codex', commands: [], discovering: true, terminalSlashCommands: [] }).success, true)
  const commands = Array.from({ length: 509 }, (_, index) => ({ name: `c${index}`, description: '', _meta: { source: 'mikka' } }))
  assert.equal(schema('agents.getThreadCommands').safeParse({ ...valid, commands }).success, true)
  assert.equal(schema('agents.getThreadCommands').safeParse({ ...valid, commands: [...commands, { name: 'c509', description: '', _meta: { source: 'mikka' } }] }).success, false)
  assert.equal(schema('agents.getThreadCommands').safeParse({ ...valid, terminalSlashCommands: Array.from({ length: 200 }, (_, index) => `t${index}`) }).success, true)
  assert.equal(schema('agents.getThreadCommands').safeParse({ ...valid, terminalSlashCommands: Array.from({ length: 201 }, (_, index) => `t${index}`) }).success, false)
})

test('thread commands output schema rejects additive malformed or legacy catalog fields', () => {
  const command = { name: 'compact', description: 'Compact the thread', _meta: { source: 'claude-code' } }
  const valid = { harness: 'claude_code', commands: [command], discovering: false, terminalSlashCommands: [] }
  for (const candidate of [
    { ...valid, extra: true },
    { ...valid, harness: 'eve' },
    { ...valid, commands: [{ ...command, extra: true }] },
    { ...valid, commands: [{ ...command, input: { hint: 'x', extra: true } }] },
    { ...valid, commands: [{ ...command, name: '' }] },
    { ...valid, commands: [{ ...command, name: ' compact' }] },
    { ...valid, commands: [{ ...command, _meta: { ...command._meta, aliases: ['compact '] } }] },
    { ...valid, commands: [{ ...command, _meta: { ...command._meta, server: ' local' } }] },
    { ...valid, commands: [{ ...command, description: undefined }] },
    { ...valid, commands: [{ ...command, _meta: { ...command._meta, source: 'unknown' } }] },
    { ...valid, commands: [{ ...command, _meta: { ...command._meta, aliases: Array.from({ length: 11 }, (_, index) => `a${index}`) } }] },
    { ...valid, terminalSlashCommands: ['x'.repeat(161)] },
  ]) assert.equal(schema('agents.getThreadCommands').safeParse(candidate).success, false)
})

test('thread changes output fixtures pass frozen discriminated schemas', () => {
  assert.equal(schema('agents.getThreadChanges').safeParse({ state: 'none' }).success, true)
  assert.equal(schema('agents.getThreadChanges').safeParse({ state: 'tooLarge' }).success, true)
  const parsed = parseUnifiedDiff(`diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,4 @@
 context
-removed
+added
+another
 context
diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
diff --git a/image.png b/image.png
index 1111111..2222222 100644
Binary files a/image.png and b/image.png differ
`)
  const output = { state: 'ready', changes: { ...parsed, files: parsed.files.map((file, index) => index === 0 ? { ...file, url: 'https://github.com/acme/mikka/pull/1/files#diff-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } : file) } }
  assert.equal(schema('agents.getThreadChanges').safeParse(output).success, true)
  assert.equal(schema('agents.getThreadTurnChanges').safeParse(output).success, true)
})

test('thread changes output schemas reject additive malformed or ambiguous fields', () => {
  const line = { kind: 'context', old: 1, new: 1, text: 'context' }
  const file = { path: 'src/app.ts', previousPath: null, status: 'modified', binary: false, additions: 0, deletions: 0, blocks: [{ kind: 'line', line }] }
  const valid = { state: 'ready', changes: { files: [file], additions: 0, deletions: 0 } }
  for (const candidate of [
    { state: 'none', extra: true },
    { state: 'ready', changes: { ...valid.changes, extra: true } },
    { state: 'ready', changes: { files: [{ ...file, extra: true }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, previousPath: undefined }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, url: 'not-a-url' }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, url: 'http://github.com/acme/mikka/pull/1/files#diff-'+'a'.repeat(64) }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, status: 'renamed' }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, previousPath: 'old.ts' }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, blocks: [{ kind: 'line', line: { ...line, old: null } }] }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, blocks: [{ kind: 'line', line: { ...line, kind: 'unknown' } }] }], additions: 0, deletions: 0 } },
    { state: 'ready', changes: { files: [{ ...file, blocks: [{ kind: 'unchanged', count: 0 }] }], additions: 0, deletions: 0 } },
  ]) assert.equal(schema('agents.getThreadChanges').safeParse(candidate).success, false)
  const emptyReady = { state: 'ready', changes: { files: [], additions: 0, deletions: 0 } }
  assert.equal(schema('agents.getThreadChanges').safeParse(emptyReady).success, false)
  assert.equal(schema('agents.getThreadTurnChanges').safeParse(emptyReady).success, false)
})

test('vertical bootstrap, workspace, project and artifact output fixtures pass frozen schemas', () => {
  const user = { id: 'user_1', name: 'User', email: 'user@example.com', image: null, emailVerified: true }
  const bootstrap = {
    user, session: { id: 'session_1' }, googleEnabled: true, githubEnabled: true, emailEnabled: false,
    features: { flags: { cloudComputer: true }, cloudComputer: true }, daemonPackageName: '@mikka/daemon',
    onboarding: false, computer: 'none', cacheWorkspace: { workspaceId: workspace, role: 'admin' }, liveHomeWorkspaceId: workspace,
  }
  assert.equal(schema('desktop.bootstrap').safeParse(bootstrap).success, true)
  assert.equal(schema('desktop.bootstrap').safeParse({ ...bootstrap, daemonPackageName: `@scope/${'x'.repeat(220)}` }).success, true)
  assert.equal(schema('workspace.switchWorkspace').safeParse({ ok: true, data: { workspaceId: workspace } }).success, true)
  assert.equal(schema('workspace.switchWorkspace').safeParse({ ok: false, error: 'denied', code: 'workspaceAccessDenied' }).success, true)
  assert.equal(schema('desktop.readBatch').safeParse([{ ok: true, result: null }, { ok: false, status: 403, error: { code: 'workspaceAccessDenied' } }]).success, true)

  const project = {
    id: issue, workspaceId: workspace, userId: 'user_1', leadUserId: null, archivedAt: null, archivedBy: null,
    name: 'Project', summary: '', description: '', status: 'started', priority: 'normal', lead: '', team: 'Workspace',
    startDate: '', targetDate: '', properties: { color: 'green', members: [], labels: [], dependencyIds: [], milestones: [] },
    issueIds: [], revision: 1, createdAt: new Date(stamp), updatedAt: new Date(stamp), createdBy: 'user_1', memberIds: [],
    canEditProperties: true, taskCounts: { total: 0, done: 0 },
  }
  assert.equal(schema('projects.listWorkspaceProjects').safeParse([project]).success, true)

  const summary = {
    id: artifact, kind: 'markdown', title: 'Report', latestVersion: 1, engine: 'native', externalId: null, artifactType: null,
    embedUrl: null, acceptanceTaskId: null,
  }
  const listItem = { ...summary, runId: run, issueId: issue, botId: bot, authorName: 'Agent', issueKey: 'MIK-1', updatedAt: stamp }
  assert.equal(schema('artifacts.listArtifacts').safeParse([listItem]).success, true)
  assert.equal(schema('artifacts.listRunArtifacts').safeParse([listItem]).success, true)
  assert.equal(schema('artifacts.listTaskArtifacts').safeParse([listItem]).success, true)
  const detail = {
    ...summary, runId: run, issueId: issue,
    versions: [{ version: 1, authorName: 'Agent', authorColor: null, authorShape: null, authorHarness: 'codex', createdAt: stamp }],
    botId: bot, shared: false, media: [{ captureId: capture, kind: 'image', title: 'Evidence' }], issueKey: 'MIK-1',
    live: { ownerId: 'user_1', workspaceId: workspace },
  }
  assert.equal(schema('artifacts.getArtifact').safeParse(detail).success, true)
})

test('vertical output schemas reject additive or missing fields before they become wire contracts', () => {
  const validSwitch = { ok: true, data: { workspaceId: workspace } }
  assert.equal(schema('workspace.switchWorkspace').safeParse({ ...validSwitch, extra: true }).success, false)
  assert.equal(schema('workspace.switchWorkspace').safeParse({ ok: true, data: {} }).success, true)
  assert.equal(schema('desktop.bootstrap').safeParse({ extra: true }).success, false)
  assert.equal(schema('projects.listWorkspaceProjects').safeParse([{ id: owner, extra: true }]).success, false)
  assert.equal(schema('desktop.readBatch').safeParse([{ ok: false, status: 403, error: { code: 'x', extra: true } }]).success, false)
  assert.equal(schema('artifacts.listArtifacts').safeParse([{ id: artifact, extra: true }]).success, false)
  assert.equal(schema('artifacts.getArtifact').safeParse({ id: artifact, extra: true }).success, false)
})

test('project resource and environment output fixtures pass frozen schemas', () => {
  const repositoryKey = 'v2/github.com/acme/mikka'
  const configuration = {
    baseImage: 'mikka-runtime-v1', runtime: 'cloud', harness: 'codex',
    setup: { copyFiles: [], command: 'pnpm install', approved: true },
    e2bMachineSize: null, startScript: 'pnpm dev', networkAccess: 'restricted',
    variables: { FEATURE_MODE: 'test' }, secretIds: [capture], repositoryKeys: [repositoryKey],
  }
  const environmentRow = {
    id: artifact, workspaceId: workspace, name: 'Mikka dev', revision: 2, configuration,
    instructions: 'Use pnpm', archivedAt: null, defaultMachineSize: 'standard-3', scope: 'workspace', ownerId: null,
    repositories: [{ key: repositoryKey, clone: 'start', baseBranch: 'main', primary: true }],
  }
  const resources = {
    policy: { mode: 'restricted', repositoryKeys: [repositoryKey], revision: 3 },
    environments: [environmentRow],
    repositories: [{ repositoryKey, baseBranch: 'main', environmentId: artifact, isPrimary: true }],
    environmentBindings: [{ environmentId: artifact, isDefault: true }],
  }
  assert.equal(schema('project-resources.listProjectResources').safeParse(resources).success, true)
  const unicodeInstructions = { ...resources, environments: [{ ...environmentRow, instructions: `${'x'.repeat(1999)}😀` }] }
  assert.equal(schema('project-resources.listProjectResources').safeParse(unicodeInstructions).success, true, '2,000 Unicode code points remain valid even past 2,000 UTF-16 units')

  const { workspaceId: _workspaceId, archivedAt: _archivedAt, defaultMachineSize: _storedSize, instructions: _rawInstructions, ...environmentBase } = environmentRow
  const view = {
    ...environmentBase,
    instructions: 'Use pnpm', archived: false, defaultMachineSize: 'standard-3', canEdit: true, canShare: false, canUnshare: true,
  }
  const environments = {
    environments: [view],
    projects: [{ id: issue, name: 'Project', revision: 1, environmentId: artifact, canEditProperties: true }],
    canManage: true,
    canCreatePersonal: true,
    availableRepositories: [{ key: repositoryKey, label: 'acme/mikka' }],
    availableSecrets: [{ id: capture, name: 'NPM_TOKEN', scopeType: 'workspace', scopeRef: '', delivery: { mode: 'protected' } }],
    e2bMachineOptions: [{ provider: 'e2b', pricingVersion: '2026-11-26', size: 'medium', cpuCount: 2, memoryMB: 8192, hourlyMicroUsd: 230400, kind: 'codex' }],
  }
  assert.equal(schema('environments.listEnvironments').safeParse(environments).success, true)
  const unicodeEnvironmentView = { ...environments, environments: [{ ...view, instructions: `${'x'.repeat(1999)}😀` }] }
  assert.equal(schema('environments.listEnvironments').safeParse(unicodeEnvironmentView).success, true, '2,000 Unicode code points remain valid even past 2,000 UTF-16 units')
  const longRepositoryLabel = { ...environments, availableRepositories: [{ key: repositoryKey, label: `${'owner-'.repeat(30)}/${'repo-'.repeat(40)}` }] }
  assert.equal(schema('environments.listEnvironments').safeParse(longRepositoryLabel).success, true, 'repository labels are not capped beyond the producer key contract')
})

test('project resource and environment output schemas reject additive or malformed fields', () => {
  const badResources = { policy: { mode: 'inherit', repositoryKeys: [], revision: 0, extra: true }, environments: [], repositories: [], environmentBindings: [] }
  assert.equal(schema('project-resources.listProjectResources').safeParse(badResources).success, false)
  const badSetup = {
    policy: { mode: 'inherit', repositoryKeys: [], revision: 0 }, repositories: [], environmentBindings: [],
    environments: [{ id: artifact, workspaceId: workspace, name: 'Env', revision: 1, configuration: { setup: { copyFiles: [], approved: true, extra: true } }, archivedAt: null, defaultMachineSize: null, scope: 'workspace', ownerId: null, repositories: [] }],
  }
  assert.equal(schema('project-resources.listProjectResources').safeParse(badSetup).success, false)
  const badEnvironments = { environments: [], projects: [], canManage: false, canCreatePersonal: false, availableRepositories: [], availableSecrets: [], extra: true }
  assert.equal(schema('environments.listEnvironments').safeParse(badEnvironments).success, false)
  const badSecret = { environments: [], projects: [], canManage: false, canCreatePersonal: false, availableRepositories: [], availableSecrets: [{ id: capture, name: 'TOKEN', scopeType: 'workspace', scopeRef: '', delivery: { mode: 'protected', extra: true } }] }
  assert.equal(schema('environments.listEnvironments').safeParse(badSecret).success, false)

  const repositoryKey = 'v2/github.com/acme/mikka'
  const validEnvironment = {
    id: artifact, workspaceId: workspace, name: 'Env', revision: 1,
    configuration: { repositoryKeys: [repositoryKey] }, archivedAt: null, defaultMachineSize: null,
    scope: 'workspace', ownerId: null,
    repositories: [{ key: repositoryKey, clone: 'start', baseBranch: 'main', primary: false }],
  }
  const validResources = {
    policy: { mode: 'restricted' as const, repositoryKeys: [repositoryKey], revision: 1 },
    environments: [validEnvironment],
    repositories: [{ repositoryKey, baseBranch: 'main', environmentId: null, isPrimary: false }],
    environmentBindings: [],
  }
  const paddedKey = ` ${repositoryKey.toUpperCase()} `
  const withPolicyKey = { ...validResources, policy: { ...validResources.policy, repositoryKeys: [paddedKey] } }
  assert.equal(schema('project-resources.listProjectResources').safeParse(withPolicyKey).success, false, 'output keys are not trimmed or lowercased')
  const withConfigurationKey = { ...validResources, environments: [{ ...validEnvironment, configuration: { repositoryKeys: [paddedKey] } }] }
  assert.equal(schema('project-resources.listProjectResources').safeParse(withConfigurationKey).success, false, 'configuration output keys are not normalized during validation')
  for (const repositories of [
    [{ key: repositoryKey, baseBranch: 'main', primary: false }],
    [{ key: repositoryKey, clone: 'start', primary: false }],
    [{ key: repositoryKey, clone: 'start', baseBranch: 'main' }],
    [{ key: repositoryKey, clone: 'start', baseBranch: ' main ', primary: false }],
  ]) {
    const candidate = { ...validResources, environments: [{ ...validEnvironment, repositories }] }
    assert.equal(schema('project-resources.listProjectResources').safeParse(candidate).success, false, 'repository output rows require explicit canonical fields')
  }
  const badAvailable = { environments: [], projects: [], canManage: false, canCreatePersonal: false, availableRepositories: [{ key: paddedKey, label: 'acme/mikka' }], availableSecrets: [] }
  assert.equal(schema('environments.listEnvironments').safeParse(badAvailable).success, false, 'available repository keys are canonical output values')
})

test('frozen output schemas prove wire values without normalization', () => {
  for (const [name, outputSchema] of Object.entries(desktopActionOutputSchemas)) {
    assert.deepEqual(schemaNormalizationProblems(outputSchema), [], `${name} must not transform, default, catch, overwrite, or pipe producer output`)
  }
  assert.ok(schemaNormalizationProblems(z.string().trim()).some(problem => problem.endsWith('overwrite')))
  assert.ok(schemaNormalizationProblems(z.string().toLowerCase()).some(problem => problem.endsWith('overwrite')))
  assert.ok(schemaNormalizationProblems(z.string().default('x')).some(problem => problem.endsWith('default')))
  assert.ok(schemaNormalizationProblems(z.string().transform(value => value)).some(problem => problem.endsWith('pipe')))
  assert.ok(schemaNormalizationProblems(z.string().catch('x')).some(problem => problem.endsWith('catch')))
  assert.ok(schemaNormalizationProblems(z.strictObject({ nested: z.string().trim() })).some(problem => problem.includes('shape.nested')))
})

const noText = { ascii: 0, other: 0 }
const emptyThread = { prompt: noText, task: noText, messages: noText, conversation: noText }
const threadCounts = {
  prompt: { ascii: 33, other: 0 },
  task: { ascii: 12, other: 0 },
  messages: { ascii: 17, other: 0 },
  conversation: { ascii: 13, other: 0 },
  model: 'gpt-5.4',
}

test('thread context usage output fixtures pass frozen schemas', () => {
  const populated = contextUsageFromCounts({
    ...threadCounts,
    composerModel: { selected: 'gpt-5.4', served: 'gpt-5.4-2026-01-01' },
  })
  const empty = contextUsageFromCounts(emptyThread)
  const selectedOnly = { ...empty, composerModel: { selected: 'claude-sonnet-4-6', served: null } }
  const servedOnly = { ...empty, composerModel: { selected: null, served: 'claude-sonnet-4-6' } }

  for (const usage of [populated, empty, selectedOnly, servedOnly]) {
    assert.equal(schema('agents.getIssueThreadContext').safeParse(usage).success, true)
    assert.equal(schema('agents.getThreadContextStats').safeParse({ usage }).success, true)
  }
})

test('thread context usage output schemas reject additive, unpartitioned, or malformed fields', () => {
  const valid = contextUsageFromCounts({
    ...threadCounts,
    composerModel: { selected: 'gpt-5.4', served: 'gpt-5.4' },
  })
  const invalidPayloads = [
    { ...valid, extra: true },
    { ...valid, estimated: false },
    { ...valid, used: valid.used + 1 },
    { ...valid, promptBudget: PROMPT_BUDGET_TOKENS + 1 },
    { ...valid, compactAtTokens: 1000 },
    { ...valid, windowTokens: 128_000 },
    { ...valid, composerModel: { selected: null, served: null } },
    { ...valid, composerModel: { selected: 'gpt-5.4', served: null, extra: true } },
    { ...valid, segments: [...valid.segments].reverse() },
    { ...valid, segments: [{ key: 'conversation', tokens: 0 }], unmeasured: CONTEXT_SEGMENT_KEYS.filter(key => key !== 'conversation'), used: 0 },
    { ...valid, unmeasured: [...valid.unmeasured, valid.segments[0]!.key] },
    { ...valid, unmeasured: valid.unmeasured.slice(1) },
    { ...valid, unmeasured: [...valid.unmeasured.slice(0, -1), 'unknown'] },
    { ...valid, segments: [{ ...valid.segments[0]!, extra: true }, ...valid.segments.slice(1)] },
  ]
  for (const payload of invalidPayloads) {
    assert.equal(schema('agents.getIssueThreadContext').safeParse(payload).success, false)
    assert.equal(schema('agents.getThreadContextStats').safeParse({ usage: payload }).success, false)
  }
  assert.equal(schema('agents.getThreadContextStats').safeParse({ usage: valid, extra: true }).success, false)
  assert.equal(schema('agents.getThreadContextStats').safeParse({}).success, false)
})

test('thread summary, name, instructions, and compact output fixtures pass frozen schemas', () => {
  const usage = contextUsageFromCounts({
    ...threadCounts,
    composerModel: { selected: 'gpt-5.4', served: 'gpt-5.4' },
  })
  const totals = {
    credits: { microUsd: 2_000, unpricedReceipts: 1 },
    included: {
      microUsd: 500,
      unpricedReceipts: 2,
      bySource: {
        subscription: { microUsd: 300, unpricedReceipts: 1 },
        api_key: { microUsd: 200, unpricedReceipts: 1 },
      },
    },
    covered: { microUsd: 100, receipts: 1 },
    fundingUnknown: { microUsd: 0, receipts: 0 },
  }
  const e2bCompute = {
    provider: 'e2b' as const,
    pricingVersion: '2026-11-26',
    size: 'medium' as const,
    cpuCount: 2,
    memoryMB: 8192,
    hourlyMicroUsd: 120_000,
  }
  for (const summary of [
    null,
    {
      cost: totals,
      machine: { kind: 'cloud', size: 'standard-2', state: 'running', e2bCompute },
      repository: 'https://github.com/acme/mikka',
      branch: 'feat/parser',
      context: { ...usage, windowTokens: 200_000 },
    },
    {
      cost: null,
      machine: { kind: 'laptop', size: null, state: 'online' },
      repository: null,
      branch: null,
      context: { ...usage, windowTokens: null },
    },
    {
      cost: null,
      machine: null,
      repository: null,
      branch: null,
      context: { ...usage, windowTokens: null },
    },
  ]) {
    assert.equal(schema('agents.getThreadSummary').safeParse(summary).success, true)
  }
  assert.equal(schema('agents.getThreadName').safeParse('MIK-11 群聊建表').success, true)
  assert.equal(schema('agents.getThreadName').safeParse(null).success, true)
  assert.equal(schema('agents.getThreadInstructions').safeParse('# Full prompt').success, true)
  assert.equal(schema('agents.getThreadInstructions').safeParse('').success, true)
  assert.equal(schema('agents.compactThread').safeParse({ requested: true, runId: run, continued: false }).success, true)
  assert.equal(schema('agents.compactThread').safeParse({ requested: true, runId: run, continued: true }).success, true)
})

test('thread summary, name, instructions, and compact output schemas reject additive or malformed fields', () => {
  const task = { ascii: 6, other: 0 }
  const usage = contextUsageFromCounts({ ...emptyThread, prompt: task, task })
  const baseSummary = {
    cost: {
      credits: { microUsd: 0, unpricedReceipts: 0 },
      included: {
        microUsd: 0,
        unpricedReceipts: 0,
        bySource: {
          subscription: { microUsd: 0, unpricedReceipts: 0 },
          api_key: { microUsd: 0, unpricedReceipts: 0 },
        },
      },
      covered: { microUsd: 0, receipts: 0 },
      fundingUnknown: { microUsd: 0, receipts: 0 },
    },
    machine: { kind: 'cloud', size: 'standard-2', state: 'running' },
    repository: 'https://github.com/acme/mikka',
    branch: 'main',
    context: { ...usage, windowTokens: 200_000 },
  }
  for (const invalid of [
    { ...baseSummary, extra: true },
    { ...baseSummary, cost: { ...baseSummary.cost, extra: true } },
    {
      ...baseSummary,
      cost: {
        ...baseSummary.cost,
        included: {
          ...baseSummary.cost.included,
          microUsd: 99,
        },
      },
    },
    {
      ...baseSummary,
      machine: {
        kind: 'laptop',
        size: null,
        state: 'online',
        e2bCompute: {
          provider: 'e2b',
          pricingVersion: '2026-11-26',
          size: 'medium',
          cpuCount: 2,
          memoryMB: 8192,
          hourlyMicroUsd: 120_000,
        },
      },
    },
    { ...baseSummary, context: { ...usage, windowTokens: 0 } },
    { ...baseSummary, context: { ...usage, windowTokens: -1 } },
    { ...baseSummary, context: { ...usage, compactAtTokens: 10_000, windowTokens: 200_000 } },
  ]) {
    assert.equal(schema('agents.getThreadSummary').safeParse(invalid).success, false)
  }
  assert.equal(schema('agents.getThreadName').safeParse(42).success, false)
  assert.equal(schema('agents.getThreadInstructions').safeParse(null).success, false)
  assert.equal(schema('agents.compactThread').safeParse({ requested: false, runId: run, continued: false }).success, false)
  assert.equal(schema('agents.compactThread').safeParse({ requested: true, runId: 'not-a-uuid', continued: false }).success, false)
  assert.equal(schema('agents.compactThread').safeParse({ requested: true, runId: run, continued: false, extra: true }).success, false)
})

test('mega-wave account, auth, policy, and preference read schemas accept valid fixtures and refusals', () => {
  assert.equal(schema('account.getPasswordStatus').safeParse({ hasPassword: true }).success, true)
  assert.equal(schema('account.getPasswordStatus').safeParse({ error: 'authRequired', params: undefined }).success, true)
  assert.equal(schema('account.listSessions').safeParse({
    sessions: [{ id: 'sess_1', label: 'Chrome · macOS', client: 'Chrome', os: 'macOS', app: false, current: true, createdAt: stamp, lastActiveAt: stamp }],
  }).success, true)
  assert.equal(schema('passkeys.listPasskeys').safeParse({
    passkeys: [{ id: 'pk_1', name: 'MacBook', providerName: 'iCloud', deviceType: 'multiDevice', backedUp: true, transports: ['internal'], createdAt: stamp, aaguid: null }],
  }).success, true)
  assert.equal(schema('passkeys.listPasskeys').safeParse({ error: 'twoFactorRequired' }).success, true)
  assert.equal(schema('tokens.listAccessTokens').safeParse([{
    id: owner, name: 'CLI', hint: 'abcd', scopes: ['tasks:read', 'runs:read'], legacy: false,
    createdAt: stamp, expiresAt: null, lastUsedAt: stamp, rotatedAt: null, expired: false,
  }]).success, true)
  assert.equal(schema('preferences.getPreferences').safeParse({
    archiveIdleAfterDays: 30, proactive: true, pushDecide: true, pushReview: true, pushFinished: true, pushBriefing: true,
    organizationInvitationEmails: true, pushWhen: 'always', memoryEnabled: true, sendKey: 'enter', personalInstructions: '', dailySuggestions: true,
  }).success, true)
  assert.equal(schema('personal-policy.getSharePolicy').safeParse({ allowed: true, canEdit: false }).success, true)
  assert.equal(schema('personal-policy.getCreditShare').safeParse({ mine: false, canShare: true, sharers: ['Alex'], admin: true }).success, true)
  assert.equal(schema('personal-policy.getPaymentDesignation').safeParse({ mine: false, payerName: null, graceUntil: null, canDesignate: true, admin: true }).success, true)
  assert.equal(schema('billing.cardVerificationStatus').safeParse({
    status: 'verified', last4: '4242', allowance: 'granted', remainingAllowanceMicroUsd: 500_000, remainingAllowancePoints: 50,
  }).success, true)
  assert.equal(schema('app-policy.getAppPolicy').safeParse({
    apps: [{ app: 'gmail', access: 'allow' }], canEdit: true, connectedUnavailable: true,
  }).success, true)
  assert.equal(schema('thread-title-settings.getThreadTitleSettings').safeParse({
    workspace: { instructions: '', triggers: 'either' }, mine: { instructions: 'Short', triggers: null }, admin: true,
  }).success, true)
  assert.equal(schema('issue-prefix.getIssuePrefixState').safeParse({
    prefix: 'MIK', saved: 'MIK', suggested: 'ALE', teamKeys: ['ENG'],
  }).success, true)
})

test('mega-wave secrets, workspace, task, and thread-cost read schemas accept valid fixtures and refusals', () => {
  assert.equal(schema('workspace-secrets.getE2BKeyCapability').safeParse({
    canEdit: true, configured: true, byoEnabled: true, lastErrorCode: null, lastErrorAt: null,
  }).success, true)
  assert.equal(schema('workspace-secrets.listSecrets').safeParse({
    secrets: [{
      id: owner, name: 'OPENAI_API_KEY', kind: 'secret', scopeType: 'workspace', scopeRef: '', note: '',
      delivery: { mode: 'protected' }, updatedBy: 'Alex', updatedAt: stamp,
    }],
    role: 'admin',
  }).success, true)
  assert.equal(schema('workspace-secrets.listSecrets').safeParse({ error: 'secretPermissionDenied' }).success, true)
  assert.equal(schema('user-secrets.listMySecrets').safeParse({
    secrets: [{ id: owner, name: 'PERSONAL_KEY', kind: 'env', note: 'local', updatedAt: stamp }],
  }).success, true)
  assert.equal(schema('review-settings.getCodeReviewRepositories').safeParse({
    workspaceId: workspace,
    repositories: [{ repository: 'v2/github.com/acme/mikka', enabled: true, updatedAt: stamp }],
    availableRepositories: ['v2/github.com/acme/mikka'],
  }).success, true)
  assert.equal(schema('telegram.getTelegramIntegrationStatus').safeParse({
    configured: true, botUsername: 'mikkabot', connected: false, telegramUserName: null, linkedAt: null,
  }).success, true)
  assert.equal(schema('workspace-settings.getWorkspaceGeneral').safeParse({
    id: workspace, name: 'Acme', slug: 'acme', icon: null, taskPrefix: 'ACM', canEdit: true, canTransfer: true, personal: false,
  }).success, true)
  assert.equal(schema('issues.countAssignedWorkspaceTasks').safeParse({ count: 3 }).success, true)
  assert.equal(schema('task-list.countTaskListViews').safeParse({ forYou: 1, assigned: 2, created: 3, mentioned: 0, all: 5 }).success, true)
  assert.equal(schema('task-list.listUnreadTaskIds').safeParse([issue]).success, true)
  assert.equal(schema('list-views.listPullPins').safeParse(['github.com/acme/mikka/pull/42']).success, true)
  assert.equal(schema('team-relations.getIssueTeam').safeParse(workspace).success, true)
  assert.equal(schema('team-relations.getIssueTeam').safeParse(null).success, true)
  const totals = {
    credits: { microUsd: 100, unpricedReceipts: 0 },
    included: { microUsd: 0, unpricedReceipts: 0, bySource: { subscription: { microUsd: 0, unpricedReceipts: 0 }, api_key: { microUsd: 0, unpricedReceipts: 0 } } },
    covered: { microUsd: 0, receipts: 0 },
    fundingUnknown: { microUsd: 0, receipts: 0 },
  }
  assert.equal(schema('task-runs.readThreadCost').safeParse({ threadId: run, groupBy: 'thread', totals }).success, true)
  assert.equal(schema('task-runs.readThreadCost').safeParse({
    threadId: run, groupBy: 'model', totals,
    models: [{ model: 'gpt-5', calls: 1, inputTokens: 100, outputTokens: 50, bySource: { credits: { microUsd: 100, unpricedReceipts: 0 }, subscription: { microUsd: 0, unpricedReceipts: 0 }, api_key: { microUsd: 0, unpricedReceipts: 0 } }, covered: { microUsd: 0, receipts: 0 }, fundingUnknown: { microUsd: 0, receipts: 0 } }],
  }).success, true)
  assert.equal(schema('task-runs.readThreadCost').safeParse({
    threadId: run, groupBy: 'machine', totals,
    machines: [{
      provider: 'e2b', size: 'medium', vcpu: 2, ramGib: 8, pricingSource: 'e2b_provisioned_list', pricingVersion: '2026-11-26',
      catalogueListPrice: { version: '2026-11-26', effectiveFrom: stamp, effectiveUntil: null, minimumPrepaidSeconds: 300, basis: 'provisioned_hour', hourlyMicroUsd: 120_000 },
      billing: 'metered', seconds: 60.5, meteredMicroUsd: 2000, chargedMicroUsd: 2000, coveredMicroUsd: 0, fundingUnknownMicroUsd: 0, unpricedReceipts: 0,
    }],
  }).success, true)
  assert.equal(schema('task-runs.readThreadCost').safeParse({ error: 'runNotFound' }).success, true)
})

test('mega-wave frozen output schemas reject additive fields, bad bounds, and invalid invariants', () => {
  assert.equal(schema('account.getPasswordStatus').safeParse({ hasPassword: true, extra: 1 }).success, false)
  assert.equal(schema('account.listSessions').safeParse({ sessions: [], extra: true }).success, false)
  assert.equal(schema('passkeys.listPasskeys').safeParse({ error: 'unknownError' }).success, false)
  assert.equal(schema('tokens.listAccessTokens').safeParse([{ id: 'not-uuid', name: 'CLI', hint: 'abcd', scopes: [], legacy: false, createdAt: stamp, expiresAt: null, lastUsedAt: null, rotatedAt: null, expired: false }]).success, false)
  assert.equal(schema('preferences.getPreferences').safeParse({
    archiveIdleAfterDays: 30, proactive: true, pushDecide: true, pushReview: true, pushFinished: true, pushBriefing: true,
    organizationInvitationEmails: true, pushWhen: 'always', memoryEnabled: false, sendKey: 'enter', personalInstructions: '', dailySuggestions: true,
  }).success, false)
  assert.equal(schema('billing.cardVerificationStatus').safeParse({
    status: 'verified', last4: '42', allowance: 'granted', remainingAllowanceMicroUsd: 0, remainingAllowancePoints: 0,
  }).success, false)
  assert.equal(schema('app-policy.getAppPolicy').safeParse({
    apps: [{ app: 'INVALID-SLUG', access: 'allow' }], canEdit: true,
  }).success, false)
  assert.equal(schema('workspace-secrets.getE2BKeyCapability').safeParse({
    canEdit: true, configured: false, byoEnabled: false, lastErrorCode: 'made_up', lastErrorAt: null,
  }).success, false)
  assert.equal(schema('workspace-secrets.listSecrets').safeParse({ secrets: [], role: 'owner' }).success, false)
  assert.equal(schema('user-secrets.listMySecrets').safeParse({ secrets: [], extra: true }).success, false)
  assert.equal(schema('workspace-settings.getWorkspaceGeneral').safeParse({
    id: workspace, name: 'Acme', slug: 'acme', icon: null, taskPrefix: 'ACM', canEdit: true, canTransfer: true, personal: false, extra: true,
  }).success, false)
  assert.equal(schema('issues.countAssignedWorkspaceTasks').safeParse({ count: -1 }).success, false)
  assert.equal(schema('task-list.countTaskListViews').safeParse({ forYou: 1, assigned: 2, created: 3, mentioned: 0 }).success, false)
  assert.equal(schema('task-list.listUnreadTaskIds').safeParse(['not-a-uuid']).success, false)
  assert.equal(schema('list-views.listPullPins').safeParse(Array.from({ length: 201 }, (_, i) => `github.com/a/b/pull/${i + 1}`)).success, false)
  assert.equal(schema('team-relations.getIssueTeam').safeParse('not-a-uuid').success, false)
  assert.equal(schema('task-runs.readThreadCost').safeParse({
    threadId: run, groupBy: 'thread', models: [],
    totals: { credits: { microUsd: 0, unpricedReceipts: 0 }, included: { microUsd: 0, unpricedReceipts: 0, bySource: { subscription: { microUsd: 0, unpricedReceipts: 0 }, api_key: { microUsd: 0, unpricedReceipts: 0 } } }, covered: { microUsd: 0, receipts: 0 }, fundingUnknown: { microUsd: 0, receipts: 0 } },
  }).success, false)
})

test('wave 4 Bot read-only output fixtures pass frozen schemas and reject invariant or strictness violations', () => {
  const validBotInstructions = {
    botId: bot,
    workspaceId: workspace,
    name: 'Release Captain',
    instructions: 'Keep PRs small and focused.',
    charCount: 27,
    maxChars: 2000,
    archived: false,
    canEdit: true,
    source: 'bot',
  }
  assert.equal(schema('bots.getBotInstructions').safeParse(validBotInstructions).success, true)
  assert.equal(schema('bots.getBotInstructions').safeParse({
    ...validBotInstructions,
    instructions: '',
    charCount: 0,
    archived: true,
    canEdit: false,
    source: 'default',
  }).success, true)
  assert.equal(schema('bots.getBotInstructions').safeParse({ error: 'botNotFound', params: undefined }).success, true)
  assert.equal(schema('bots.getBotInstructions').safeParse({ error: 'workspaceAccessDenied' }).success, true)

  for (const invalid of [
    { ...validBotInstructions, extra: true },
    { ...validBotInstructions, charCount: 26 },
    { ...validBotInstructions, source: 'default' },
    { ...validBotInstructions, instructions: '', charCount: 0, source: 'bot' },
    { ...validBotInstructions, archived: true, canEdit: true },
    { ...validBotInstructions, instructions: 'a'.repeat(2001), charCount: 2001 },
    { error: 'unknownFailure' },
    { error: 'botNotFound', extra: true },
  ]) {
    assert.equal(schema('bots.getBotInstructions').safeParse(invalid).success, false)
  }

  const validBotSettings = {
    alias: 'release_bot-1',
    environmentId: capture,
    crewTarget: { kind: 'device', deviceId: owner, agentId: artifact },
    defaultAgent: 'codex',
    defaultProfileId: issue,
    runsOn: { kind: 'cloud', provider: 'cloudflare' },
    instructions: 'Always run contract checks.',
    effort: 'high',
  }
  assert.equal(schema('bots.getBotSettings').safeParse(validBotSettings).success, true)
  assert.equal(schema('bots.getBotSettings').safeParse({
    alias: null,
    environmentId: null,
    crewTarget: null,
    defaultAgent: null,
    defaultProfileId: null,
    runsOn: null,
    effort: null,
  }).success, true)
  assert.equal(schema('bots.getBotSettings').safeParse({ error: 'botNotFound', params: undefined }).success, true)

  for (const invalid of [
    { ...validBotSettings, extra: true },
    { ...validBotSettings, alias: 'ReleaseBot' },
    { ...validBotSettings, alias: ' release_bot ' },
    { ...validBotSettings, defaultAgent: 'cursor' },
    { ...validBotSettings, effort: 'ultra' },
    { ...validBotSettings, instructions: 'x'.repeat(2001) },
    { ...validBotSettings, runsOn: { kind: 'device', deviceId: owner, checkout: 'worktree', extra: true } },
    { error: 'unknownFailure' },
  ]) {
    assert.equal(schema('bots.getBotSettings').safeParse(invalid).success, false)
  }
})

test('wave 4 Environment read-only output fixtures pass frozen schemas and reject bounds or invariant violations', () => {
  const validTaskEnv = {
    issueId: issue,
    environmentId: capture,
    environment: { id: capture, name: 'Production', scope: 'workspace', mine: false },
  }
  assert.equal(schema('environments.listTaskEnvironments').safeParse({
    tasks: [
      validTaskEnv,
      { issueId: run, environmentId: null, environment: null },
      { issueId: bot, environmentId: capture, environment: null },
    ],
  }).success, true)
  assert.equal(schema('environments.listTaskEnvironments').safeParse({
    tasks: Array.from({ length: 200 }, () => validTaskEnv),
  }).success, true)
  assert.equal(schema('environments.listTaskEnvironments').safeParse({ error: 'workspaceAccessDenied', params: undefined }).success, true)

  for (const invalid of [
    { tasks: [validTaskEnv], extra: true },
    { tasks: Array.from({ length: 201 }, () => validTaskEnv) },
    { tasks: [{ ...validTaskEnv, environment: { id: artifact, name: 'Mismatch', scope: 'personal', mine: true } }] },
    { tasks: [{ ...validTaskEnv, environment: { ...validTaskEnv.environment, scope: 'team' } }] },
    { error: 'projectEnvironmentUnavailable' },
  ]) {
    assert.equal(schema('environments.listTaskEnvironments').safeParse(invalid).success, false)
  }

  const validSnapshot = {
    enabled: true,
    snapshot: {
      id: capture,
      revision: 3,
      templateKind: 'codex',
      state: 'ready',
      logTail: 'build ok',
      expiresAt: stamp,
    },
  }
  assert.equal(schema('environments.getSnapshot').safeParse(validSnapshot).success, true)
  assert.equal(schema('environments.getSnapshot').safeParse({ enabled: false, snapshot: null }).success, true)
  assert.equal(schema('environments.getSnapshot').safeParse({ enabled: true, snapshot: null }).success, true)
  assert.equal(schema('environments.getSnapshot').safeParse({ error: 'projectEnvironmentUnavailable', params: undefined }).success, true)

  for (const invalid of [
    { ...validSnapshot, extra: true },
    { enabled: false, snapshot: validSnapshot.snapshot },
    { enabled: true, snapshot: { ...validSnapshot.snapshot, revision: 0 } },
    { enabled: true, snapshot: { ...validSnapshot.snapshot, templateKind: 'cursor' } },
    { enabled: true, snapshot: { ...validSnapshot.snapshot, state: 'pending' } },
    { enabled: true, snapshot: { ...validSnapshot.snapshot, expiresAt: 'not-a-timestamp' } },
    { error: 'botNotFound' },
  ]) {
    assert.equal(schema('environments.getSnapshot').safeParse(invalid).success, false)
  }
})

test('wave 4 Thread read-only output fixtures pass frozen schemas and reject malformed payloads', () => {
  const validSummary = {
    threadId: run,
    cost: {
      credits: { microUsd: 250_000, unpricedReceipts: 0 },
      included: {
        microUsd: 150_000,
        unpricedReceipts: 1,
        bySource: {
          subscription: { microUsd: 100_000, unpricedReceipts: 1 },
          api_key: { microUsd: 50_000, unpricedReceipts: 0 },
        },
      },
      covered: { microUsd: 0, receipts: 0 },
      fundingUnknown: { microUsd: 0, receipts: 0 },
    },
    machine: { kind: 'cloud', size: 'standard-2', state: 'running' },
    repo: { key: 'v2/github.com/aspectly-labs/mikka', name: 'aspectly-labs/mikka' },
    branch: 'feat/rpc-freeze-wave4',
    context: { estimated: true, used: 12_345, max: 200_000, model: 'claude-sonnet-4-6' },
  }
  const tab = { threadId: '219d7424-b74a-4162-833b-09aa876fdb72', title: 'Open work' }
  assert.equal(schema('task-runs.readThreadTitles').safeParse([tab]).success, true)
  assert.equal(schema('task-runs.readThreadTitles').safeParse([{ ...tab, prompt: 'private' }]).success, false)
  assert.equal(schema('task-runs.readThreadTitles').safeParse(Array(101).fill(tab)).success, false)
  assert.equal(schema('task-runs.readThreadSummary').safeParse(validSummary).success, true)
  assert.equal(schema('task-runs.readThreadSummary').safeParse({
    ...validSummary,
    machine: null,
    repo: null,
    branch: null,
    context: { estimated: true, used: 0, max: null, model: null },
  }).success, true)
  assert.equal(schema('task-runs.readThreadSummary').safeParse({ error: 'runNotFound' }).success, true)

  for (const invalid of [
    { ...validSummary, extra: true },
    { ...validSummary, cost: { ...validSummary.cost, included: { ...validSummary.cost.included, microUsd: 999 } } },
    { ...validSummary, machine: { kind: 'cloud', size: 'xlarge', state: 'running' } },
    { ...validSummary, context: { ...validSummary.context, estimated: false } },
    { ...validSummary, context: { ...validSummary.context, max: 0 } },
    { error: 'workspaceAccessDenied' },
  ]) {
    assert.equal(schema('task-runs.readThreadSummary').safeParse(invalid).success, false)
  }

  const validMetrics = {
    at: stamp,
    cpuCount: 4,
    cpuUsedPct: 37.5,
    memUsed: 512_000_000,
    memTotal: 4_096_000_000,
    diskUsed: 1_024_000_000,
    diskTotal: 20_480_000_000,
  }
  assert.equal(schema('task-runs.readThreadMachineMetrics').safeParse(validMetrics).success, true)
  assert.equal(schema('task-runs.readThreadMachineMetrics').safeParse(null).success, true)

  for (const invalid of [
    { ...validMetrics, extra: true },
    { ...validMetrics, cpuUsedPct: -1 },
    { ...validMetrics, memUsed: Number.NaN },
    { ...validMetrics, at: '2026-12-06' },
    { error: 'runNotFound' },
  ]) {
    assert.equal(schema('task-runs.readThreadMachineMetrics').safeParse(invalid).success, false)
  }
})

test('personal token requests preserve a restricted scope set and reject invalid choices before dispatch', () => {
  const create = desktopActionSchemas['tokens.createAccessToken']
  const existing = { name: 'Export', expiresAt: stamp }
  for (const input of [existing, { ...existing, scopes: ['tasks:read'] }]) {
    assert.deepEqual(create.parse([input, workspace]), [input, workspace])
  }
  for (const scopes of [[], ['legacy:full'], ['unknown'], ['runs:read', 'runs:read'], null]) {
    assert.equal(create.safeParse([{ ...existing, scopes }, workspace]).success, false)
  }
})

test('wave 4 read-only RPC input schemas enforce strict arguments and bounds', () => {
  assert.equal(desktopActionSchemas['bots.getBotInstructions'].safeParse([bot]).success, true)
  assert.equal(desktopActionSchemas['bots.getBotInstructions'].safeParse([bot, workspace]).success, true)
  assert.equal(desktopActionSchemas['bots.getBotInstructions'].safeParse(['not-a-uuid']).success, false)
  assert.equal(desktopActionSchemas['bots.getBotInstructions'].safeParse([bot, workspace, 'extra']).success, false)

  assert.equal(desktopActionSchemas['bots.getBotSettings'].safeParse([bot]).success, true)
  assert.equal(desktopActionSchemas['bots.getBotSettings'].safeParse([bot, workspace]).success, true)
  assert.equal(desktopActionSchemas['bots.getBotSettings'].safeParse([bot, 'not-a-uuid']).success, false)

  assert.equal(desktopActionSchemas['environments.listTaskEnvironments'].safeParse([{ workspaceId: workspace, issueIds: [issue] }]).success, true)
  assert.equal(desktopActionSchemas['environments.listTaskEnvironments'].safeParse([{ workspaceId: workspace, issueIds: [] }]).success, false)
  assert.equal(desktopActionSchemas['environments.listTaskEnvironments'].safeParse([{ workspaceId: workspace, issueIds: Array.from({ length: 201 }, () => issue) }]).success, false)
  assert.equal(desktopActionSchemas['environments.listTaskEnvironments'].safeParse([{ workspaceId: workspace, issueIds: [issue], extra: true }]).success, false)

  assert.equal(desktopActionSchemas['environments.getSnapshot'].safeParse([{ workspaceId: workspace, environmentId: capture, templateKind: 'claude' }]).success, true)
  assert.equal(desktopActionSchemas['environments.getSnapshot'].safeParse([{ workspaceId: workspace, environmentId: capture, templateKind: 'codex', provider: 'cloudflare' }]).success, true)
  assert.equal(desktopActionSchemas['environments.getSnapshot'].safeParse([{ workspaceId: workspace, environmentId: capture, templateKind: 'cursor' }]).success, false)
  assert.equal(desktopActionSchemas['environments.getSnapshot'].safeParse([{ workspaceId: workspace, environmentId: capture, templateKind: 'claude', extra: true }]).success, false)

  assert.equal(desktopActionSchemas['task-runs.readThreadSummary'].safeParse([run]).success, true)
  assert.equal(desktopActionSchemas['task-runs.readThreadSummary'].safeParse([run, 'extra']).success, false)

  assert.equal(desktopActionSchemas['task-runs.readThreadMachineMetrics'].safeParse([run]).success, true)
  assert.equal(desktopActionSchemas['task-runs.readThreadMachineMetrics'].safeParse(['not-a-uuid']).success, false)
})

test('preferences timezone RPC output schemas accept real runAction failures (including own params: undefined) and valid settings', async () => {
  const { ActionFailureError, runAction } = await import('@/lib/action-error')
  const invalidTz = await runAction(async () => { throw new ActionFailureError('timeZoneInvalid') })
  const authDenied = await runAction(async () => { throw new ActionFailureError('authRequired') })
  const okSetting = await runAction(async () => ({
    timeZone: 'Asia/Shanghai',
    source: 'manual' as const,
    detected: 'UTC',
  }))

  assert.equal(schema('preferences.setTimeZone').safeParse(invalidTz).success, true)
  assert.equal(schema('preferences.setTimeZone').safeParse(authDenied).success, true)
  assert.equal(schema('preferences.setTimeZone').safeParse(okSetting).success, true)
  assert.equal(schema('preferences.getTimeZoneSetting').safeParse(authDenied).success, true)
  assert.equal(schema('preferences.getTimeZoneSetting').safeParse(okSetting).success, true)
  assert.equal(schema('preferences.setTimeZone').safeParse({ error: 'timeZoneInvalid', extra: true }).success, false)
  assert.equal(schema('preferences.setTimeZone').safeParse({ error: 'unknownCode', params: undefined }).success, false)
})
