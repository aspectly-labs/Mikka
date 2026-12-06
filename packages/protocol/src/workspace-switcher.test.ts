import { describe, expect, it } from 'vitest'
import { workspaceSwitcherError, workspaceSwitcherSuccess } from './workspace-switcher'

const workspace = { id: '11111111-1111-4111-8111-111111111111', name: 'Personal', kind: 'personal' }
const team = { id: '22222222-2222-4222-8222-222222222222', name: 'Team', kind: 'team' }
const success = {
  workspace,
  live: { ownerId: 'owner', workspaceId: workspace.id },
  currentAccountId: 'owner',
  accounts: [
    { id: 'owner', email: 'owner@example.com', choices: [workspace, team] },
    { id: 'other', email: 'other@example.com', choices: [team] },
  ],
}

describe('workspace switcher wire contract', () => {
  it('accepts the canonical success output', () => {
    expect(workspaceSwitcherSuccess.safeParse(success).success).toBe(true)
  })

  it.each([
    ['top-level', { ...success, extra: true }],
    ['workspace', { ...success, workspace: { ...workspace, extra: true } }],
    ['live', { ...success, live: { ...success.live, extra: true } }],
    ['account', { ...success, accounts: [{ ...success.accounts[0], extra: true }] }],
    ['choice', { ...success, accounts: [{ ...success.accounts[0], choices: [{ ...workspace, extra: true }] }] }],
  ])('rejects an additive %s field before it becomes wire drift', (_name, value) => {
    expect(workspaceSwitcherSuccess.safeParse(value).success).toBe(false)
  })

  it('rejects a currentAccountId that does not identify the first account', () => {
    expect(workspaceSwitcherSuccess.safeParse({ ...success, currentAccountId: 'other' }).success).toBe(false)
  })

  it('rejects malformed workspace kind and missing account choices', () => {
    expect(workspaceSwitcherSuccess.safeParse({ ...success, workspace: { ...workspace, kind: 'legacy' } }).success).toBe(false)
    expect(workspaceSwitcherSuccess.safeParse({ ...success, accounts: [{ id: 'owner', email: 'owner@example.com' }] }).success).toBe(false)
  })

  it('freezes the machine-readable error shape', () => {
    expect(workspaceSwitcherError.safeParse({ error: 'Workspace unavailable', code: 'workspaceAccessDenied' }).success).toBe(true)
    expect(workspaceSwitcherError.safeParse({ error: 'Workspace unavailable', code: 'workspaceAccessDenied', extra: true }).success).toBe(false)
    expect(workspaceSwitcherError.safeParse({ error: 'Workspace unavailable', code: 'unexpected' }).success).toBe(false)
  })
})
