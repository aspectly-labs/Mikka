// Real PostgreSQL and actual API handlers. Only the external cookie-session adapter
// is supplied by the fixture; PAT verification, ACLs, budgets, audit and ledgers are real.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { dbUrl, seedAgent, seedIssue, seedProject, seedRun, seedWorkRun, seedTeam, seedUser, seedWorkspace } from './support/workspace-admin-db'
import type { BillingManagementView } from '../lib/billing/management-contract'
import type { OveragePolicyView } from '../lib/billing/contract'

let actor: string | null = null
mock.module('@/lib/auth', { namedExports: { auth: { api: { getSession: async (options: { query?: { disableCookieCache?: boolean } }) => {
  assert.equal(options.query?.disableCookieCache, true)
  return actor ? { user: { id: actor, name: actor, email: `${actor}@example.invalid` }, session: { id: 'billing-http-fixture' } } : null
} } } } })

test('billing management HTTP preserves independent tenants, owners and immutable receipts', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const priorEdition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'cloud'
  const [{ pool }, { workspacePool }, workspace, organization, { withBillingAuthority }, { createLegacyPersonalAccessToken }] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'), import('../app/api/workspaces/[workspaceId]/billing/route'),
    import('../app/api/organizations/[organizationId]/billing/route'), import('../lib/billing/authority'), import('../lib/tokens/store'),
  ])
  // Proves no nested pool checkout is hidden in a read or financial authority lease.
  pool.options.max = 1; workspacePool.options.max = 1
  const owner = await seedUser(pool, 'billing-ui-owner'), member = await seedUser(pool, 'billing-ui-member')
  const admin = await seedUser(pool, 'billing-ui-admin'), outsider = await seedUser(pool, 'billing-ui-outsider')
  const first = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }, { userId: admin, role: 'admin' }])
  const second = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const foreign = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const organizationId = randomUUID(), otherOrganizationId = randomUUID()
  await pool.query('insert into mikka_organizations(id,name,"createdBy") values($1,\'Organization billing\',$3),($2,\'Foreign organization\',$4)', [organizationId, otherOrganizationId, owner, outsider])
  await pool.query(`insert into mikka_organization_members("organizationId","userId",role,name,email) values
    ($1,$2,'owner','Owner','owner@example.invalid'),($1,$3,'admin','Admin','admin@example.invalid'),($1,$4,'member','Member','member@example.invalid'),
    ($5,$6,'owner','Outsider','outsider@example.invalid')`, [organizationId, owner, admin, member, otherOrganizationId, outsider])
  await pool.query('insert into mikka_organization_workspaces("organizationId","workspaceId") values($1,$2),($1,$3),($4,$5)', [organizationId, first.id, second.id, otherOrganizationId, foreign.id])
  const ids = [first.id, second.id, foreign.id]
  const request = (kind: 'workspace' | 'organization', id: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, query = '') => new Request(
    `https://mikka.test/api/${kind === 'workspace' ? 'workspaces' : 'organizations'}/${id}/billing${query}`,
    { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const get = (id = first.id, headers?: Record<string, string>, query = '') => workspace.GET(request('workspace', id, 'GET', undefined, headers, query), { params: Promise.resolve({ workspaceId: id }) })
  const post = (body: unknown, id = first.id, headers?: Record<string, string>) => workspace.POST(request('workspace', id, 'POST', body, headers), { params: Promise.resolve({ workspaceId: id }) })
  const orgGet = (id = organizationId, headers?: Record<string, string>, query = '') => organization.GET(request('organization', id, 'GET', undefined, headers, query), { params: Promise.resolve({ organizationId: id }) })
  const orgPost = (body: unknown) => organization.POST(request('organization', organizationId, 'POST', body), { params: Promise.resolve({ organizationId }) })
  t.after(async () => {
    actor = null
    if (priorEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = priorEdition
    // These identifiers belong only to this isolated fixture. No provider resource is created.
    await pool.query('delete from mikka_organization_billing_accounts where "organizationId"=$1', [organizationId])
    await pool.query('delete from resource_access_policies where kind=\'project\' and "workspaceId"=any($1::uuid[])', [ids])
    await pool.query('delete from workspace_projects where "workspaceId"=any($1::uuid[])', [ids])
    await pool.query('delete from agent_runs where "workspaceId"=any($1::uuid[])', [ids])
    await pool.query('delete from agents where "userId"=any($1::text[])', [[owner, member, admin, outsider]])
    for (const table of ['hosted_usage', 'billing_resource_budgets', 'workspace_credit_grants', 'workspace_credit_shares', 'workspace_billing', 'personal_access_tokens'])
      await pool.query(`delete from ${table} where "workspaceId"=any($1::uuid[])`, [ids])
    await pool.query('delete from mikka_organizations where id=any($1::uuid[])', [[organizationId, otherOrganizationId]])
    await pool.query('delete from mikka_workspaces where id=any($1::uuid[])', [ids])
    await pool.query('delete from "user" where id=any($1::text[])', [[owner, member, admin, outsider]])
    await Promise.all([pool.end(), workspacePool.end()])
  })

  await t.test('fresh session, membership, Organization role and request origins gate actual handlers', async () => {
    assert.equal((await get()).status, 401)
    actor = member; assert.equal((await get()).status, 403); assert.equal((await orgGet()).status, 403)
    actor = outsider; assert.equal((await get()).status, 403); assert.equal((await orgGet()).status, 403)
    actor = owner
    const response = await get(), data = await response.json() as BillingManagementView
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(data.organizations.map(row => row.id), [organizationId])
    assert.equal((await orgGet(otherOrganizationId)).status, 403)
    assert.equal((await post({ action: 'account', workspaceId: first.id }, first.id, { origin: 'https://untrusted.example' })).status, 403)
    assert.equal((await get(first.id, {}, `?budgetWorkspace=${foreign.id}`)).status, 403)
    assert.equal((await post({ action: 'account', workspaceId: foreign.id })).status, 403)
    const malformed = new Request(`https://mikka.test/api/workspaces/${first.id}/billing`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
    assert.equal((await workspace.POST(malformed, { params: Promise.resolve({ workspaceId: first.id }) })).status, 400)
  })

  await t.test('only the Organization owner designates an attached account; admins without Workspace authority only read metadata', async () => {
    actor = admin
    assert.equal((await orgPost({ action: 'account', workspaceId: first.id })).status, 403)
    actor = owner
    await pool.query(`insert into workspace_credit_grants(id,"workspaceId",bucket,points,reason,"externalId") values($1,$2,'purchased',1000,'purchase',$3)`, [randomUUID(), first.id, `billing-ui:${randomUUID()}`])
    assert.equal((await orgPost({ action: 'account', workspaceId: second.id })).status, 200)
    const balanceBefore = (await pool.query('select id,points,"workspaceId" from workspace_credit_grants where "workspaceId"=$1', [first.id])).rows
    actor = admin
    const view = await (await orgGet()).json() as BillingManagementView
    assert.equal(view.account?.workspaceId, second.id); assert.equal(view.canManagePayments, false); assert.equal(view.canManageRecharge, false)
    assert.equal(view.organization?.canDesignate, false)
    assert.equal((await orgPost({ action: 'checkout', accountWorkspaceId: second.id })).status, 403)
    assert.equal((await orgPost({ action: 'budget', workspaceId: second.id, budget: { scope: 'workspace', scopeId: second.id, period: 'month', limitPoints: 10 } })).status, 403)
    actor = owner
    assert.equal((await orgPost({ action: 'account', workspaceId: first.id })).status, 200)
    assert.deepEqual((await pool.query('select id,points,"workspaceId" from workspace_credit_grants where "workspaceId"=$1', [first.id])).rows, balanceBefore)
    const child = await (await get(second.id)).json() as BillingManagementView
    assert.equal(child.account?.workspaceId, second.id); assert.equal(child.platformAccountWorkspaceId, first.id); assert.equal(child.canPurchasePlatform, false)
    assert.equal((await post({ action: 'topup', amount: 10, locale: 'en', accountWorkspaceId: second.id }, second.id)).status, 409)
    assert.equal((await orgPost({ action: 'recharge', accountWorkspaceId: second.id, policy: {} })).status, 409)
  })

  await t.test('budget Project labels require finance and Project read access in the exact selected Workspace', async () => {
    const firstTeam = await seedTeam(pool, first.id, owner)
    const secondTeam = await seedTeam(pool, second.id, owner)
    const readable = await seedProject(pool, owner, [{ teamId: firstTeam.id, workspaceId: first.id }])
    const privateProject = await seedProject(pool, owner, [{ teamId: firstTeam.id, workspaceId: first.id }])
    const secondProject = await seedProject(pool, owner, [{ teamId: secondTeam.id, workspaceId: second.id }])
    await pool.query('update workspace_projects set name=$2 where id=$1', [readable, 'Readable budget project'])
    await pool.query('update workspace_projects set name=$2 where id=$1', [privateProject, 'Private budget project'])
    await pool.query('update workspace_projects set name=$2 where id=$1', [secondProject, 'Sibling budget project'])
    await pool.query("update resource_access_policies set visibility='private' where kind='project' and id=$1", [privateProject])
    const labelsQuery = (workspaceId: string) => `?view=project-budget-labels&budgetWorkspace=${workspaceId}`
    const labels = async (workspaceId: string) => {
      const response = await orgGet(organizationId, {}, labelsQuery(workspaceId))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      return response.json()
    }

    actor = admin
    assert.equal((await get(first.id, {}, labelsQuery(second.id))).status, 403)
    assert.equal((await orgGet(organizationId, {}, labelsQuery(foreign.id))).status, 403)
    assert.deepEqual(await labels(first.id), { projects: [{ id: readable, name: 'Readable budget project' }] })
    assert.deepEqual(await labels(second.id), { projects: [] }, 'finance-only access to the sibling Workspace does not return titles')
    const finance = await orgGet(organizationId, {}, `?budgetWorkspace=${second.id}`)
    assert.equal(finance.status, 200)
    const financeText = await finance.text()
    assert.ok(financeText.includes(secondProject))
    assert.ok(!financeText.includes('Sibling budget project'))

    await pool.query("update mikka_workspace_members set status='suspended' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, admin])
    try {
      assert.deepEqual(await labels(first.id), { projects: [] }, 'revoked Workspace admission immediately clears available labels')
    } finally {
      await pool.query("update mikka_workspace_members set status='active' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, admin])
    }

    actor = owner
    assert.deepEqual(await labels(second.id), { projects: [{ id: secondProject, name: 'Sibling budget project' }] })
    // The Project is readable but is pushed outside the current 200-target chooser.
    const earlierIds = Array.from({ length: 200 }, (_, i) => `00000000-0000-4000-8000-${second.id.slice(-8)}${i.toString(16).padStart(4, '0')}`)
    await pool.query(`insert into resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      select 'project', id, $2, $3, 'private', 'created' from unnest($1::uuid[]) as candidate(id)`, [earlierIds, second.id, owner])
    const budget = { scope: 'project', scopeId: secondProject, period: 'month', limitPoints: 20, warningPercent: 80 }
    try {
      assert.deepEqual(await labels(second.id), { projects: [] }, 'content access alone does not make a Project eligible for this read')
      assert.equal((await post({ action: 'budget', workspaceId: second.id, budget }, second.id)).status, 200)
      assert.deepEqual(await labels(second.id), { projects: [{ id: secondProject, name: 'Sibling budget project' }] }, 'an existing budget preserves eligibility outside the chooser cap')
      assert.equal((await post({ action: 'budget', workspaceId: second.id, budget: { ...budget, limitPoints: null } }, second.id)).status, 200)
    } finally {
      await pool.query("delete from resource_access_policies where kind='project' and id=any($1::uuid[])", [earlierIds])
    }
  })

  await t.test('budget Thread labels require finance rights, ownership, a visible root and a saved budget in the same Workspace', async t => {
    actor = owner
    const ownAgent = await seedAgent(pool, owner), peerAgent = await seedAgent(pool, member)
    const visibleTask = await seedIssue(pool, owner, first.id)
    const hiddenTask = await seedIssue(pool, member, first.id)
    const deletedTask = await seedIssue(pool, owner, first.id)
    const threadIds: string[] = []
    t.after(async () => {
      await pool.query('delete from billing_resource_budgets where "workspaceId"=any($1::uuid[]) and "scopeId"=any($2::text[])', [ids, threadIds])
      await pool.query(`with removed as (delete from agent_runs where id=any($1::uuid[]) returning thread_id)
        delete from threads where id in (select thread_id from removed)`, [threadIds])
      await pool.query('delete from issues where id=any($1::uuid[])', [[visibleTask, hiddenTask, deletedTask]])
    })
    await pool.query("update resource_access_policies set visibility='private' where kind='task' and id=$1", [hiddenTask])
    await pool.query(`update issues set title='Private task fallback',content='{"type":"doc","attrs":{"mikka":{"deletedAt":"2026-01-01T00:00:00Z"}}}' where id=$1`, [deletedTask])

    const thread = async (name: string | null, input: Partial<Parameters<typeof seedRun>[1]> = {}) => {
      const id = await seedWorkRun(pool, { userId: owner, agentId: ownAgent, workspaceId: first.id, ...input })
      threadIds.push(id)
      await pool.query(`update agent_runs set title=$2,"titleSource"=$3,prompt='Private prompt fallback' where id=$1`,
        [id, name, name === null ? null : 'manual'])
      return id
    }
    const bound = randomUUID()
    await pool.query('insert into threads(id,workspace_id,owner_id) values($1,$2,$3)', [bound, first.id, owner])
    const owned = await thread('Owned budget thread', { threadId: bound }), linked = await thread('Linked budget thread', { issueId: visibleTask })
    const fork = await thread('Fork budget thread'), side = await thread('Side budget thread')
    const unsaved = await thread('Unsaved thread'), runBudget = await thread('Run budget only')
    const peer = await thread('Peer thread', { userId: member, agentId: peerAgent })
    const sibling = await thread('Sibling budget thread', { workspaceId: second.id })
    const hidden = await thread('Hidden task thread', { issueId: hiddenTask })
    const deletedLinked = await thread('Deleted task thread', { issueId: deletedTask })
    const titleless = await thread(null, { issueId: visibleTask })
    const deleted = await thread('Deleted thread'), quarantined = await thread('Quarantined thread')
    const group = await thread('Group chat'), child = await thread('Subagent')
    const unclassifiedChild = await thread('Child without a relation'), continuation = await thread('Continuation', { threadId: bound })
    await pool.query(`update agent_runs set "parentRunId"=$1,"threadRelation"='fork' where id=$2`, [owned, fork])
    await pool.query(`update agent_runs set "parentRunId"=$1,"threadRelation"='side' where id=$2`, [owned, side])
    await pool.query(`update agent_runs set "parentRunId"=$1,"threadRelation"='subagent' where id=$2`, [owned, child])
    await pool.query(`update agent_runs set "parentRunId"=$1 where id=$2`, [owned, unclassifiedChild])
    await pool.query(`update agent_runs set "continuesRunId"=$1 where id=$2`, [owned, continuation])
    await pool.query(`update agent_runs set kind='group_chat' where id=$1`, [group])
    await pool.query(`update agent_runs set "deletedAt"=now() where id=$1`, [deleted])
    await pool.query("update resource_access_policies set visibility='quarantined' where kind='thread' and id=$1", [quarantined])
    await pool.query("update resource_access_policies set visibility='shared' where kind='thread' and id=$1", [peer])
    await pool.query(`update resource_access_policies set "parentKind"=null,"parentId"=null
      where kind='thread' and id=any($1::uuid[])`, [[hidden, deletedLinked]])
    const { rows: taskControls } = await pool.query<{ allowed: boolean }>(`select mikka_resource_acl_allowed('account',$1,$2,'thread',id,'canReadContent') as allowed
      from unnest($3::uuid[]) id`, [owner, first.id, [hidden, deletedLinked]])
    assert.deepEqual(taskControls.map(row => row.allowed), [true, true], 'the linked Task controls isolate the Task visibility check from the Thread ACL')

    const budgetThreads = [linked, fork, side, peer, hidden, deletedLinked, titleless, deleted, quarantined, group, child, unclassifiedChild, continuation]
    const { rows: candidatePolicies } = await pool.query<{ id: string }>(`select id from resource_access_policies
      where "workspaceId"=$1 and kind='thread' and id=any($2::uuid[])`, [first.id, [group, child, unclassifiedChild, unsaved]])
    assert.deepEqual(new Set(candidatePolicies.map(row => row.id)), new Set([group, child, unclassifiedChild, unsaved]), 'control rows are actual policy-backed targets')
    await pool.query(`insert into billing_resource_budgets (id,"workspaceId",scope,"scopeId",period,"limitPoints","warningPercent","updatedBy")
      select gen_random_uuid(),$1,'thread',id,'month',20,80,$3 from unnest($2::text[]) id`, [first.id, [...budgetThreads, sibling], owner])
    const budget = (scope: 'thread' | 'run', scopeId: string, limitPoints: number | null) => ({
      action: 'budget', workspaceId: first.id, budget: { scope, scopeId, period: 'month', limitPoints, warningPercent: 80 },
    })
    assert.equal((await post(budget('thread', owned, 20))).status, 200)
    const { resourceBudgetAdmission, readResourceBudgets } = await import('../lib/billing/resource-budgets')
    const calls = [randomUUID(), randomUUID()]
    try {
      await pool.query(`insert into hosted_usage (id,"workspaceId",model,state,"usageThreadId","costMicroUsd")
        values ($1,$3,'fixture','settled',$4,100000),($2,$3,'fixture','settled',$5,100000)`,
      [...calls, first.id, owned, bound])
      const cap = (await readResourceBudgets(pool, [first.id])).find(row => row.scopeId === owned)
      assert.equal(cap?.spentPoints, 20)
      const { executionBillingScope } = await import('../lib/billing/execution-scope')
      const actor = { workspaceId: first.id, ownerId: owner, runId: continuation }
      const attribution = await executionBillingScope(pool, actor)
      assert.ok(attribution)
      assert.equal(attribution.threadId, bound)
      assert.equal(attribution.runId, continuation)
      assert.equal(attribution.attributionComplete, true)
      assert.equal(await executionBillingScope(pool, { ...actor, workspaceId: second.id }), null)
      assert.equal(await executionBillingScope(pool, { ...actor, ownerId: member }), null)
      assert.equal(await resourceBudgetAdmission(pool, first.id, attribution, 1), false)
      const separate = await executionBillingScope(pool, { ...actor, runId: fork })
      assert.ok(separate)
      assert.equal(await resourceBudgetAdmission(pool, first.id, separate, 1), true)
    } finally {
      await pool.query('delete from hosted_usage where id=any($1::text[])', [calls])
    }
    assert.equal((await post(budget('run', runBudget, 20))).status, 200)
    assert.equal((await post({ ...budget('thread', sibling, 20), workspaceId: second.id }, second.id)).status, 200)

    const labelsQuery = (workspaceId: string) => `?view=thread-budget-labels&budgetWorkspace=${workspaceId}`
    const labels = async (workspaceId: string) => {
      const response = await orgGet(organizationId, {}, labelsQuery(workspaceId))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      return (await response.json() as { threads: Array<{ id: string; name: string }> }).threads
    }
    assert.deepEqual(new Map((await labels(first.id)).map(row => [row.id, row.name])), new Map([
      [owned, 'Owned budget thread'], [linked, 'Linked budget thread'], [fork, 'Fork budget thread'], [side, 'Side budget thread'],
    ]))
    assert.deepEqual(await labels(second.id), [{ id: sibling, name: 'Sibling budget thread' }])
    assert.equal((await get(first.id, {}, labelsQuery(second.id))).status, 403)
    assert.equal((await orgGet(organizationId, {}, labelsQuery(foreign.id))).status, 403)

    actor = member
    assert.equal((await orgGet(organizationId, {}, labelsQuery(first.id))).status, 403, 'ownership alone provides no finance access')
    actor = admin
    assert.deepEqual(await labels(first.id), [], 'an active finance admin is not the owner of shared or private Threads')
    assert.deepEqual(await labels(second.id), [], 'organization authority alone is not Workspace content authority')
    const summary = await get(first.id)
    assert.equal(summary.status, 200)
    assert.equal(summary.headers.get('cache-control'), 'private, no-store')
    const view = await summary.json() as BillingManagementView
    assert.deepEqual(view.resourceTargets.find(row => row.id === owned), {
      id: owned, kind: 'thread', ownerId: owner, visibility: 'private',
    })
    assert.ok(!view.resourceTargets.some(row => row.id === sibling))
    assert.doesNotMatch(JSON.stringify(view), /Owned budget thread|Private prompt fallback/)
    const finance = await orgGet(organizationId, {}, `?budgetWorkspace=${second.id}`)
    assert.equal(finance.status, 200)
    const financeText = await finance.text()
    assert.ok(financeText.includes(sibling))
    assert.ok(!financeText.includes('Sibling budget thread'))

    actor = owner
    await pool.query("update mikka_workspace_members set status='suspended' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, owner])
    try {
      assert.deepEqual(await labels(first.id), [], 'revoking Workspace content admission clears titles immediately')
    } finally {
      await pool.query("update mikka_workspace_members set status='active' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, owner])
    }
    assert.equal((await post(budget('thread', owned, null))).status, 200)
    assert.ok(!(await labels(first.id)).some(row => row.id === owned), 'removing the saved budget immediately removes label eligibility')
  })

  await t.test('saved Run labels identify exact authorized attempts and omit ambiguous, deleted and private targets', async t => {
    actor = owner
    const ownAgent = await seedAgent(pool, owner), peerAgent = await seedAgent(pool, member)
    const readableTask = await seedIssue(pool, owner, first.id)
    const privateTask = await seedIssue(pool, member, first.id)
    const deletedTask = await seedIssue(pool, owner, first.id)
    const runIds: string[] = []
    const receiptIds = [randomUUID(), randomUUID()]
    t.after(async () => {
      await pool.query('delete from hosted_usage where id=any($1::text[])', [receiptIds])
      await pool.query('delete from billing_resource_budgets where "workspaceId"=any($1::uuid[]) and "scopeId"=any($2::text[])', [ids, runIds])
      await pool.query('delete from agent_runs where id=any($1::uuid[])', [runIds])
      await pool.query('delete from issues where id=any($1::uuid[])', [[readableTask, privateTask, deletedTask]])
    })
    await pool.query("update resource_access_policies set visibility='private' where kind='task' and id=$1", [privateTask])
    await pool.query(`update issues set title='Private Task fallback',content='{"type":"doc","attrs":{"mikka":{"deletedAt":"2026-01-01T00:00:00Z"}}}' where id=$1`, [deletedTask])

    const run = async (name: string | null, at: string, input: Partial<Parameters<typeof seedRun>[1]> = {}) => {
      const id = await seedRun(pool, { userId: owner, agentId: ownAgent, workspaceId: first.id, ...input })
      runIds.push(id)
      await pool.query(`update agent_runs set title=$2,"titleSource"=$3,"createdAt"=$4,prompt='Private Run prompt' where id=$1`,
        [id, name, name === null ? null : 'manual', at])
      return id
    }
    const firstTime = '2026-11-02T12:00:01Z', retryTime = '2026-11-02T12:00:04Z'
    const root = await run('Same thread title', firstTime, { issueId: readableTask })
    const retry = await run('Same thread title', retryTime, { issueId: readableTask })
    await pool.query('update agent_runs set "retryOf"=$1 where id=$2', [root, retry])
    const taskFree = await run('Task-free attempt', firstTime)
    const unsaved = await run('Unbudgeted Run', firstTime)
    const threadBudgetOnly = await run('Thread budget only', firstTime)
    const peer = await run('Peer Run', firstTime, { userId: member, agentId: peerAgent, issueId: readableTask })
    const sibling = await run('Sibling Run', firstTime, { workspaceId: second.id })
    const hidden = await run('Private Task Run', firstTime, { issueId: privateTask })
    const deletedLinked = await run('Deleted Task Run', firstTime, { issueId: deletedTask })
    const deleted = await run('Deleted Run', firstTime)
    const titleless = await run(null, firstTime, { issueId: readableTask })
    const quarantined = await run('Quarantined Run', firstTime)
    const group = await run('Group chat', firstTime)
    const child = await run('Subagent Run', firstTime)
    const unboundedDate = await run('Unbounded timestamp', 'infinity')
    const ambiguousA = await run('Colliding Run title', '2026-11-02T12:00:08.070Z')
    const ambiguousB = await run('COLLIDING Run title', '2026-11-02T12:00:08.951Z')
    await pool.query('update agent_runs set "deletedAt"=now() where id=$1', [deleted])
    await pool.query("update agent_runs set kind='group_chat' where id=$1", [group])
    await pool.query(`update agent_runs set "parentRunId"=$1,"threadRelation"='subagent' where id=$2`, [root, child])
    await pool.query("update resource_access_policies set visibility='quarantined' where kind='thread' and id=$1", [quarantined])
    await pool.query("update resource_access_policies set visibility='shared' where kind='thread' and id=$1", [peer])
    await pool.query(`update resource_access_policies set "parentKind"=null,"parentId"=null
      where kind='thread' and id=any($1::uuid[])`, [[hidden, deletedLinked]])
    const { rows: independentControls } = await pool.query<{ id: string; allowed: boolean }>(`select id,
      mikka_resource_acl_allowed('account',$1,$2,'thread',id,'canReadContent') as allowed
      from unnest($3::uuid[]) id`, [owner, first.id, [hidden, deletedLinked, group, child, unsaved, threadBudgetOnly]])
    assert.ok(independentControls.every(row => row.allowed), 'control resources independently allow Run content')
    assert.equal(independentControls.length, 6)

    const budget = (scope: 'run' | 'thread', scopeId: string, limitPoints: number | null, workspaceId = first.id) => ({
      action: 'budget', workspaceId, budget: { scope, scopeId, period: 'month', limitPoints, warningPercent: 80 },
    })
    for (const id of [root, retry]) assert.equal((await post(budget('run', id, 400))).status, 200)
    assert.equal((await post(budget('thread', threadBudgetOnly, 400))).status, 200)
    assert.equal((await post(budget('run', sibling, 400, second.id), second.id)).status, 200)
    const controls = [taskFree, peer, sibling, hidden, deletedLinked, deleted, titleless, quarantined, group, child, unboundedDate, ambiguousA, ambiguousB]
    await pool.query(`insert into billing_resource_budgets (id,"workspaceId",scope,"scopeId",period,"limitPoints","warningPercent","updatedBy")
      select gen_random_uuid(),$1,'run',id,'month',400,80,$3 from unnest($2::text[]) id`, [first.id, controls, owner])
    await pool.query(`insert into hosted_usage (id,"workspaceId","usageWorkspaceId","actorId",model,state,"usageThreadId","usageRunId","costMicroUsd")
      values ($1,$2,$2,$3,'synthetic-run','settled',$4,$4,250000),($5,$2,$2,$3,'synthetic-run','settled',$4,$6,500000)`,
    [receiptIds[0], first.id, owner, root, receiptIds[1], retry])

    const labelsQuery = (workspaceId: string) => `?view=run-budget-labels&budgetWorkspace=${workspaceId}`
    const labels = async (workspaceId: string) => {
      const response = await orgGet(organizationId, {}, labelsQuery(workspaceId))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      return (await response.json() as { runs: Array<{ id: string; name: string; createdAt: string }> }).runs
    }
    assert.deepEqual(new Map((await labels(first.id)).map(({ id, ...label }) => [id, label])), new Map([
      [root, { name: 'Same thread title', createdAt: firstTime }], [retry, { name: 'Same thread title', createdAt: retryTime }],
      [taskFree, { name: 'Task-free attempt', createdAt: firstTime }],
    ]))
    assert.deepEqual(await labels(second.id), [{ id: sibling, name: 'Sibling Run', createdAt: firstTime }])
    assert.equal((await get(first.id, {}, labelsQuery(second.id))).status, 403)
    assert.equal((await orgGet(organizationId, {}, labelsQuery(foreign.id))).status, 403)
    const finance = await get(), text = await finance.text()
    assert.equal(finance.status, 200)
    assert.doesNotMatch(text, /Same thread title|Private Run prompt|Private Task fallback/)
    const saved = (JSON.parse(text) as BillingManagementView).budgets.filter(row => row.scope === 'run' && (row.scopeId === root || row.scopeId === retry))
    assert.deepEqual(new Map(saved.map(row => [row.scopeId, row.spentPoints])), new Map([[root, 25], [retry, 50]]))

    actor = member
    assert.equal((await orgGet(organizationId, {}, labelsQuery(first.id))).status, 403)
    actor = admin
    assert.deepEqual(await labels(first.id), [], 'billing rights and a shared Run do not override ownership')
    assert.deepEqual(await labels(second.id), [], 'finance-only administrator can read ordinary billing without content titles')
    assert.equal((await orgGet(organizationId, {}, `?budgetWorkspace=${second.id}`)).status, 200)

    actor = owner
    await pool.query("update mikka_workspace_members set status='suspended' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, owner])
    try {
      assert.deepEqual(await labels(first.id), [], 'suspension clears previously authorized Run titles')
    } finally {
      await pool.query("update mikka_workspace_members set status='active' where \"workspaceId\"=$1 and \"userId\"=$2", [first.id, owner])
    }
    assert.equal((await post(budget('run', retry, null))).status, 200)
    const remaining = (await labels(first.id)).map(row => row.id)
    assert.ok(remaining.includes(root))
    assert.ok(!remaining.includes(retry), 'removing the exact retry budget does not affect the root budget')
  })

  await t.test('member budgets include confirmed spend and unknown holds, with zero/removal and immutable audit', async () => {
    actor = owner
    const call = randomUUID(), held = randomUUID()
    await pool.query(`insert into hosted_usage(id,"workspaceId","usageWorkspaceId","actorId",model,state,"costMicroUsd","holdMicroUsd","freeMicroUsd","purchasedMicroUsd") values
      ($1,$2,$2,$3,'synthetic-platform','settled',2500000,0,0,2500000),($4,$2,$2,$3,'synthetic-platform','unknown',null,400000,0,0)`, [call, first.id, member, held])
    const budget = { scope: 'member', scopeId: member, period: 'month', limitPoints: 300, warningPercent: 80 }
    assert.equal((await post({ action: 'budget', workspaceId: first.id, budget })).status, 200)
    const saveBudget = (limitPoints: number | null, warningPercent = budget.warningPercent) => post({
      action: 'budget', workspaceId: first.id, budget: { ...budget, limitPoints, warningPercent },
    })
    const changeCount = async () => (await pool.query(`select count(*)::int n from workspace_audit_events
      where "workspaceId"=$1 and action='billing.limits_changed' and "targetType"='budget_member' and "targetId"=$2`, [first.id, member])).rows[0].n
    const originalTime = async () => (await pool.query(`select "updatedAt"::text as stamp from billing_resource_budgets
      where "workspaceId"=$1 and scope='member' and "scopeId"=$2 and period='month'`, [first.id, member])).rows[0].stamp
    const firstTime = await originalTime()
    assert.deepEqual((await Promise.all([saveBudget(300), saveBudget(300)])).map(result => result.status), [200, 200])
    assert.equal(await originalTime(), firstTime)
    assert.equal(await changeCount(), 1)
    assert.equal((await saveBudget(300, 90)).status, 200)
    assert.equal(await changeCount(), 2, 'a warning threshold change is a real edit')
    const view = await (await get()).json() as BillingManagementView, row = view.budgets.find(item => item.scope === 'member')!
    assert.deepEqual([row.spentPoints, row.reservedPoints, row.remainingPoints, row.thresholdReached, row.exhausted], [250, 40, 10, true, false])
    assert.deepEqual([view.usage.costMicroUsd, view.usage.reservedMicroUsd, view.usage.unknownCalls], [2500000, 400000, 1])
    assert.equal(view.usage.daily, undefined)
    const freeDetail = await (await orgGet(organizationId, {}, `?usageMember=${member}`)).json() as BillingManagementView
    assert.equal(freeDetail.usage.memberDetail, undefined)
    assert.equal((await post({ action: 'budget', workspaceId: first.id, budget: { ...budget, limitPoints: 0 } })).status, 200)
    assert.equal((await (await get()).json()).budgets[0].exhausted, true)
    assert.equal((await post({ action: 'budget', workspaceId: first.id, budget: { ...budget, scopeId: outsider } })).status, 403)
    await pool.query('update mikka_workspace_members set status=\'suspended\' where "workspaceId"=$1 and "userId"=$2', [first.id, member])
    assert.equal((await post({ action: 'budget', workspaceId: first.id, budget: { ...budget, limitPoints: null } })).status, 200, 'an obsolete member limit can be removed without resurrecting their membership')
    assert.equal((await pool.query('select count(*)::int n from hosted_usage where id=any($1::text[])', [[call, held]])).rows[0].n, 2)
    assert.deepEqual((await Promise.all([saveBudget(null), saveBudget(null)])).map(result => result.status), [200, 200])
    assert.equal(await changeCount(), 4)
    const unavailable = await post({ action: 'budget', workspaceId: first.id, budget: { ...budget, scope: 'project', scopeId: randomUUID() } })
    assert.equal(unavailable.status, view.resourceTargetsAvailable ? 403 : 409)
    await pool.query('update mikka_workspace_members set status=\'active\' where "workspaceId"=$1 and "userId"=$2', [first.id, member])
  })

  await t.test('external costs are explicitly unknown and private execution content is absent from billing metadata', async () => {
    const agentId = await seedAgent(pool, owner), runId = await seedRun(pool, { userId: owner, agentId, workspaceId: first.id })
    const privateMarker = `private-session-${randomUUID()}`
    await pool.query('update agent_runs set "agentDefinition"=$2::jsonb where id=$1', [runId, JSON.stringify({ systemPrompt: privateMarker, executionIdentity: { version: 2,
      billingAccount: { model: { kind: 'subscription', amount: 'provider_unknown', credentialReference: privateMarker }, runtime: { kind: 'e2b', amount: 'provider_unknown' } } } })])
    actor = admin
    const response = await orgGet(), text = await response.text(), data = JSON.parse(text) as BillingManagementView
    assert.equal(response.status, 200); assert.equal(data.usage.externalUnknownRuns, 1)
    assert.ok(!text.includes(privateMarker) && !text.includes('systemPrompt') && !text.includes('credentialReference'))
    assert.equal(data.usage.costMicroUsd, 2500000, 'external unknown costs never become hosted charges')
    await pool.query('update mikka_organization_members set status=\'suspended\' where "organizationId"=$1 and "userId"=$2', [organizationId, admin])
    assert.equal((await orgGet()).status, 403)
    await pool.query('update mikka_organization_members set status=\'active\' where "organizationId"=$1 and "userId"=$2', [organizationId, admin])
  })

  await t.test('active capacity includes existing grants without relabeling unpaid Stripe state', async () => {
    actor = owner
    await pool.query(`insert into mikka_workspace_entitlements("workspaceId",plan,source) values($1,'enterprise','cloud')
      on conflict ("workspaceId") do update set plan='enterprise',source='cloud',"expiresAt"=null`, [first.id])
    const view = await (await orgGet()).json() as BillingManagementView
    assert.equal(view.capacity.plan, 'enterprise')
    assert.equal(view.capacity.hostedMaxInFlight, 128)
    assert.equal(view.capacity.activeHumanLimit, null)
    assert.equal(view.capacity.capabilities?.canUseEnterpriseGovernance, true)
    assert.equal(view.capacity.capabilities?.canUseSso, true)
    assert.equal(view.capacity.capabilities?.isPaidPlan, true)
    const day = (await pool.query<{ date: string }>(`select to_char("createdAt" at time zone 'UTC','YYYY-MM-DD') date
      from hosted_usage where "workspaceId"=$1 and state='settled'`, [first.id])).rows[0].date
    assert.deepEqual(view.usage.daily?.find(row => row.date === day), { date: day, costMicroUsd: 2500000, reservedMicroUsd: 400000, unknownCalls: 1 })
    assert.ok(view.usage.daily?.some(row => row.date !== day && row.costMicroUsd === 0 && row.reservedMicroUsd === 0 && row.unknownCalls === 0))
    assert.equal(view.billing?.entitlementPlan, 'free')
    assert.equal(view.billing?.live, false)
  })

  await t.test('entitled organization finance reads settled model usage only for the selected member and payer', async () => {
    actor = owner
    const detail = async (memberId: string) => (await (await orgGet(organizationId, {}, `?usageMember=${encodeURIComponent(memberId)}`)).json()) as BillingManagementView
    const usage = (await detail(member)).usage
    assert.deepEqual(usage.memberDetail, { id: member,
      models: [{ model: 'synthetic-platform', costMicroUsd: 2500000, inputTokens: '0', outputTokens: '0', unknownCalls: 0 }] })
    assert.equal(usage.reservedMicroUsd, 400000)
    assert.deepEqual((await detail(outsider)).usage.memberDetail, { id: outsider, models: [] })
    assert.equal(((await (await orgGet()).json()) as BillingManagementView).usage.memberDetail, undefined)
    actor = member
    assert.equal((await orgGet(organizationId, {}, `?usageMember=${member}`)).status, 403)
  })

  await t.test('billing separates hosted models and machines from external accounts and preserves who funded each receipt', async () => {
    actor = owner
    const createdAt = new Date('2026-07-15T12:00:00Z')
    const agentId = await seedAgent(pool, owner)
    const run = async (source: 'credits' | 'api_key' | 'subscription' | 'native_login', runtime: 'e2b' | 'local_device') => {
      const id = await seedRun(pool, { userId: owner, agentId, workspaceId: second.id, createdAt })
      await pool.query('update agent_runs set "agentDefinition"=$2::jsonb where id=$1', [id, {
        ...(source === 'credits' && { credits: { model: 'fixture/model' } }),
        executionIdentity: { version: 1, billingAccount: {
          model: { kind: source === 'credits' ? 'native_login' : source, amount: 'provider_unknown' },
          runtime: { kind: runtime, amount: runtime === 'e2b' ? 'provider_unknown' : 'not_applicable' },
        } },
      }])
      return id
    }
    const receipt = (runId: string, id: string, model: string, cost: number | null, platform: number | null, workspaceId = second.id) =>
      pool.query(`insert into hosted_usage(id,"workspaceId","usageWorkspaceId","executionOwnerId","actorId","usageRunId",
        "createdAt",model,state,"billingSource","costMicroUsd","platformMicroUsd")
        values ($1,$2,$3,$4,$4,$5,$6,$7,'settled','credits',$8,$9)`, [id, first.id, workspaceId, owner, runId, createdAt, model, cost, platform])
    const machineId = () => `machine:e2b:${randomUUID()}:0`
    const query = `?month=2026-07&usageMember=${encodeURIComponent(owner)}`
    const usage = async () => ((await (await orgGet(organizationId, {}, query)).json()) as BillingManagementView).usage

    const hosted = await run('credits', 'e2b')
    const local = await run('credits', 'local_device')
    await seedRun(pool, { userId: owner, agentId, workspaceId: second.id, createdAt })
    await receipt(hosted, machineId(), 'machine/e2b-small', 900, 0)
    await receipt(hosted, randomUUID(), 'fixture/model', 400, 400)
    await receipt(local, randomUUID(), 'fixture/model', 100, null)
    await receipt(local, randomUUID(), 'fixture/model', null, null)
    const platform = await usage()
    assert.equal(platform.externalUnknownRuns, 0)
    assert.equal(platform.costMicroUsd, 1400)
    assert.equal(platform.unknownCalls, 1)
    assert.equal(platform.categories?.totals.chargedMicroUsd, 900)
    assert.equal(platform.categories?.totals.coveredMicroUsd, 400)
    assert.equal(platform.categories?.totals.fundingUnknownMicroUsd, 100)
    assert.equal(platform.categories?.byCategory.machine.receipts, 1)
    assert.deepEqual(platform.memberDetail?.models, [
      { model: 'fixture/model', costMicroUsd: 500, inputTokens: '0', outputTokens: '0', unknownCalls: 1 },
    ])

    const subscription = await run('subscription', 'e2b')
    await receipt(subscription, machineId(), 'machine/e2b-small', 600, 0)
    await run('api_key', 'local_device')
    const mixed = await usage()
    assert.equal(mixed.externalUnknownRuns, 2)
    assert.equal(mixed.categories?.totals.chargedMicroUsd, 1500)
    assert.deepEqual(mixed.memberDetail, platform.memberDetail)

    const unverified = await run('credits', 'e2b')
    await receipt(unverified, machineId(), 'machine/e2b-small', 300, 0, first.id)
    await receipt(unverified, randomUUID(), 'machine/e2b-small', 200, 0)
    await run('native_login', 'local_device')
    const workspaceUsage = ((await (await get(second.id, {}, query)).json()) as BillingManagementView).usage
    assert.equal(workspaceUsage.externalUnknownRuns, 4)
    assert.equal(workspaceUsage.categories?.byCategory.machine.costMicroUsd, 1500)
    assert.equal((await usage()).externalUnknownRuns, 4)
    assert.deepEqual((await usage()).memberDetail?.models.map(row => row.model), ['fixture/model', 'machine/e2b-small'])
  })

  await t.test('historical ?month=YYYY-MM queries that exact UTC month while rejecting malformed month values', async () => {
    actor = owner
    const pastMonth = '2026-08'
    const pastCall = randomUUID()
    try {
      await pool.query(
        `insert into hosted_usage(id,"workspaceId","usageWorkspaceId","actorId",model,state,"costMicroUsd","freeMicroUsd","purchasedMicroUsd","createdAt")
         values ($1,$2,$2,$3,'synthetic-historical','settled',1750000,0,1750000,'2026-08-15T12:00:00Z')`,
        [pastCall, first.id, member],
      )
      const pastRes = await get(first.id, {}, `?month=${pastMonth}`)
      assert.equal(pastRes.status, 200)
      const pastView = await pastRes.json() as BillingManagementView
      assert.equal(pastView.usage.month, pastMonth)
      assert.equal(pastView.usage.costMicroUsd, 1750000)
      assert.equal(pastView.usage.reservedMicroUsd, 0)
      assert.deepEqual(pastView.usage.daily?.find(row => row.date === '2026-08-15'), {
        date: '2026-08-15',
        costMicroUsd: 1750000,
        reservedMicroUsd: 0,
        unknownCalls: 0,
      })
      assert.equal(pastView.usage.daily?.length, 31)

      const orgPastRes = await orgGet(organizationId, {}, `?month=${pastMonth}&usageMember=${member}`)
      assert.equal(orgPastRes.status, 200)
      const orgPastView = await orgPastRes.json() as BillingManagementView
      assert.equal(orgPastView.usage.month, pastMonth)
      assert.deepEqual(orgPastView.usage.memberDetail, {
        id: member,
        models: [{ model: 'synthetic-historical', costMicroUsd: 1750000, inputTokens: '0', outputTokens: '0', unknownCalls: 0 }],
      })

      // Default query still reports the current month and excludes historical-month spend.
      const currentView = await (await get(first.id)).json() as BillingManagementView
      assert.notEqual(currentView.usage.month, pastMonth)
      assert.equal(currentView.usage.costMicroUsd, 2500000)

      // Malformed ?month= values fail validation with 400.
      for (const bad of ['2026-13', '2026-00', 'not-a-month', '']) {
        const res = await get(first.id, {}, `?month=${encodeURIComponent(bad)}`)
        assert.equal(res.status, 400, `month=${JSON.stringify(bad)}`)
        assert.deepEqual(await res.json(), { error: 'validationGeneric' })
      }
    } finally {
      await pool.query('delete from hosted_usage where id=$1', [pastCall])
    }
  })

  await t.test('organization cost attribution ranks confirmed spend and resolves ties consistently', async () => {
    actor = owner
    const ownerCall = randomUUID(), unattributedCall = randomUUID()
    try {
      await pool.query(`insert into hosted_usage(id,"workspaceId","usageWorkspaceId","actorId",model,state,"costMicroUsd","freeMicroUsd","purchasedMicroUsd")
        values ($1,$2,$2,$3,'synthetic-platform','settled',3000000,0,3000000),($4,$2,$2,null,'synthetic-platform','settled',2500000,0,2500000)`,
        [ownerCall, first.id, owner, unattributedCall])
      const readMembers = async () => ((await (await orgGet()).json()) as BillingManagementView).usage.members.map(row => row.id)
      assert.deepEqual(await readMembers(), [owner, member, null])
      await pool.query('update hosted_usage set "costMicroUsd"=1000000, "purchasedMicroUsd"=1000000 where id=$1', [ownerCall])
      assert.deepEqual(await readMembers(), [member, null, owner])
    } finally {
      await pool.query('delete from hosted_usage where id=any($1::text[])', [[ownerCall, unattributedCall]])
    }
  })

  await t.test('an inactive historical personal credit share remains revocable while the Organization pays', async () => {
    const { creditShareView, setOwnCreditShare } = await import('../lib/credit-shares')
    await pool.query('insert into workspace_credit_shares("workspaceId","userId") values($1,$2)', [first.id, member])
    const existing = await creditShareView(member, first.id)
    assert.deepEqual([existing.mine, existing.canShare], [true, false])
    assert.equal((await setOwnCreditShare(member, first.id, false)).mine, false)
    await assert.rejects(setOwnCreditShare(member, first.id, true), /billingOrganizationAccountRequired/)
    assert.equal((await pool.query('select count(*)::int n from workspace_credit_shares where "workspaceId"=$1 and "userId"=$2', [first.id, member])).rows[0].n, 0)
  })

  await t.test('real scoped PATs cannot enumerate Organizations, cross tenants or survive expiry/revocation', async () => {
    const token = await createLegacyPersonalAccessToken(owner, first.id, { name: 'Billing acceptance', expiresAt: null })
    const headers = { authorization: `Bearer ${token.token}` }
    actor = null
    const read = await get(first.id, headers), data = await read.json() as BillingManagementView
    assert.equal(read.status, 200); assert.deepEqual(data.organizations, []); assert.equal(data.organization, null)
    assert.equal((await get(second.id, headers)).status, 403); assert.equal((await orgGet(organizationId, headers)).status, 403)
    // Expired now, but still a valid lifecycle: creation precedes expiry.
    await pool.query('update personal_access_tokens set "createdAt"=now()-interval \'2 seconds\',"expiresAt"=now()-interval \'1 second\' where id=$1', [token.id])
    assert.equal((await get(first.id, headers)).status, 401)
    await pool.query('update personal_access_tokens set "expiresAt"=null,"revokedAt"=now() where id=$1', [token.id])
    assert.equal((await get(first.id, headers)).status, 401)
  })

  await t.test('payment authority pins the designated payer and serializes Workspace removal through provider work', async () => {
    const { Pool } = await import('pg'), independent = new Pool({ connectionString: dbUrl, max: 1 })
    try {
      await withBillingAuthority(owner, first.id, async () => {
        assert.equal(await withBillingAuthority(owner, first.id, async () => true, { ownPlatformAccount: true }), true)
        const client = await independent.connect()
        try {
          await client.query('begin')
          await assert.rejects(client.query('select id from mikka_workspaces where id=$1 for update nowait', [first.id]), (error: unknown) => (error as { code: string }).code === '55P03')
        } finally { await client.query('rollback'); client.release() }
      }, { organizationId, ownPlatformAccount: true })
      let called = false
      await assert.rejects(withBillingAuthority(owner, second.id, async () => { called = true }, { organizationId, ownPlatformAccount: true }))
      assert.equal(called, false)
      await pool.query('update mikka_workspace_members set status=\'suspended\' where "workspaceId"=$1 and "userId"=$2', [first.id, owner])
      await assert.rejects(withBillingAuthority(owner, first.id, async () => { called = true }, { organizationId, ownPlatformAccount: true }))
      assert.equal(called, false)
      await pool.query('update mikka_workspace_members set status=\'active\' where "workspaceId"=$1 and "userId"=$2', [first.id, owner])
    } finally { await independent.end() }
  })

  await t.test('owner-only overage policy requires positive monthly cap when enabled and preserves optimistic revision', async () => {
    actor = owner
    const initialView = await (await get(first.id)).json() as BillingManagementView
    assert.ok(initialView.billing)
    assert.deepEqual(initialView.billing.overage, { enabled: false, monthlyCapPoints: null, spentOveragePoints: 250, remainingOveragePoints: null, revision: 0 })

    // Missing or non-positive cap is rejected when enabling overage
    const badCap = await post({ action: 'overage', accountWorkspaceId: first.id, policy: { enabled: true, monthlyCapPoints: null, expectedRevision: 0 } }, first.id)
    assert.equal(badCap.status, 409)
    assert.deepEqual(await badCap.json(), { error: 'billingOverageCapRequired' })
    const zeroCap = await post({ action: 'overage', accountWorkspaceId: first.id, policy: { enabled: true, monthlyCapPoints: 0, expectedRevision: 0 } }, first.id)
    assert.equal(zeroCap.status, 409)
    assert.deepEqual(await zeroCap.json(), { error: 'billingOverageCapRequired' })

    // Admin without owner authority cannot mutate overage
    actor = admin
    const adminRes = await post({ action: 'overage', accountWorkspaceId: first.id, policy: { enabled: true, monthlyCapPoints: 2500, expectedRevision: 0 } }, first.id)
    assert.equal(adminRes.status, 403)

    // Owner enables overage with positive monthly cap
    actor = owner
    const enabledRes = await post({ action: 'overage', accountWorkspaceId: first.id, policy: { enabled: true, monthlyCapPoints: 2500, expectedRevision: 0 } }, first.id)
    assert.equal(enabledRes.status, 200)
    const enabledView = await enabledRes.json() as OveragePolicyView
    assert.deepEqual(enabledView, { enabled: true, monthlyCapPoints: 2500, spentOveragePoints: 250, remainingOveragePoints: 2250, revision: 1 })

    // Stale revision conflicts
    const staleRes = await post({ action: 'overage', accountWorkspaceId: first.id, policy: { enabled: false, monthlyCapPoints: 2500, expectedRevision: 0 } }, first.id)
    assert.equal(staleRes.status, 409)

    // Audit event recorded
    const audit = (await pool.query(`select action from workspace_audit_events where "workspaceId"=$1 and action='billing.overage_changed'`, [first.id])).rows
    assert.equal(audit.length, 1)
  })
})
