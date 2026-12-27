import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { decode, DESKTOP_RPC_VERSION, encode } from '../../lib/desktop-rpc/wire'
import { recordAuthenticationSecrets } from '../../scripts/test-accounts/session.mjs'
import { app } from '../e2e/fixtures'
import { expect, test } from './accounts'
import { assertMvpEnvironment, MVP_ORIGIN } from './isolated-env.mjs'

assertMvpEnvironment()

async function rpc<T>(page: Page, action: string, ...args: unknown[]): Promise<T> {
  const response = await page.request.post(app('/api/rpc'), {
    headers: { origin: MVP_ORIGIN, 'x-mikka-rpc': '1' },
    data: { version: DESKTOP_RPC_VERSION, action, args: encode(args) },
  })
  expect(response.status(), `${action} transport status`).toBe(200)
  const envelope = await response.json()
  expect(envelope.ok === true && envelope.version === DESKTOP_RPC_VERSION, `${action} RPC envelope`).toBe(true)
  return decode(envelope.result) as T
}

async function sessionIdentity(page: Page, userId: string) {
  const response = await page.request.get(app('/api/auth/get-session?disableCookieCache=true'))
  expect(response.status()).toBe(200)
  const identity = await response.json()
  expect(identity.user?.id === userId, 'the same signed-in peer must still own this browser session').toBe(true)
  const id = identity.session?.id
  const email = identity.user?.email
  if (typeof id !== 'string' || !id || typeof email !== 'string' || !email) throw new Error('Authenticated browser identity is missing')
  return { id, email: email.toLowerCase() }
}

async function assertWorkspace(page: Page, workspaceId: string, role: 'admin' | 'member') {
  const response = await page.request.get(app(`/api/workspace?workspace=${workspaceId}`))
  expect(response.status()).toBe(200)
  const workspace = await response.json()
  expect({ id: workspace.workspace?.id, role: workspace.role }).toEqual({ id: workspaceId, role })
}

async function changeMemberAccess(owner: Page, email: string, status: 'suspended' | 'active') {
  const row = owner.getByRole('row').filter({ hasText: email })
  await row.getByRole('button', { name: /^(管理 |Manage )/ }).click()
  const name = status === 'suspended' ? /^(停用成员|Suspend member)$/ : /^(恢复成员|Restore member)$/
  await owner.getByRole('menuitem', { name }).click()
  const confirmation = owner.getByRole('group', { name: /^(确认更新成员权限？|Update this member's access\?)$/ })
  await confirmation.getByRole('button', { name: /^(确认更新|Update)$/ }).click()
  await expect(confirmation).toHaveCount(0)
  const suspended = row.getByText(/^(已停用|Suspended)$/)
  if (status === 'suspended') await expect(suspended).toBeVisible()
  else await expect(suspended).toHaveCount(0)
}

test('Restoring membership reopens the same task for the same signed-in browser session', { tag: '@journey' }, async ({ testAccounts }) => {
  const { owner, peer, scope } = testAccounts
  const marker = `membership-${randomUUID()}`
  const title = `Membership recovery ${marker}`
  const description = `Workspace document ${marker}`
  const initialSession = await sessionIdentity(peer.page, scope.peer.userId)
  const created = await rpc<{ ok: boolean; data: { workspaceId: string } }>(owner.page, 'workspace.createWorkspace', { name: marker, slug: marker })
  expect(created.ok).toBe(true)
  const { workspaceId } = created.data
  await assertWorkspace(owner.page, workspaceId, 'admin')
  // semantic-lint-allow: no-direct-tenant-sql — authenticated RPC action key with server-enforced task workspace scope
  const task = await rpc<{ issue?: { id: string; workspaceId: string } }>(owner.page, 'issues.saveIssue', {
    title,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: description }] }] },
    status: 'todo', priority: 'normal',
  })
  if (!task.issue) throw new Error('Workspace task creation did not return a task')
  const { issue } = task
  expect(issue.workspaceId).toBe(workspaceId)

  const invited = await rpc<{ ok: boolean; data: { path: string }[] }>(owner.page, 'workspace.createWorkspaceInvitation', {
    workspaceId, emails: [initialSession.email], role: 'member',
  })
  expect(invited.ok).toBe(true)
  const token = /^\/invite\/([a-f0-9]{64})$/.exec(invited.data[0]?.path ?? '')?.[1]
  if (!token) throw new Error('Workspace invitation is missing')
  await recordAuthenticationSecrets([token])
  const accepted = await rpc<{ ok: boolean; data: { workspaceId: string } }>(peer.page, 'workspace.acceptWorkspaceInvitation', token)
  expect(accepted.ok).toBe(true)
  expect(accepted.data.workspaceId).toBe(workspaceId)

  const taskUrl = app(`/?workspace=${workspaceId}&issue=${issue.id}`)
  const taskHeading = peer.page.getByRole('heading', { name: title, exact: true })
  const denial = peer.page.getByRole('heading', { name: /^(无法获取所属工作区|Workspace unavailable)$/ })
  const expectTask = async () => {
    await expect(taskHeading).toBeVisible()
    await expect(peer.page.getByText(description, { exact: true })).toBeVisible()
    await expect(peer.page).toHaveURL(url => url.searchParams.get('workspace') === workspaceId && url.searchParams.get('issue') === issue.id)
    await assertWorkspace(peer.page, workspaceId, 'member')
    expect((await sessionIdentity(peer.page, scope.peer.userId)).id === initialSession.id, 'task access must use the original browser session').toBe(true)
  }
  await peer.page.goto(taskUrl)
  await expectTask()

  await owner.page.goto(app(`/settings/members?workspace=${workspaceId}`))
  await changeMemberAccess(owner.page, initialSession.email, 'suspended')
  await peer.page.goto(taskUrl)
  await expect(denial).toBeVisible()
  await expect(peer.page).toHaveURL(url => url.searchParams.get('workspace') === workspaceId && url.searchParams.get('issue') === issue.id)
  await expect(peer.page.locator('body')).not.toContainText(title)
  await expect(peer.page.locator('body')).not.toContainText(description)
  expect((await peer.page.request.get(app(`/api/workspace?workspace=${workspaceId}`))).status()).toBe(403)
  expect((await sessionIdentity(peer.page, scope.peer.userId)).id === initialSession.id, 'workspace denial must leave the original session signed in').toBe(true)
  await assertWorkspace(owner.page, workspaceId, 'admin')

  await changeMemberAccess(owner.page, initialSession.email, 'active')
  await peer.page.getByRole('button', { name: /^(重试|Retry)$/ }).click()
  await expectTask()
  await expect(denial).toHaveCount(0)
})
