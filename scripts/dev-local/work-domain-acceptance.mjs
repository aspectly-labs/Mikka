// Item 11 extension: real session/RPC mutations, with read-only database proofs.
// Repository/environment configuration never dispatches a model or a machine.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { decode, encode, DESKTOP_RPC_VERSION } from '../../lib/desktop-rpc/wire.ts'

export async function verifyWorkDomain({ accounts, pool, rpc, switchTo, a, b, taskA, taskB, peerTask, personalTask, progress, signal, runId }) {
  const marker = `domain-${runId.slice(0, 12)}`
  const workspaceId = a.workspaceId
  const taskIds = [taskA.id, taskB.id, peerTask.id, personalTask.id]
  const query = async (text, values = []) => (await pool.query(text, values)).rows
  const copy = await Promise.all(['en', 'zh-CN'].map(async locale => JSON.parse(await readFile(new URL(`../../messages/${locale}.json`, import.meta.url), 'utf8')).Errors))
  const evidence = text => progress('item11-workspace-governance', 'evidence', `Work domain: ${text}`)

  // Some actions return an ActionResult; others throw before their action body.
  // A malformed request, unknown RPC, session failure or 5xx is never accepted
  // as a successful permission/lifecycle refusal. Do not print response bodies.
  const denied = async (account, action, args, codes) => {
    signal.throwIfAborted()
    const response = await account.request('/api/rpc', { method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-mikka-rpc': '1' },
      body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action, args: encode(args) }),
    })
    const envelope = await response.json()
    assert.equal(envelope.version, DESKTOP_RPC_VERSION, `domain refusal protocol: ${action}`)
    if (response.status !== 200) {
      assert.ok([400, 403, 404].includes(response.status), `domain refusal HTTP status: ${action}`)
      assert.equal(envelope.ok, false, `domain refusal envelope: ${action}`)
      assert.ok(codes.includes(envelope.error?.code), `domain refusal code: ${action}`)
      return
    }
    assert.equal(envelope.ok, true, `domain refusal transport: ${action}`)
    const value = decode(envelope.result)
    assert.ok(value && typeof value.error === 'string', `domain action must refuse: ${action}`)
    assert.notEqual(value.ok, true, `domain refused action cannot report success: ${action}`)
    const expected = new Set(codes.flatMap(code => [code, ...copy.map(messages => messages[code]).filter(Boolean)]))
    assert.ok(expected.has(value.code ?? value.error), `domain refusal action code: ${action}`)
  }
  const successful = async (account, action, ...args) => {
    const value = await rpc(account, action, ...args)
    assert.ok(value && !value.error, `domain action failed: ${action}: ${value?.error ?? 'no result'}`)
    return value
  }
  const teamResult = async (account, action, input) => {
    const value = await successful(account, action, input)
    assert.equal(value.ok, true, `domain team action failed: ${action}`)
    return value.data
  }
  const task = async (account, id) => {
    const result = await successful(account, 'issues.getIssue', id)
    assert.equal(result.issue?.id, id)
    assert.equal(typeof result.issue.issuedIdentifier, 'string')
    assert.ok(result.issue.issuedIdentifier.length > 0)
    assert.equal(result.issue.identifier, result.issue.issuedIdentifier)
    return result.issue
  }
  const identities = () => query('SELECT id,"workspaceId","issuedIdentifier",scope,status FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id', [taskIds])
  const factoryHistory = () => query(`SELECT t.id,t."issueId",t."workspaceId",t.stage,t.status,t.revision,
    (SELECT count(*)::int FROM factory_events e WHERE e."taskId"=t.id) AS events,
    (SELECT count(*)::int FROM factory_attempts a WHERE a."taskId"=t.id) AS attempts
    FROM factory_tasks t WHERE t."issueId"=ANY($1::uuid[]) ORDER BY t.id`, [taskIds])
  const noRuns = async () => {
    const [result] = await query('SELECT count(*)::int AS count FROM agent_runs WHERE "issueId"=ANY($1::uuid[])', [taskIds])
    assert.equal(result.count, 0, 'domain configuration acceptance must not dispatch a Run')
  }
  await accounts.assertActive()
  await switchTo(accounts.owner, workspaceId)
  await switchTo(accounts.peer, workspaceId)
  await task(accounts.owner, taskA.id)
  await task(accounts.peer, peerTask.id)
  const originalIdentities = await identities(), originalFactory = await factoryHistory()
  assert.equal(originalIdentities.length, 4)
  assert.ok(originalIdentities.every(row => typeof row.issuedIdentifier === 'string' && row.issuedIdentifier.length > 0))
  assert.notEqual(originalIdentities.find(row => row.id === taskA.id).issuedIdentifier, originalIdentities.find(row => row.id === peerTask.id).issuedIdentifier)
  await noRuns()

  // Legacy Project mutation/lifecycle RPCs are retired (ADR 2026-12-06-1325);
  // only the frozen read-only `projects.listWorkspaceProjects` remains bound.
  for (const account of [accounts.owner, accounts.peer]) {
    const listedProjects = await rpc(account, 'projects.listWorkspaceProjects', workspaceId)
    assert.ok(Array.isArray(listedProjects))
  }
  await denied(accounts.peer, 'projects.listWorkspaceProjects', [b.workspaceId], ['workspaceAccessDenied'])
  for (const retiredAction of [
    'projects.listProjects', 'projects.saveProject', 'projects.updateProjectProperties',
    'projects.moveIssueToProject', 'projects.listProjectEvents', 'projects.getProjectLifecycleImpact',
    'projects.archiveProject', 'projects.restoreProject', 'projects.deleteProject', 'projects.setProjectIssues',
  ]) {
    await denied(accounts.owner, retiredAction, [], ['desktop_rpc_action_unknown'])
  }
  await denied(accounts.peer, 'project-resources.listProjectResources', [b.workspaceId], ['workspaceAccessDenied'])
  await evidence('retired legacy Project RPCs return desktop_rpc_action_unknown; frozen projects.listWorkspaceProjects and project-resources enforce Workspace membership')

  const resourceRead = () => rpc(accounts.owner, 'project-resources.listProjectResources', workspaceId)
  const initialResources = await resourceRead()
  assert.deepEqual(initialResources.repositories, [])
  assert.deepEqual(initialResources.environmentBindings, [])
  assert.equal(initialResources.policy.mode, 'inherit')
  // The Project -> repository -> environment bindings are retired (decision 2026-11-26-0110 rule 5).
  const retiredProjectId = randomUUID()
  const emptyResources = { workspaceId, projectId: retiredProjectId, revision: 1, repositories: [], environmentIds: [], defaultEnvironmentId: null }
  await denied(accounts.owner, 'project-resources.saveProjectResources', [emptyResources], ['desktop_rpc_action_unknown'])
  await denied(accounts.owner, 'project-resources.setProjectDefaultEnvironment', [{ workspaceId, projectId: retiredProjectId, revision: 1, environmentId: null }], ['desktop_rpc_action_unknown'])
  const retiredRepoWrite = await accounts.owner.request(`/api/workspaces/${workspaceId}/projects/${retiredProjectId}/repos`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repos: [] }),
  })
  assert.equal(retiredRepoWrite.status, 404, 'the old Project repository writer is not routed')
  const repoA = `v2/github.com/mikka-acceptance/${marker}-a`, repoB = `v2/github.com/mikka-acceptance/${marker}-b`
  const config = { runtime: 'any', harness: 'any', variables: { DOMAIN_ACCEPTANCE: 'configured' }, secretIds: [], repositoryKeys: [repoA] }
  const repositories = [{ key: repoA, clone: 'start', baseBranch: 'main', primary: true }, { key: repoB, clone: 'demand', baseBranch: 'develop', primary: false }]
  const environment = await successful(accounts.owner, 'project-resources.saveEnvironment', { workspaceId, name: `${marker} default`, configuration: config, repositories })
  await denied(accounts.peer, 'project-resources.saveEnvironment', [{ workspaceId, name: `${marker} unauthorized`, configuration: {} }], ['workspaceAccessDenied'])
  const personal = await successful(accounts.peer, 'project-resources.saveEnvironment', { workspaceId, name: `${marker} mine`, scope: 'personal', configuration: {} })
  const listed = account => rpc(account, 'environments.listEnvironments', workspaceId)
  assert.ok(!(await listed(accounts.owner)).environments.some(row => row.id === personal.id), 'a personal environment is hidden from administrators')
  assert.equal((await listed(accounts.peer)).environments.find(row => row.id === personal.id)?.scope, 'personal')
  await successful(accounts.peer, 'project-resources.shareEnvironment', { workspaceId, environmentId: personal.id })
  assert.equal((await listed(accounts.owner)).environments.find(row => row.id === personal.id)?.scope, 'workspace')
  await successful(accounts.owner, 'project-resources.unshareEnvironment', { workspaceId, environmentId: personal.id })
  assert.ok(!(await listed(accounts.owner)).environments.some(row => row.id === personal.id), 'taken back to its owner')
  await switchTo(accounts.owner, b.workspaceId)
  const foreignEnvironment = await successful(accounts.owner, 'project-resources.saveEnvironment', { workspaceId: b.workspaceId, name: `${marker} foreign`, configuration: {} })
  await switchTo(accounts.owner, workspaceId)
  const taskRevision = async id => (await task(accounts.owner, id)).revision
  await denied(accounts.owner, 'environments.setTaskEnvironment', [{ workspaceId, issueId: taskA.id, revision: await taskRevision(taskA.id), environmentId: foreignEnvironment.id }], ['projectEnvironmentUnavailable'])
  await denied(accounts.owner, 'environments.setTaskEnvironment', [{ workspaceId, issueId: taskA.id, revision: await taskRevision(taskA.id), environmentId: personal.id }], ['projectEnvironmentUnavailable'])
  await successful(accounts.owner, 'environments.setTaskEnvironment', { workspaceId, issueId: taskA.id, revision: await taskRevision(taskA.id), environmentId: environment.id })
  assert.equal((await task(accounts.peer, taskA.id)).environmentId, environment.id)
  const restricted = await successful(accounts.owner, 'project-resources.saveWorkspaceRepositoryPolicy', { workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [repoA] })
  assert.equal(restricted.revision, 1)
  assert.deepEqual((await resourceRead()).policy.repositoryKeys, [repoA], 'Workspace policy remains independent from environments')
  await denied(accounts.peer, 'project-resources.saveWorkspaceRepositoryPolicy', [{ workspaceId, revision: 1, mode: 'inherit', repositoryKeys: [] }], ['workspaceAccessDenied'])
  await successful(accounts.owner, 'project-resources.saveWorkspaceRepositoryPolicy', { workspaceId, revision: 1, mode: 'inherit', repositoryKeys: [] })
  await noRuns()
  await evidence('environments hold start and on-demand repositories through real RPC; a member\'s personal environment is hidden until shared; a task\'s 环境 refuses foreign and other people\'s personal environments; Project bindings are retired; no execution requested')

  const suffix = runId.replace(/[^a-z0-9]/gi, '').slice(0, 7).toUpperCase()
  let team = await teamResult(accounts.owner, 'teams.saveTeam', { workspaceId, name: `${marker} grouping`, identifier: `D${suffix}`, description: '' })
  await teamResult(accounts.owner, 'team-relations.setIssueTeam', { issueId: taskA.id, teamId: team.id, expectedTeamId: null })
  await denied(accounts.peer, 'teams.archiveTeam', [team.id], ['workspaceAccessDenied'])
  const impact = await successful(accounts.owner, 'teams.getTeamLifecycleImpact', team.id)
  assert.equal(impact.tasks, 1); assert.equal(impact.projects, 0); assert.equal(impact.canDelete, false)
  const archivedTeam = await successful(accounts.owner, 'teams.archiveTeam', team.id)
  assert.ok(archivedTeam.archivedAt)
  assert.ok(!(await rpc(accounts.owner, 'teams.listTeams')).some(row => row.id === team.id))
  assert.ok((await rpc(accounts.owner, 'teams.loadTeamDirectory', workspaceId)).teams.find(row => row.id === team.id)?.archivedAt)
  await denied(accounts.owner, 'team-relations.setIssueTeam', [{ issueId: peerTask.id, teamId: team.id, expectedTeamId: null }], ['teamArchived'])
  assert.deepEqual(await identities(), originalIdentities)
  assert.equal((await successful(accounts.owner, 'teams.restoreTeam', team.id)).archivedAt, null)
  await teamResult(accounts.owner, 'team-relations.setIssueTeam', { issueId: peerTask.id, teamId: team.id, expectedTeamId: null })
  team = await teamResult(accounts.owner, 'teams.saveTeam', { id: team.id, workspaceId, name: `${marker} renamed grouping`, identifier: `E${suffix}`, description: '' })
  assert.deepEqual(await identities(), originalIdentities)
  const aliases = await query('SELECT "issueId",identifier FROM mikka_task_identifier_aliases WHERE "issueId"=ANY($1::uuid[]) AND "workspaceId"=$2 ORDER BY "issueId",identifier', [[taskA.id, peerTask.id], workspaceId])
  assert.ok(aliases.length >= 2, 'published Team identifiers must have durable history')
  const removed = await successful(accounts.owner, 'teams.removeTeamGrouping', team.id, team.name)
  assert.equal(removed.removed?.teamId, team.id)
  assert.equal(removed.removed.tasks, 2); assert.equal(removed.removed.projects, 0)
  for (const issue of [taskA, peerTask]) {
    assert.equal(await rpc(accounts.owner, 'team-relations.getIssueTeam', issue.id), null)
  }
  assert.deepEqual(await identities(), originalIdentities)
  assert.deepEqual(await query('SELECT "issueId",identifier FROM mikka_task_identifier_aliases WHERE "issueId"=ANY($1::uuid[]) AND "workspaceId"=$2 ORDER BY "issueId",identifier', [[taskA.id, peerTask.id], workspaceId]), aliases)
  const teamJournal = await rpc(accounts.owner, 'teams.getTeamLifecycleAudit', workspaceId, team.id)
  assert.ok(Array.isArray(teamJournal))
  for (const action of ['archived', 'restored', 'grouping_removed']) assert.ok(teamJournal.some(event => event.action === action))
  await evidence('Team archive blocks new grouping, restore allows it, rename preserves issued Task IDs, and explicit grouping removal retains Tasks, identifier aliases and lifecycle audit')

  for (const [account, issue] of [[accounts.owner, taskA], [accounts.peer, peerTask]]) {
    const view = await rpc(account, 'task-domain.getTaskPresentation', issue.id)
    const cards = await rpc(account, 'task-domain.getTaskPresentations', { workspaceId, issueIds: [issue.id], includeInboxReason: true })
    assert.deepEqual(cards.items[issue.id], { ...view, inboxReason: 'needsReply' })
    assert.deepEqual(view, { version: 1, primaryStatus: 'todo', factoryStage: 'triage', runStatus: null, needsAction: 'question', blockedReason: null, completion: null,
      state: 'waiting', reason: 'needs_input', blockedBy: null, group: 'pending', workStatus: 'needs_you' })
  }
  const sharedView = await rpc(accounts.peer, 'task-domain.getTaskPresentation', taskA.id)
  assert.equal(sharedView.primaryStatus, 'todo')
  assert.equal(sharedView.factoryStage, null, 'shared Task access cannot reveal another owner’s Factory execution')
  assert.equal(sharedView.runStatus, null)
  assert.equal(sharedView.completion, null)
  assert.deepEqual([sharedView.state, sharedView.reason, sharedView.blockedBy, sharedView.group], ['todo', null, null, 'todo'])
  await denied(accounts.peer, 'task-domain.getTaskPresentation', [taskB.id], ['issueNotFound', 'workspaceAccessDenied'])
  const visible = new Set([taskA.id, peerTask.id])
  const wanted = [...visible, taskB.id, personalTask.id, randomUUID(), taskA.id]
  for (const account of [accounts.owner, accounts.peer]) {
    const batch = await rpc(account, 'task-domain.getTaskPresentations', { workspaceId, issueIds: wanted })
    assert.equal(batch.version, 1)
    assert.equal(batch.workspaceId, workspaceId)
    assert.deepEqual(new Set(Object.keys(batch.items)), visible, 'batch omits foreign, personal, missing and duplicate Task IDs')
    for (const id of visible) {
      assert.deepEqual(batch.items[id], await rpc(account, 'task-domain.getTaskPresentation', id), 'batch and detail use the same authorized projection')
    }
    assert.deepEqual(await rpc(account, 'task-domain.getTaskPresentations', { workspaceId, issueIds: [] }), { version: 1, workspaceId, items: {} })
  }
  await denied(accounts.peer, 'task-domain.getTaskPresentations', [{ workspaceId: b.workspaceId, issueIds: [taskB.id] }], ['workspaceAccessDenied'])
  await denied(accounts.peer, 'task-domain.getTaskPresentations', [{ workspaceId: b.workspaceId, issueIds: [] }], ['workspaceAccessDenied'])
  const maximumBatch = [...visible, ...Array.from({ length: 198 }, () => randomUUID())]
  const maximum = await rpc(accounts.peer, 'task-domain.getTaskPresentations', { workspaceId, issueIds: maximumBatch })
  assert.deepEqual(new Set(Object.keys(maximum.items)), visible)
  for (const input of [
    { workspaceId, issueIds: [...maximumBatch, randomUUID()] },
    { workspaceId, issueIds: [taskA.id], userId: accounts.owner.userId },
    { workspaceId, issueIds: ['invalid'] },
  ]) await denied(accounts.peer, 'task-domain.getTaskPresentations', [input], ['desktop_rpc_request_invalid'])

  const membership = async status => {
    const changed = await rpc(accounts.owner, 'workspace.updateWorkspaceMember', {
      workspaceId, userId: accounts.peer.userId, role: 'member', status,
    })
    assert.equal(changed.ok, true, 'presentation membership change must use the ordinary administrator action')
  }
  await membership('suspended')
  try {
    for (const issueIds of [[taskA.id, peerTask.id], []]) {
      await denied(accounts.peer, 'task-domain.getTaskPresentations', [{ workspaceId, issueIds }], ['workspaceAccessDenied'])
    }
  } finally {
    await membership('active')
    await switchTo(accounts.peer, workspaceId)
  }
  const restored = await rpc(accounts.peer, 'task-domain.getTaskPresentations', { workspaceId, issueIds: [...visible] })
  assert.deepEqual(new Set(Object.keys(restored.items)), visible)
  assert.deepEqual(await factoryHistory(), originalFactory, 'Project and Team lifecycle must preserve Factory history')
  assert.deepEqual(await identities(), originalIdentities)
  await noRuns()
  await evidence('task-domain detail and one batch report the same business/Factory/Run state; batches omit foreign/missing Tasks and duplicate IDs, empty batches still enforce membership, and Shared Task access cannot reveal another owner’s Factory; all original history remains unchanged')
  await evidence('The desktop RPC accepts 200 IDs and rejects 201 IDs, forged authority and malformed IDs. Suspension denies both empty and populated batches. Reactivation restores access without creating Runs.')
}
