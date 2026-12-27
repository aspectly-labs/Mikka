import test from 'node:test'
import assert from 'node:assert/strict'

import type { MenuItemConstructorOptions } from 'electron'
import type { DesktopMenuCommand } from '@mikka/protocol/bridge'
import { applicationMenu, unresponsiveChoice, unresponsiveCopy, type ApplicationMenuOptions } from './window-menu.ts'

test('New Window uses the standard shortcut and invokes only the supplied opener', () => {
  const { template, calls } = build('darwin')
  const item = find(template, 'mikka-new-window')
  assert.equal(item.label, 'New Window')
  assert.equal(item.accelerator, 'CommandOrControl+Shift+N')
  assert.deepEqual(calls, [])
  click(item)
  assert.deepEqual(calls, ['newWindow'])
})

test('native menu labels follow the selected locale', () => {
  const { template: zh } = build('win32', { locale: 'zh-CN' })
  assert.deepEqual(zh.map(item => item.label), ['文件', '编辑', '视图', '历史', '窗口', '帮助'])
  assert.equal(find(zh, 'mikka-new-thread').label, '新建线程')
  assert.equal(find(zh, 'mikka-close-other-tabs').label, '关闭其他标签页')
  assert.equal(find(zh, 'mikka-select-tab-3').label, '标签页 3')
  assert.equal(find(build('darwin', { locale: 'zh-Hans' }).template, 'mikka-new-window').label, '新建窗口')
  const { template: en } = build('darwin')
  assert.equal(find(en, 'mikka-settings').label, 'Settings…')
  assert.equal(find(en, 'mikka-reopen-tab').label, 'Reopen closed tab')
})

function build(platform: NodeJS.Platform, overrides: Partial<ApplicationMenuOptions> = {}) {
  const sent: DesktopMenuCommand[] = []
  const calls: string[] = []
  const template = applicationMenu({
    platform, locale: 'en-US', appName: 'Mikka', packaged: true,
    command: command => { sent.push(command) },
    closeTab: () => { calls.push('closeTab') },
    newWindow: () => { calls.push('newWindow') },
    reload: () => { calls.push('reload') },
    checkForUpdates: () => { calls.push('updates') },
    openWebsite: () => { calls.push('website') },
    showLogs: () => { calls.push('logs') },
    zoomItems: [{ role: 'resetZoom' }],
    ...overrides,
  })
  return { template, sent, calls }
}

function items(template: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap(item => Array.isArray(item.submenu) ? [item, ...items(item.submenu)] : [item])
}

function find(template: readonly MenuItemConstructorOptions[], id: string): MenuItemConstructorOptions {
  const item = items(template).find(entry => entry.id === id)
  assert.ok(item, `no menu item ${id}`)
  return item
}

const click = (item: MenuItemConstructorOptions) => (item.click as unknown as () => void)()

test('macOS menu bar: app menu with Settings…, File, Edit, View, History, Window, Help', () => {
  const { template } = build('darwin')
  assert.deepEqual(template.map(item => item.label ?? item.role), ['Mikka', 'File', 'Edit', 'View', 'History', 'Window', 'Help'])
  const appMenu = template[0].submenu as MenuItemConstructorOptions[]
  assert.ok(appMenu.some(item => item.id === 'mikka-settings' && item.accelerator === 'CommandOrControl+,'))
  assert.ok(appMenu.some(item => item.id === 'mikka-check-for-updates'))
})

test('Windows and Linux keep Settings and Quit in File and updates in Help', () => {
  const { template } = build('win32')
  assert.deepEqual(template.map(item => item.label ?? item.role), ['File', 'Edit', 'View', 'History', 'Window', 'Help'])
  assert.equal(find(template, 'mikka-settings').accelerator, 'CommandOrControl+,')
  assert.ok(find(template, 'mikka-check-for-updates'))
})

test('tab and history commands are menu accelerators sent to the focused window, so they work in a text field', () => {
  const { template, sent, calls } = build('darwin')
  const expectations: [string, string, DesktopMenuCommand][] = [
    ['mikka-new-tab', 'CommandOrControl+T', { type: 'tab.new' }],
    ['mikka-reopen-tab', 'CommandOrControl+Shift+T', { type: 'tab.reopen' }],
    ['mikka-close-other-tabs', 'CommandOrControl+Alt+W', { type: 'tab.closeOthers' }],
    ['mikka-copy-url', 'CommandOrControl+L', { type: 'tab.copyUrl' }],
    ['mikka-copy-url-alias', 'CommandOrControl+Shift+C', { type: 'tab.copyUrl' }],
    ['mikka-back', 'CommandOrControl+[', { type: 'history.back' }],
    ['mikka-forward', 'CommandOrControl+]', { type: 'history.forward' }],
    ['mikka-next-tab', 'Control+Tab', { type: 'tab.next' }],
    ['mikka-previous-tab', 'Control+Shift+Tab', { type: 'tab.previous' }],
    ['mikka-new-thread', 'CommandOrControl+Shift+O', { type: 'thread.new' }],
    ['mikka-settings', 'CommandOrControl+,', { type: 'settings.open' }],
  ]
  for (const [id, accelerator, command] of expectations) {
    const item = find(template, id)
    assert.equal(item.accelerator, accelerator, id)
    click(item)
    assert.deepEqual(sent.at(-1), command, id)
  }
  // ⌘W goes through main, which closes a child window instead of a tab.
  const close = find(template, 'mikka-close-tab')
  assert.equal(close.accelerator, 'CommandOrControl+W')
  click(close)
  assert.deepEqual(calls, ['closeTab'])
  click(find(template, 'mikka-duplicate-tab'))
  assert.deepEqual(sent.at(-1), { type: 'tab.duplicate' })
})

test('⌘1–⌘9 select tabs; aliases stay hidden but keep working', () => {
  const { template, sent } = build('darwin')
  for (let index = 1; index <= 9; index++) {
    const item = find(template, `mikka-select-tab-${index}`)
    assert.equal(item.accelerator, `CommandOrControl+${index}`)
    assert.equal(item.visible, false)
    assert.equal(item.acceleratorWorksWhenHidden, true)
    click(item)
    assert.deepEqual(sent.at(-1), { type: 'tab.select', index })
  }
  const alias = find(template, 'mikka-next-tab-alias')
  assert.equal(alias.accelerator, 'CommandOrControl+Alt+Right')
  assert.equal(alias.visible, false)
})

test('no two menu items claim the same shortcut', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const accelerators = items(build(platform).template).flatMap(item => item.accelerator ?? [])
    assert.deepEqual(accelerators.filter((value, index) => accelerators.indexOf(value) !== index), [], platform)
  }
})

test('development builds have no update item', () => {
  const { template } = build('darwin', { packaged: false })
  assert.throws(() => find(template, 'mikka-check-for-updates'))
})

test('the not-responding dialog offers wait, reload, logs and quit in that order', () => {
  assert.deepEqual(unresponsiveCopy('zh-CN').buttons, ['继续等待', '重新加载', '查看日志', '退出'])
  assert.equal(unresponsiveCopy('en').message, 'Mikka is not responding')
  assert.equal(unresponsiveChoice(0), 'wait')
  assert.equal(unresponsiveChoice(1), 'reload')
  assert.equal(unresponsiveChoice(2), 'logs')
  assert.equal(unresponsiveChoice(3), 'quit')
  assert.equal(unresponsiveChoice(-1), 'wait')
})
