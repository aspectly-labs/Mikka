// The tray / menu bar menu (decision C6), as Capy's tray: recent threads with View all
// threads…, New Thread, then Quit; plus the inbox count and Open Mikka (Codex's tray
// "Open {appName}"). Kept free of Electron so the template is unit-testable; index.ts owns the Tray.

import type { MenuItemConstructorOptions } from 'electron'
import type { DesktopTrayState } from '@mikka/protocol/bridge'

/** Capy lists five recent threads and cuts a title at 48 characters. */
const TRAY_THREADS = 5
const TITLE_MAX = 48

export function trayCopy(locale: string) {
  return locale.toLowerCase().startsWith('zh')
    ? {
      tooltip: 'Mikka',
      waiting: (count: number) => `${count} 项待处理`,
      active: (count: number) => `${count} 个运行中`,
      recent: '最近线程',
      loading: '正在加载线程…',
      signIn: '登录后查看线程',
      none: '没有最近的线程',
      untitled: '未命名线程',
      viewAll: '查看全部线程…',
      newThread: '新建线程',
      open: '打开 Mikka',
      quit: '退出 Mikka',
    }
    : {
      tooltip: 'Mikka',
      waiting: (count: number) => `${count} pending ${count === 1 ? 'item' : 'items'}`,
      active: (count: number) => `${count} active ${count === 1 ? 'thread' : 'threads'}`,
      recent: 'Recent threads',
      loading: 'Loading threads…',
      signIn: 'Sign in to see your threads',
      none: 'No recent threads',
      untitled: 'Untitled thread',
      viewAll: 'View all threads…',
      newThread: 'New Thread',
      open: 'Open Mikka',
      quit: 'Quit Mikka',
    }
}

export interface TrayActions {
  factory?: MenuItemConstructorOptions
  /** Shows the main window on an in-app page. */
  openHref(href: string): void
  newThread(): void
  openApp(): void
}

export interface TraySummary {
  waiting: number
  active: number
  badgeCount: number
  title: string
  tooltip: string
}

const INBOX_HREF = '/?view=inbox'
const THREADS_HREF = '/?view=threads'

export function trayActiveCount(state: DesktopTrayState): number {
  return Math.min(9_999, Math.max(0, state.activeCount ?? state.activeRuns ?? 0))
}

export function traySummary(state: DesktopTrayState, locale: string): TraySummary {
  const copy = trayCopy(locale)
  const waiting = state.signedIn ? Math.min(9_999, Math.max(0, state.waiting)) : 0
  const active = state.signedIn ? trayActiveCount(state) : 0
  const parts: string[] = []
  if (waiting > 0) parts.push(copy.waiting(waiting))
  if (active > 0) parts.push(copy.active(active))
  return {
    waiting,
    active,
    badgeCount: waiting,
    title: waiting > 0 ? String(waiting) : active > 0 ? `• ${active}` : '',
    tooltip: parts.length ? `${copy.tooltip} — ${parts.join(' · ')}` : copy.tooltip,
  }
}

export function trayTitle(title: string, untitled: string): string {
  const name = title.trim() || untitled
  return name.length > TITLE_MAX ? `${name.slice(0, TITLE_MAX - 1)}…` : name
}

export function trayMenu(state: DesktopTrayState, locale: string, actions: TrayActions): MenuItemConstructorOptions[] {
  const copy = trayCopy(locale)
  const summary = traySummary(state, locale)
  const threads = state.threads?.slice(0, TRAY_THREADS) ?? null
  const recent: MenuItemConstructorOptions[] = !state.signedIn
    ? [{ label: copy.signIn, enabled: false }]
    : threads === null
      ? [{ label: copy.loading, enabled: false }]
      : threads.length === 0 && !state.hasMore
        ? [{ label: copy.none, enabled: false }]
        : [
          ...(threads.length ? [{ label: copy.recent, enabled: false }] : []),
          ...threads.map(thread => ({ label: trayTitle(thread.title, copy.untitled), click: () => actions.openHref(thread.href) })),
          ...(state.hasMore || (state.threads?.length ?? 0) > threads.length ? [{ label: copy.viewAll, click: () => actions.openHref(THREADS_HREF) }] : []),
        ]
  const summaryItems: MenuItemConstructorOptions[] = [
    ...(summary.waiting > 0 ? [{ label: copy.waiting(summary.waiting), click: () => actions.openHref(INBOX_HREF) }] : []),
    ...(summary.active > 0 ? [{ label: copy.active(summary.active), click: () => actions.openHref(THREADS_HREF) }] : []),
  ]
  return [
    ...(summaryItems.length ? [...summaryItems, { type: 'separator' } as const] : []),
    ...recent,
    { type: 'separator' },
    { label: copy.newThread, click: actions.newThread },
    { type: 'separator' },
    { label: copy.open, click: actions.openApp },
    ...(actions.factory ? [actions.factory] : []),
    { type: 'separator' },
    { label: copy.quit, role: 'quit' },
  ]
}
