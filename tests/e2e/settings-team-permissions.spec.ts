import { randomBytes, randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { Pool } from 'pg'
import { decode, DESKTOP_RPC_VERSION, encode } from '../../lib/desktop-rpc/wire'
import { test, expect, register, registerInTeam, seedTeamWorkspace, app, browserClientHeaders, parseBrowserRpc, watchRuntime } from './fixtures'
import { attachLightDark } from './settings-v4-shots'

let pool: Pool | null = null
const db = () => pool ??= new Pool({ connectionString: process.env.E2E_DATABASE_URL, max: 1 })
test.afterAll(async () => { await pool?.end() })

async function addMember(workspace: string, email: string) {
  const result = await db().query(`INSERT INTO mikka_workspace_members ("workspaceId", "userId", name, email, role)
    SELECT $1, id, name, lower(email), 'member' FROM "user" WHERE lower(email) = lower($2)`, [workspace, email])
  expect(result.rowCount).toBe(1)
}

// N4 团队权限 (Figma 554:8760) › 允许使用的应用 against the real policy table.
test('管理员可以禁止某个应用，刷新后保持', async ({ page }, testInfo) => {
  await registerInTeam(page, '/settings?section=permissions')
  await expect(page.getByRole('heading', { level: 1, name: '团队权限' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: '允许使用的应用' })).toBeVisible()
  // The same 允许 / 禁止 segmented control as 电脑操作 (settings evaluation P2).
  const slack = page.getByRole('group', { name: 'Slack', exact: true })
  await expect(slack.getByRole('button', { name: '允许', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await attachLightDark(page, testInfo, 'team-permissions')

  await slack.getByRole('button', { name: '禁止', exact: true }).click()
  await expect(slack.getByRole('button', { name: '禁止', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await expect(slack.getByRole('button', { name: '禁止', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('group', { name: 'Gmail', exact: true }).getByRole('button', { name: '允许', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await attachLightDark(page, testInfo, 'team-permissions-slack-blocked')
})

test('管理员决定成员能否使用自己的订阅和 API Key，成员只能读取', async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin
  const signUp = async (client: APIRequestContext) => {
    const email = `e2e-${randomUUID()}@example.com`
    const response = await client.post(app('/api/auth/sign-up/email'), {
      headers: { origin }, data: { email, password: randomBytes(32).toString('base64url'), name: '回归测试成员' },
    })
    expect(response.ok()).toBeTruthy()
    return email
  }
  const admin = page.request, member = request
  await signUp(admin)
  const workspace = await seedTeamWorkspace(page)
  await addMember(workspace, await signUp(member))

  const policy = async (client: APIRequestContext, allowed?: boolean) => {
    const action = allowed === undefined ? 'personal-policy.getSharePolicy' : 'personal-policy.updateSharePolicy'
    const response = await client.post(app('/api/rpc'), {
      headers: { origin, 'x-mikka-rpc': '1' },
      data: { version: DESKTOP_RPC_VERSION, action, args: encode(allowed === undefined ? [workspace] : [allowed, workspace]) },
    })
    expect(response.status()).toBe(200)
    const envelope = await response.json()
    expect(envelope).toMatchObject({ version: DESKTOP_RPC_VERSION, ok: true })
    return decode(envelope.result)
  }
  expect(await policy(admin)).toEqual({ allowed: true, canEdit: true })
  expect(await policy(admin, false)).toEqual({ allowed: false, canEdit: true })
  expect(await policy(member)).toEqual({ allowed: false, canEdit: false })
  expect(await policy(member, true)).toMatchObject({ error: 'workspaceAccessDenied' })
  const stored = await db().query('SELECT subscriptions FROM workspace_personal_policies WHERE "workspaceId"=$1', [workspace])
  expect(stored.rows).toEqual([{ subscriptions: false }])
  expect(await policy(admin, true)).toEqual({ allowed: true, canEdit: true })
  expect(await policy(member)).toEqual({ allowed: true, canEdit: false })
})

test('非管理员成员没有团队权限的允许/禁止，直接调用写接口被拒绝', async ({ page, browser, baseURL }) => {
  await register(page, '/')
  const workspace = await seedTeamWorkspace(page)
  await page.goto(app(`/settings?section=permissions&workspace=${workspace}`))
  const slack = page.getByRole('group', { name: 'Slack', exact: true })
  const [appWrite] = await Promise.all([
    page.waitForRequest(request => parseBrowserRpc(request)?.action === 'app-policy.updateAppPolicy'),
    slack.getByRole('button', { name: '禁止', exact: true }).click(),
  ])
  await expect(slack.getByRole('button', { name: '禁止', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await slack.getByRole('button', { name: '允许', exact: true }).click()
  await expect(slack.getByRole('button', { name: '允许', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const slackAccess = async () => (await db().query('SELECT access FROM workspace_app_policies WHERE "workspaceId"=$1 AND app=$2', [workspace, 'slack'])).rows
  expect(await slackAccess()).toEqual([{ access: 'allow' }])

  const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: browserClientHeaders() })
  const errors = watchRuntime(memberContext)
  try {
    const memberPage = await memberContext.newPage()
    const { email } = await register(memberPage, '/')
    await addMember(workspace, email)

    await memberPage.goto(app(`/settings?section=permissions&workspace=${workspace}`))
    await expect(memberPage.getByRole('heading', { level: 2, name: '设置' })).toBeVisible()
    await expect(memberPage.getByRole('link', { name: '团队权限', exact: true })).toHaveCount(0)
    await expect(memberPage.getByRole('button', { name: /^(允许|禁止)$/ })).toHaveCount(0)
    await expect(memberPage.getByRole('group', { name: 'Slack', exact: true })).toHaveCount(0)

    const response = await memberPage.request.post(appWrite.url(), {
      headers: { 'x-mikka-rpc': '1', 'content-type': 'application/json', origin: new URL(appWrite.url()).origin },
      data: appWrite.postDataBuffer()!,
    })
    expect(response.status()).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, result: { error: 'workspaceAccessDenied' } })
    expect(await slackAccess()).toEqual([{ access: 'allow' }])
    expect(errors).toEqual([])
  } finally {
    await memberContext.close()
  }
})

