import { test, expect, register, rail, openCreateIssue, expectItems } from './fixtures'

for (const { platform, modifier } of [
  { platform: 'macOS', modifier: '⌘' },
  { platform: 'Windows', modifier: 'Ctrl' },
  { platform: 'Linux', modifier: 'Ctrl' },
]) {
  test(`${platform} 自动识别设备，每个快捷键使用独立键帽`, async ({ page }) => {
    await page.addInitScript(platformName => {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: platformName } })
    }, platform)
    await register(page)
    await page.getByRole('button', { name: '工作区菜单', exact: true }).click()
    // In the avatar menu the shortcut is one quiet text hint, not keycaps (R-75).
    const settings = page.getByRole('menu', { name: '工作区菜单', exact: true }).getByRole('menuitem', { name: '设置', exact: true })
    await expect(settings.locator('[data-slot="kbd"]')).toHaveCount(0)
    await expect(settings.locator('[data-slot="dropdown-menu-shortcut"]')).toHaveText(modifier === '⌘' ? '⌘,' : 'Ctrl+,')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '全局搜索', exact: true }).locator('[data-slot="kbd"]')).toHaveCount(2)
    await expectItems(page.getByRole('button', { name: '全局搜索', exact: true }).locator('[data-slot="kbd"]'), [modifier, 'K'])
    await rail(page, '任务').click()
    const create = await openCreateIssue(page)
    await expect(create.getByRole('button', { name: '创建任务', exact: true })).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '全局搜索', exact: true }).focus()
    await page.keyboard.press(platform === 'macOS' ? 'Meta+,' : 'Control+,')
    await expect(page).toHaveURL(/\/settings/)
  })
}

test('KBD 提示匹配真实快捷键，输入内容不会误触新建或设置', async ({ page }) => {
  await register(page)
  await page.getByRole('button', { name: '工作区菜单', exact: true }).click()
  const settings = page.getByRole('menu', { name: '工作区菜单', exact: true }).getByRole('menuitem', { name: '设置', exact: true })
  const apple = await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || navigator.userAgent))
  await expect(settings).toHaveAttribute('aria-keyshortcuts', 'Control+, Meta+,')
  await expect(settings.locator('[data-slot="dropdown-menu-shortcut"]')).toHaveText(apple ? '⌘,' : 'Ctrl+,')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: '全局搜索', exact: true })
  await expect(search).toBeVisible()
  await search.getByRole('combobox', { name: '全局搜索', exact: true }).fill('c')
  await page.keyboard.press('Control+,')
  await expect(search).toBeVisible()
  await expect(page.getByRole('dialog', { name: '新建任务', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '全局搜索', exact: true }).focus()
  await page.keyboard.press('c')
  const create = page.getByRole('dialog', { name: '新建任务', exact: true })
  await expect(create).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '全局搜索', exact: true }).focus()
  await page.keyboard.press('Control+,')
  await expect(page).toHaveURL(/\/settings/)
})
