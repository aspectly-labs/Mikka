import assert from 'node:assert/strict'
import { expect } from '@playwright/test'

export const settingsSections = {
  preferences: { title: '通用', reads: () => [{ action: 'preferences.getTimeZoneSetting' }] },
  appearance: { title: '外观' }, account: { title: '账号资料' }, shortcuts: { title: '快捷键' },
  models: { title: '模型与订阅', reads: () => [{ action: 'model-order.getModelOrder' }, { path: '/api/subscriptions' }] },
  integrations: { title: '外部集成', reads: () => [
    { path: '/api/integrations/github' }, { path: '/api/integrations/slack' }, { path: '/api/integrations/linear/status' },
  ] },
  billing: { title: '账单与用量', reads: ({ fixture }) => [
    { path: '/api/workspaces/' + fixture.workspace + '/billing' }, { action: 'usage.getUsage' },
  ] },
  environments: { title: '云端环境', reads: () => [{ action: 'bots.listBotEnvironments' }] },
  computers: { title: '设备', reads: () => [{ action: 'agents.listDevices' }, { action: 'agents.listAgents' }] },
  bots: {
    title: 'Bot 管理',
    async open(page, fixture) {
      const body = page.locator('.settings-shell')
      const configure = name => body.getByRole('button', { name: '配置 ' + name, exact: true })
      await configure(fixture.botName).click()
      await configure('Coordinator').waitFor()
      await expect(body.locator('input[name="publicRole"]')).toHaveValue('Reviews application changes and reports results.')
    },
    reads: ({ id, fixture }) => [
      { action: 'bots.listArchivedOwnBots' }, { path: '/api/' + id + '/' + fixture.bot }, { path: '/api/factory/agent-profiles' },
    ],
  },
  'skills-mcp': { title: '技能与 MCP', reads: ({ fixture, isolatedCatalogBase }) => [
    { path: '/api/skills' }, { path: '/api/skills/search', isolatedCatalogBase }, { path: '/api/integrations/mcp' },
    { path: '/api/integrations/mcp/search' }, { path: '/api/workspaces/' + fixture.workspace + '/mcp-servers' },
  ] },
  threads: { title: '线程' }, general: { title: '工作区常规' },
  members: { title: '成员与角色', reads: () => [{ path: '/api/workspace' }] },
}

// Only after loadEnvironment has validated the local descriptor and deployment.
export function isolatedCatalogScenario(args, environment, mode, env) {
  if (!args.length) return false
  assert.deepEqual(args, ['--isolated-no-skills-identity'], 'Unknown parity scenario')
  assert.equal(mode, 'desktop')
  assert.equal(environment.kind, 'isolated-ci')
  assert.ok(!env.SKILLS_CATALOG_API_TOKEN && !env.SKILLS_SH_TOKEN && !env.VERCEL_OIDC_TOKEN,
    'The isolated catalog scenario requires an environment without a skills identity')
  return true
}

// Observe the renderer's own reads, including successful empty collections
// which would otherwise be indistinguishable from a pending screenshot.
export function settingsReadRequirements(id, fixture, isolatedCatalogBase) {
  if (!Object.hasOwn(settingsSections, id)) throw new Error('PARITY_SETTINGS_SECTION_UNKNOWN')
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(fixture.workspace)) throw new Error('PARITY_SETTINGS_WORKSPACE_INVALID')
  return settingsSections[id].reads?.({ id, fixture, isolatedCatalogBase }) ?? [{ path: '/api/settings/personal' }]
}

export async function settingsReady(page, id, fixture, { linearUnavailable, catalogUnavailable }) {
  const body = page.locator('.settings-shell')
  const text = value => body.getByText(value, { exact: true }).waitFor()
  const button = name => body.getByRole('button', { name, exact: true })
  await body.getByRole('heading', { level: 1, name: settingsSections[id].title, exact: true }).waitFor()
  await expect(button(settingsSections[id].title)).toHaveAttribute('aria-current', 'page')
  switch (id) {
    case 'environments':
      await text('暂无环境')
      await expect(button('新建环境')).toBeEnabled()
      break
    case 'members':
      for (const name of ['Test owner · 当前账号', 'Test peer']) await text(name)
      await expect(body.getByLabel('成员邮箱')).toBeEditable()
      break
    case 'preferences':
      await expect(body.getByLabel('时区')).toContainText('UTC')
      break
    case 'appearance':
      await expect(body.getByRole('button', { name: /^(浅色|深色|系统)$/, pressed: true })).toHaveCount(1)
      await expect(button('浅色')).toBeEnabled()
      for (const name of ['聊天消息字体', 'Diff 视图']) {
        await expect(body.getByRole('group', { name }).getByRole('button', { pressed: true })).toHaveCount(1)
      }
      break
    case 'shortcuts':
      await text('自定义全局快捷键')
      await text('内置导航键')
      await button('恢复默认快捷键').waitFor()
      break
    case 'threads':
      await text('Warp Factory 线程流')
      await text('工作区 Bot · 2')
      await expect(button('管理 Bot')).toBeEnabled()
      break
    case 'account':
      await text(fixture.ownerEmail)
      await expect(button('退出登录')).toBeEnabled()
      break
    case 'integrations':
      for (const name of ['GitHub', 'Slack', 'Linear']) await text(name)
      if (linearUnavailable) await text('当前环境未启用 Linear 同步')
      break
    case 'models':
      await text('已连接模型订阅')
      await text('模型路由')
      await body.getByRole('heading', { name: /^候选模型 · \d+$/ }).waitFor()
      break
    case 'skills-mcp':
      await text('技能目录')
      await expect(body.getByLabel('搜索技能目录')).toBeEditable()
      if (catalogUnavailable) {
        await expect(body.getByLabel('搜索技能目录')).toHaveValue('')
        const alert = body.getByRole('alert')
        await expect(alert.getByText('技能目录未配置访问凭证', { exact: true })).toBeVisible()
        await alert.getByRole('button', { name: '重试', exact: true }).click({ trial: true })
        await button(settingsSections.preferences.title).click({ trial: true })
      }
      await text('暂无 MCP 服务器')
      await expect(body.locator('input[name="botInstructions"]')).toBeEditable()
      break
    case 'computers':
      await text('Review laptop')
      await text('已安装：无 · Agent：Desktop reviewer')
      await text('已禁用')
      break
    case 'general':
      await text('团队工作区 · ' + fixture.workspace)
      await body.getByRole('button').filter({ hasText: fixture.workspaceName }).locator('[aria-label="当前工作区"]').waitFor()
      break
    case 'billing':
      for (const label of ['当前方案', '可用额度余额', '本月线程数', '累计运行时长']) await text(label)
      await expect(body.getByLabel('用量月份')).toBeEnabled()
      break
  }
  await expect(body.getByRole('alert')).toHaveCount(id === 'skills-mcp' && catalogUnavailable ? 1 : 0)
}
