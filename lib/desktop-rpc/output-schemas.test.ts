import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopActionOutputSchemas } from './output-schemas'

const owner = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0001'
const workspace = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0002'
const artifact = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0003'
const run = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0004'
const issue = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0005'
const bot = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0006'
const capture = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0007'
const stamp = '2026-12-05T23:00:00.000Z'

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
