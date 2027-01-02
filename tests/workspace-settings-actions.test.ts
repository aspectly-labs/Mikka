// Server action wrappers for settings › workspace: who they act as, which
// workspace, how failures become codes, and the current-workspace cookie.
import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import type { SQL } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { PgDialect } from 'drizzle-orm/pg-core'
import { teams } from '../lib/db/team-schema'
import { tokenWorkspace } from '../lib/tokens/principal'
import { captureFixtureLiveEffects } from './support/live-runtime'
import { observeCommitEffects } from '../lib/db/commit-effects'

const scheduledLive = captureFixtureLiveEffects()

class WorkspaceError extends Error { constructor(readonly code: string) { super(code) } }
const calls: Array<[string, ...unknown[]]> = []
const workspaceContextCalls: Array<string | undefined> = []
const auditContext = { ip: null, geoCity: null, geoCountry: null, geoRegion: null }
const cookieJar = new Map<string, string>()
let failure: Error | null = null
const actor = { userId: 'admin-1', email: 'a@example.invalid', name: 'A', workspaceId: '11111111-1111-4111-8111-111111111111', role: 'admin' as const }
const environmentId = '33333333-3333-4333-8333-333333333333'
const otherEnvironmentId = '66666666-6666-4666-8666-666666666666'
const teamId = '44444444-4444-4444-8444-444444444444'
const auditId = '55555555-5555-4555-8555-555555555555'
const emptyTeamImpact = { teamId, name: 'Platform', tasks: 0, projects: 0, runs: 0, pullRequests: 0, archivedAt: null, canDelete: true, recovery: 'restore_archive' as const }
const dialect = new PgDialect()
let teamExists = true
let tokenWorkspaceId: string | undefined
let requestHeaders = new Headers()
const respond = <T>(name: string, value: T) => async (...args: unknown[]) => {
  calls.push([name, ...args])
  if (failure) throw failure
  return value
}

let actions: typeof import('../app/actions/workspace-settings')
let teamActions: typeof import('../app/actions/teams')
let botActions: typeof import('../app/actions/bots')
const inserted: Record<string, unknown>[] = []
let defaults = { defaultModel: 'codex' as string | null, defaultRepository: 'acme/app' as string | null }
const client = { async query(command: string) {
  assert.ok(['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command))
  return { command, rows: [] }
} } as unknown as PoolClient
observeCommitEffects(client)
const database = {
  async execute(statement: SQL) {
    const { sql } = dialect.sqlToQuery(statement)
    assert.match(sql, /FROM workspace_setting_values/)
    return { rows: [] }
  },
  session: { client },
  insert: () => ({ values: (row: Record<string, unknown>) => {
    let handled = false
    const pending = Promise.resolve().then(() => { if (!handled) inserted.push(row) })
    return Object.assign(pending, {
      onConflictDoNothing: () => {
        handled = true
        return { returning: async () => {
          if (inserted.some(item => item.id === row.id)) return []
          inserted.push(row)
          return [{ id: row.id }]
        } }
      },
    })
  } }),
  select: () => ({ from: () => ({ where: async (condition: SQL) => {
    const [id, ownerId, workspaceId, name, envId] = dialect.sqlToQuery(condition).params
    const match = inserted.find(row =>
      row.id === id && row.ownerId === ownerId && row.workspaceId === workspaceId
      && row.name === name && row.environmentId === envId)
    return match ? [{ id: match.id, name: match.name, factoryName: match.factoryName, color: match.color, shape: match.shape }] : []
  } }) }),
  async transaction<T>(work: (tx: { session: { client: PoolClient } }) => Promise<T>): Promise<T> {
    const before = inserted.length
    await client.query('BEGIN')
    try {
      const result = await work(database)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      inserted.length = before
      throw error
    }
  },
}

before(async () => {
  mock.module('@/lib/server-runtime/headers', { namedExports: {
    cookies: async () => ({ set: (name: string, value: string) => cookieJar.set(name, value), delete: (name: string) => cookieJar.delete(name), get: (name: string) => cookieJar.has(name) ? { value: cookieJar.get(name) } : undefined }),
    headers: async () => new Headers(requestHeaders),
  } })
  mock.module('@/lib/workspace-access', { namedExports: { WorkspaceError, requireWorkspace: async () => { throw new Error('unexpected') }, loadWorkspaceContext: async (workspaceId?: string) => { workspaceContextCalls.push(workspaceId); return { workspace: { id: workspaceId ?? actor.workspaceId } } } } })
  mock.module('@/lib/coordinator/coordinator-bot', { namedExports: { listOwnerBots: async (ownerId: string, workspaceId: string) => { calls.push(['listOwnerBots', ownerId, workspaceId]); return [{ id: 'bot-in-shown-workspace', name: 'Bot', color: 'encre', shape: 'cercle', coordinator: true }] } } })
  mock.module('@/lib/workspace-admin/current', { namedExports: { currentWorkspaceActor: async (workspaceId?: string) => { calls.push(['currentWorkspaceActor', workspaceId]); return workspaceId ? { ...actor, workspaceId } : actor } } })
  mock.module('@/lib/audit/record', { namedExports: { auditRequestContext: () => ({ ip: null, geoCity: null, geoCountry: null, geoRegion: null }) } })
  mock.module('@/lib/issue-access', { namedExports: { requireUser: async () => ({ id: actor.userId, email: actor.email, name: actor.name, [tokenWorkspace]: tokenWorkspaceId }) } })
  mock.module('@/lib/workspace-db', { namedExports: { workspaceDb: {
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work({
      execute: async (statement: SQL) => {
        const query = dialect.sqlToQuery(statement)
        assert.match(query.sql, /from workspace_environments/)
        assert.ok([environmentId, otherEnvironmentId].includes(query.params[0] as string))
        assert.equal(query.params[1], actor.workspaceId)
        return { rowCount: 1 }
      },
      select: (fields: Record<string, unknown>) => {
        const chain = { from: () => chain, leftJoin: () => chain, where: () => chain, for: async () => 'ownerId' in fields
          ? [{ id: actor.workspaceId, kind: 'team', ownerId: actor.userId }]
          : [{ id: actor.userId, organizationId: null }] }
        return chain
      },
    }),
    select: (fields: Record<string, unknown>) => {
      assert.deepEqual(Object.keys(fields), ['workspaceId'])
      assert.equal(fields.workspaceId, teams.workspaceId)
      return { from: (table: unknown) => {
        assert.equal(table, teams)
        return { where: (condition: SQL) => {
          const query = dialect.sqlToQuery(condition)
          assert.equal(query.sql, '"mikka_teams"."id" = $1')
          assert.deepEqual(query.params, [teamId])
          return { limit: async (count: number) => {
            assert.equal(count, 1)
            calls.push(['teamWorkspace', teamId])
            return teamExists ? [{ workspaceId: actor.workspaceId }] : []
          } }
        } }
      } }
    },
  },
  // task-identity-store reaches this name transitively; settings tests never hit the raw pool.
  workspacePool: { query: () => { throw new Error('Unexpected raw workspace read') } },
  } })
  mock.module('@/lib/workspace-admin/general', { namedExports: {
    updateWorkspaceGeneral: respond('updateWorkspaceGeneral', { id: actor.workspaceId, name: 'New', slug: 'new', icon: null }),
    readWorkspaceGeneral: async (...args: unknown[]) => { calls.push(['readWorkspaceGeneral', ...args]); return { id: args[1], name: 'Old', slug: 'old', icon: null, canEdit: true, canTransfer: true, personal: false } },
    workspaceDeletionImpact: respond('workspaceDeletionImpact', { bots: 3, tasks: 128, teams: 3, purchasedPoints: 1200 }),
    workspaceTransferTargets: respond('workspaceTransferTargets', [{ userId: 'm-1', name: 'Mia', email: 'm@example.invalid' }]),
    transferWorkspaceOwnership: respond('transferWorkspaceOwnership', { owner: { userId: 'm-1', name: 'Mia', email: 'm@example.invalid' }, previousRole: 'member' }),
    deleteWorkspaceData: async (...args: unknown[]) => { calls.push(['deleteWorkspaceData', ...args]); if (failure) throw failure; return { deleted: { bots: 0, threads: 0, tasks: 0, projects: 0, teams: 0, invitations: 0, members: 1 }, nextWorkspaceId: args[2] === 'Last' ? null : '22222222-2222-4222-8222-222222222222' } },
  } })
  mock.module('@/lib/workspace-admin/members', { namedExports: { transferOnSuspend: respond('transferOnSuspend', undefined), releaseDepartingMember: respond('releaseDepartingMember', undefined), restoreReturningMember: respond('restoreReturningMember', undefined), archivedBots: respond('archivedBots', []), takeOverBot: respond('takeOverBot', { bots: 1 }) } })
  mock.module('@/lib/workspace-admin/teams', { namedExports: {
    teamDeletionImpact: respond('teamDeletionImpact', emptyTeamImpact),
    deleteTeamData: respond('deleteTeamData', { deleted: { tasks: 0, projects: 0 }, auditId }),
    archiveTeamData: () => assert.fail('unexpected archive'),
    restoreTeamData: () => assert.fail('unexpected restore'),
    removeTeamGroupingData: () => assert.fail('unexpected grouping removal'),
    readTeamLifecycleAudit: () => assert.fail('unexpected lifecycle audit read'),
    teamLifecycleImpact: () => assert.fail('unexpected lifecycle impact read'),
  } })
  mock.module('@/lib/auth', { namedExports: { auth: { api: { getSession: async () => ({ user: { id: actor.userId, email: actor.email, name: actor.name }, session: { id: 'workspace-fixture-session' } }) } } } })
  // Keep the Bot's fake writes on the same observed transaction as its live registration.
  mock.module('@/lib/db', { namedExports: { pool: { query: async (sql: string, params: unknown[]) => {
    assert.match(sql, /FROM model_order_settings WHERE "ownerId"=\$1 AND "workspaceId"=\$2/)
    assert.deepEqual(params, [actor.userId, actor.workspaceId])
    return { rows: [] }
  } },
    db: { ...database,
      // Keep the shared fixture's BEGIN/COMMIT/rollback semantics while also
      // serving the P3 reads: execute() for workspace_setting_values and the
      // resource_access_policies visibility check on the transaction client.
      async transaction<T>(work: (tx: object) => Promise<T>): Promise<T> {
        const before = inserted.length
        const txClient = { query: async (command: string) => {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command)) return client.query(command)
          assert.match(command, /^SELECT p.visibility FROM resource_access_policies/)
          return { rows: [{ visibility: 'private' }] }
        } } as unknown as PoolClient
        const tx = { ...database, session: { client: txClient } }
        observeCommitEffects(txClient)
        await txClient.query('BEGIN')
        try {
          const result = await work(tx)
          await txClient.query('COMMIT')
          return result
        } catch (error) {
          await txClient.query('ROLLBACK')
          inserted.length = before
          throw error
        }
      } },
    withDatabaseTransaction: (_tx: object, work: () => unknown) => work() } })
  mock.module('@/lib/run-policy-stop', { namedExports: { stopRunsForPolicyChange: respond('stopRunsForPolicyChange', 0) } })
  mock.module('@/lib/workspace-admin/bots', { namedExports: {
    workspaceBotDefaults: async (workspaceId: string) => { calls.push(['workspaceBotDefaults', workspaceId]); return defaults },
    botDefaultOptions: respond('botDefaultOptions', { defaultModel: 'codex', defaultRepository: null, models: ['mikka', 'codex', 'claude'], repositories: ['acme/app'] }),
    saveBotDefaults: respond('saveBotDefaults', { defaultModel: 'claude', defaultRepository: null }),
    workspaceBots: respond('workspaceBots', [{ id: 'b', name: 'Bot', status: 'running', runningThreads: 2 }]),
    BotDefaultsConflictError: class extends WorkspaceError {},
  } })
  actions = await import('../app/actions/workspace-settings')
  botActions = await import('../app/actions/bots')
  teamActions = await import('../app/actions/teams')
})

function reset() { calls.length = 0; workspaceContextCalls.length = 0; cookieJar.clear(); failure = null; teamExists = true; tokenWorkspaceId = undefined; requestHeaders = new Headers(); scheduledLive.length = 0 }
const relevant = () => calls.filter(([name]) => name !== 'currentWorkspaceActor')

test('updateWorkspace delegates the real slug change and audit context to one backend transaction', async () => {
  reset()
  const result = await actions.updateWorkspace({ name: 'New', slug: 'new' })
  assert.deepEqual(result, { id: actor.workspaceId, name: 'New', slug: 'new', icon: null })
  assert.deepEqual(relevant(), [['updateWorkspaceGeneral', actor.userId, actor.workspaceId, { name: 'New', slug: 'new' }, auditContext]])

})

test('updateWorkspace targets the workspace the settings page shows; a rename alone is not audited', async () => {
  reset()
  const other = '33333333-3333-4333-8333-333333333333'
  await actions.updateWorkspace({ name: 'New' }, other)
  assert.deepEqual(calls, [['currentWorkspaceActor', other], ['updateWorkspaceGeneral', actor.userId, other, { name: 'New' }, auditContext]])
})

test('general and deletion impact reads go through the same actor', async () => {
  reset()
  assert.deepEqual(await actions.getWorkspaceGeneral(), { id: actor.workspaceId, name: 'Old', slug: 'old', icon: null, canEdit: true, canTransfer: true, personal: false })
  assert.deepEqual(await actions.getWorkspaceDeletionImpact(actor.workspaceId), { bots: 3, tasks: 128, teams: 3, purchasedPoints: 1200 })
  assert.deepEqual(relevant(), [['readWorkspaceGeneral', actor.userId, actor.workspaceId], ['workspaceDeletionImpact', actor.userId, actor.workspaceId]])
})

test('workspace errors become returned codes; unknown codes become generic', async () => {
  reset()
  failure = new WorkspaceError('workspaceSlugTaken')
  assert.deepEqual(await actions.updateWorkspace({ slug: 'taken' }), { error: 'workspaceSlugTaken', params: undefined })
  failure = new WorkspaceError('some translated sentence')
  assert.deepEqual(await actions.updateWorkspace({ slug: 'taken' }), { error: 'generic', params: undefined })
  failure = new Error('database down')
  await assert.rejects(actions.updateWorkspace({ slug: 'x' }), /database down/, 'programming errors keep propagating')
})

test('deleteWorkspace moves the caller to their next workspace, or clears the cookie', async () => {
  reset()
  cookieJar.set('mikka-workspace', actor.workspaceId)
  const result = await actions.deleteWorkspace(actor.workspaceId, 'Acme')
  assert.equal(result.error, undefined)
  assert.deepEqual(relevant()[0], ['deleteWorkspaceData', actor.userId, actor.workspaceId, 'Acme'])
  assert.equal(cookieJar.get('mikka-workspace'), '22222222-2222-4222-8222-222222222222')
  await actions.deleteWorkspace(actor.workspaceId, 'Last')
  assert.equal(cookieJar.has('mikka-workspace'), false)
  failure = new WorkspaceError('workspaceDeleteNameMismatch')
  cookieJar.set('mikka-workspace', actor.workspaceId)
  assert.deepEqual(await actions.deleteWorkspace(actor.workspaceId, 'x'), { error: 'workspaceDeleteNameMismatch', params: undefined })
  assert.equal(cookieJar.get('mikka-workspace'), actor.workspaceId, 'a refused delete keeps the cookie')
})

test('getTeamDeletionImpact and deleteTeam resolve the canonical workspace before an empty-team deletion', async () => {
  reset()
  tokenWorkspaceId = actor.workspaceId
  assert.deepEqual(await teamActions.getTeamDeletionImpact(teamId), emptyTeamImpact)
  assert.deepEqual(await teamActions.deleteTeam(teamId, 'Platform'), { deleted: { tasks: 0, projects: 0 }, auditId })
  assert.deepEqual(relevant(), [['teamWorkspace', teamId], ['teamDeletionImpact', actor.userId, teamId], ['teamWorkspace', teamId], ['deleteTeamData', actor.userId, teamId, 'Platform']])
  failure = new WorkspaceError('teamDeleteNameMismatch')
  assert.equal((await teamActions.deleteTeam(teamId, 'x')).error, 'teamDeleteNameMismatch')
})

test('deleteTeam preserves the backend refusal for a referenced team without falling back to another lifecycle operation', async () => {
  reset()
  failure = new WorkspaceError('teamDeleteReferenced')
  assert.deepEqual(await teamActions.deleteTeam(teamId, 'Platform'), { error: 'teamDeleteReferenced', params: undefined })
  assert.deepEqual(relevant(), [['teamWorkspace', teamId], ['deleteTeamData', actor.userId, teamId, 'Platform']])
})

test('team lifecycle actions refuse invalid or missing teams before invoking the backend', async () => {
  reset()
  assert.equal((await teamActions.getTeamDeletionImpact('t')).error, 'validationGeneric')
  assert.deepEqual(relevant(), [])
  teamExists = false
  assert.equal((await teamActions.deleteTeam(teamId, 'Platform')).error, 'teamNotFound')
  assert.deepEqual(relevant(), [['teamWorkspace', teamId]])
})

test('team lifecycle actions refuse a PAT bound to a different workspace before invoking the backend', async () => {
  reset()
  tokenWorkspaceId = '33333333-3333-4333-8333-333333333333'
  assert.equal((await teamActions.getTeamDeletionImpact(teamId)).error, 'workspaceAccessDenied')
  assert.equal((await teamActions.deleteTeam(teamId, 'Platform')).error, 'workspaceAccessDenied')
  assert.deepEqual(relevant(), [['teamWorkspace', teamId], ['teamWorkspace', teamId]])
})

test('createBot uses only the workspace model default and keeps the chosen Environment', async () => {
  reset(); inserted.length = 0
  await botActions.createBot({ environmentId, name: 'Scout', color: 'encre', shape: 'cercle' })
  assert.equal(inserted[0].model, 'codex')
  assert.equal(inserted[0].repository, undefined)
  assert.equal(inserted[0].environmentId, environmentId)
  assert.equal(inserted[0].workspaceId, actor.workspaceId)
  await botActions.createBot({ environmentId, name: 'Scout 2', color: 'encre', shape: 'cercle', model: 'mikka' })
  assert.equal(inserted[1].model, 'mikka')
  assert.equal(inserted[1].environmentId, environmentId)
  assert.equal(calls.filter(call => call[0] === 'workspaceBotDefaults').length, 1, 'explicit values skip the defaults read')
  defaults = { defaultModel: null, defaultRepository: null }
  await botActions.createBot({ environmentId, name: 'Scout 3', color: 'encre', shape: 'cercle' })
  assert.equal(inserted[2].model, null)
  await import('../lib/live/notify')
  assert.ok(scheduledLive.length > 0, 'committed Bot creations register live work')
  await assert.rejects(botActions.createBot({ name: 'Bad', color: 'encre', shape: 'cercle', model: 'gpt-x' }), /validationGeneric/)
})

test('createBot rejects an omitted Environment before writing or publishing', async () => {
  reset(); inserted.length = 0
  await assert.rejects(botActions.createBot({ name: 'Scout', shape: 'cercle' }), /botEnvironmentUnavailable/)
  assert.equal(inserted.length, 0)
  assert.equal(scheduledLive.length, 0)
})

test('createBot replays identical Idempotency-Key requests and rejects changed environmentId or malformed keys', async () => {
  const { deriveScopedBotRequestUuid } = await import('../lib/bot-idempotency')
  reset(); inserted.length = 0
  requestHeaders = new Headers({ 'Idempotency-Key': '   ' })
  await assert.rejects(botActions.createBot({ environmentId, name: 'Scout', shape: 'cercle' }), /validationGeneric/)
  assert.equal(inserted.length, 0)

  requestHeaders = new Headers({ 'Idempotency-Key': 'create-bot-retry-1' })
  const first = await botActions.createBot({ environmentId, name: 'Scout', color: 'encre', shape: 'cercle' })
  assert.equal(first.id, deriveScopedBotRequestUuid(actor.userId, actor.workspaceId, 'create-bot-retry-1'))
  assert.equal(inserted.length, 1)
  const liveAfterFirst = scheduledLive.length

  const replayed = await botActions.createBot({ environmentId, name: 'Scout', color: 'encre', shape: 'cercle' })
  assert.deepEqual(replayed, first)
  assert.equal(inserted.length, 1)
  assert.equal(scheduledLive.length, liveAfterFirst)

  await assert.rejects(botActions.createBot({ environmentId: otherEnvironmentId, name: 'Scout', color: 'encre', shape: 'cercle' }), /submissionConflict/)
  await assert.rejects(botActions.createBot({ environmentId, name: 'Scout renamed', color: 'encre', shape: 'cercle' }), /submissionConflict/)
  assert.equal(inserted.length, 1)
})

test('the Bot list for a shown workspace is read from that workspace, not the session active one', async () => {
  reset()
  const shown = '33333333-3333-4333-8333-333333333333'
  assert.deepEqual(await botActions.listBotsForWorkspace(shown), [{ id: 'bot-in-shown-workspace', name: 'Bot', color: 'encre', shape: 'cercle', coordinator: true }])
  assert.deepEqual(await botActions.listBots(shown), [{ id: 'bot-in-shown-workspace', name: 'Bot', color: 'encre', shape: 'cercle', coordinator: true }])
  assert.deepEqual(await botActions.listWorkspaceBots(shown), { bots: [{ id: 'b', name: 'Bot', status: 'running', runningThreads: 2 }] })
  assert.deepEqual(workspaceContextCalls, [shown, shown])
  assert.deepEqual(relevant(), [['listOwnerBots', actor.userId, shown], ['listOwnerBots', actor.userId, shown], ['workspaceBots', shown]])
})

test('bot defaults and workspace bot list actions', async () => {
  reset()
  // 新建 Bot shows the person's own run location and effort; with no settings row yet, the dispatcher's defaults.
  assert.deepEqual(await botActions.getWorkspaceBotDefaults(), {
    defaultModel: 'codex', defaultRepository: null, models: ['mikka', 'codex', 'claude'], repositories: ['acme/app'],
    personal: { location: 'cloud', effort: 'medium' },
  })
  assert.deepEqual(await botActions.updateWorkspaceBotDefaults({ defaultModel: 'claude' }), { defaultModel: 'claude', defaultRepository: null })
  assert.deepEqual(await botActions.listWorkspaceBots(), { bots: [{ id: 'b', name: 'Bot', status: 'running', runningThreads: 2 }] })
  assert.deepEqual(relevant(), [['botDefaultOptions', actor.workspaceId], ['saveBotDefaults', actor.userId, actor.workspaceId, { defaultModel: 'claude' }], ['workspaceBots', actor.workspaceId]])
  failure = new WorkspaceError('botDefaultRepositoryUnavailable')
  assert.equal((await botActions.updateWorkspaceBotDefaults({ defaultRepository: 'x/y' })).error, 'botDefaultRepositoryUnavailable')
})

test('transferWorkspace passes the shown workspace and audit context to its transactional backend', async () => {
  reset()
  const other = '33333333-3333-4333-8333-333333333333'
  assert.deepEqual(await actions.getWorkspaceTransferTargets(other), [{ userId: 'm-1', name: 'Mia', email: 'm@example.invalid' }])
  assert.deepEqual(await actions.transferWorkspace('m-1', other), { owner: { userId: 'm-1', name: 'Mia', email: 'm@example.invalid' } })
  assert.deepEqual(relevant(), [['workspaceTransferTargets', actor.userId, other], ['transferWorkspaceOwnership', actor.userId, other, 'm-1', auditContext]])
  failure = new WorkspaceError('workspaceTransferTargetInvalid')
  assert.deepEqual(await actions.transferWorkspace('m-1', other), { error: 'workspaceTransferTargetInvalid', params: undefined })
})
