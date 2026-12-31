import test from 'node:test'
import assert from 'node:assert/strict'

import type { MenuItemConstructorOptions } from 'electron'
import { trayMenu, traySummary, trayTitle } from './tray.ts'

function build(state: Parameters<typeof trayMenu>[0], locale = 'zh-CN') {
  const opened: string[] = []
  const calls: string[] = []
  const menu = trayMenu(state, locale, {
    openHref: href => { opened.push(href) },
    newThread: () => { calls.push('new') },
    openApp: () => { calls.push('open') },
  })
  return { menu, opened, calls }
}
const labels = (menu: MenuItemConstructorOptions[]) => menu.map(item => item.type === 'separator' ? '—' : item.label)
const click = (item: MenuItemConstructorOptions) => (item.click as unknown as () => void)()

test('the tray lists the waiting count, recent threads, New Thread, Open and Quit, as Capy and Codex do', () => {
  const threads = Array.from({ length: 6 }, (_, index) => ({ title: `Thread ${index + 1}`, href: `/?view=thread%3A00000000-0000-4000-8000-00000000000${index + 1}` }))
  const { menu, opened, calls } = build({ signedIn: true, waiting: 2, threads: threads.slice(0, 5), hasMore: true })
  assert.deepEqual(labels(menu), ['2 项待处理', '—', '最近线程', 'Thread 1', 'Thread 2', 'Thread 3', 'Thread 4', 'Thread 5', '查看全部线程…', '—', '新建线程', '—', '打开 Mikka', '—', '退出 Mikka'])
  assert.equal(menu[2]!.enabled, false)
  click(menu[0]!)
  click(menu[3]!)
  click(menu[8]!)
  assert.deepEqual(opened, ['/?view=inbox', threads[0]!.href, '/?view=threads'])
  click(menu[10]!)
  click(menu[12]!)
  assert.deepEqual(calls, ['new', 'open'])
  assert.equal(menu.at(-1)!.role, 'quit')
})

test('signed out, loading and empty trays say so; nothing waiting shows no count', () => {
  assert.deepEqual(labels(build({ signedIn: false, waiting: 3, threads: null, hasMore: false }).menu).slice(0, 1), ['登录后查看线程'])
  assert.deepEqual(labels(build({ signedIn: true, waiting: 0, threads: null, hasMore: false }).menu).slice(0, 1), ['正在加载线程…'])
  assert.deepEqual(labels(build({ signedIn: true, waiting: 0, threads: [], hasMore: false }, 'en').menu), ['No recent threads', '—', 'New Thread', '—', 'Open Mikka', '—', 'Quit Mikka'])
  const hidden = build({ signedIn: true, waiting: 0, threads: [], hasMore: true })
  assert.equal(hidden.menu[0]!.label, '查看全部线程…')
  click(hidden.menu[0]!)
  assert.deepEqual(hidden.opened, ['/?view=threads'])
  assert.equal(labels(build({ signedIn: true, waiting: 1, threads: [], hasMore: false }, 'en').menu)[0], '1 pending item')
})

test('titles are cut at 48 characters and an empty one reads as untitled', () => {
  assert.equal(trayTitle('x'.repeat(60), 'Untitled thread'), `${'x'.repeat(47)}…`)
  assert.equal(trayTitle('  ', 'Untitled thread'), 'Untitled thread')
})

test('traySummary computes live Dock badge, menu bar title, tooltip, and active thread menu item cleanly', () => {
  const signedOut = traySummary({ signedIn: false, waiting: 4, activeCount: 2, threads: null, hasMore: false }, 'en')
  assert.deepEqual(signedOut, { waiting: 0, active: 0, badgeCount: 0, title: '', tooltip: 'Mikka' })

  const activeOnly = traySummary({ signedIn: true, waiting: 0, activeCount: 3, threads: [], hasMore: false }, 'en')
  assert.deepEqual(activeOnly, { waiting: 0, active: 3, badgeCount: 0, title: '• 3', tooltip: 'Mikka — 3 active threads' })

  const both = traySummary({ signedIn: true, waiting: 2, activeRuns: 1, threads: [], hasMore: false }, 'zh-CN')
  assert.deepEqual(both, { waiting: 2, active: 1, badgeCount: 2, title: '2', tooltip: 'Mikka — 2 项待处理 · 1 个运行中' })

  const { menu, opened } = build({ signedIn: true, waiting: 1, activeCount: 2, threads: [], hasMore: false }, 'en')
  assert.deepEqual(labels(menu).slice(0, 3), ['1 pending item', '2 active threads', '—'])
  click(menu[0]!)
  click(menu[1]!)
  assert.deepEqual(opened, ['/?view=inbox', '/?view=threads'])
})
