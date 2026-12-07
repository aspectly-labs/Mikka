import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { workspaceSwitcherSuccess } from '@mikka/protocol/workspace-switcher'

const workspace = { id: '11111111-1111-4111-8111-111111111111', name: 'Personal', kind: 'personal' as const }
const team = { id: '22222222-2222-4222-8222-222222222222', name: 'Team', kind: 'team' as const }
let loadWorkspaceSwitcher: typeof import('./workspace-switcher').loadWorkspaceSwitcher

before(async () => {
  mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers() } })
  mock.module('@/lib/auth', { namedExports: { auth: { api: { listDeviceSessions: async () => [
    { user: { id: 'current', email: 'current@example.com' } },
    { user: { id: 'second', email: 'second@example.com' } },
    { user: { id: 'third', email: 'third@example.com' } },
  ] } } } })
  mock.module('@/lib/workspace-db', { namedExports: { workspaceDb: { select: () => ({
    from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: async () => [team] }) }) }),
  }) } } })
  mock.module('@/lib/workspace-access', { namedExports: { loadWorkspaceContext: async () => ({
    workspace, choices: [workspace, team], currentUserId: 'current', currentUser: { name: 'Current', email: 'current@example.com', image: null },
  }) } })
  mock.module('@/lib/live/list-read-server', { namedExports: { ownerListRead: async () => ({ ownerId: 'current', workspaceId: workspace.id }) } })
  ;({ loadWorkspaceSwitcher } = await import('./workspace-switcher'))
})

test('workspace switcher freezes current-account identity and device account ordering', async () => {
  const result = await loadWorkspaceSwitcher()
  assert.equal(result.currentAccountId, 'current')
  assert.deepEqual(result.accounts.map(account => account.id), ['current', 'second', 'third'])
  assert.equal(workspaceSwitcherSuccess.safeParse(result).success, true)
})
