// Focus listeners may report local state changes but must not re-read data.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { officialRendererFiles, rendererRoot } from './official-ui-tree.mjs'

/** Files allowed to listen for focus, visibility or app state, and why. */
export const focusListenerAllowlist = {
  ...(rendererRoot && {
    [rendererRoot + '/apps/web/src/main.tsx']: 'discard a signed-out page restored from the browser back-forward cache',
    [rendererRoot + '/packages/patterns/src/useWorkThread.ts']: 'acknowledge a visible thread once it has been read to the bottom',
    [rendererRoot + '/packages/patterns/src/RichHtmlPreview.tsx']: 'pause the interactive preview when its tab is hidden, without reloading any data',
    [rendererRoot + '/packages/patterns/src/controls.tsx']: 'reports a changed local time zone only when visible, without refetching on plain focus',
  }),
}

const rules = [
  { rule: 'focus/swr-revalidate-on-focus', pattern: /\brevalidateOnFocus\s*:\s*true\b/g, message: '不要在单个 hook 打开 revalidateOnFocus。' },
  { rule: 'focus/refresh-when-hidden', pattern: /\brefreshWhenHidden\s*:(?!\s*false\b)/g, message: '轮询只在页面可见时运行：refreshWhenHidden 只能是 false。' },
  { rule: 'focus/refetch-on-window-focus', pattern: /\brefetchOnWindowFocus\s*:(?!\s*false\b)/g, message: 'refetchOnWindowFocus 只能是 false：聚焦不重查数据。' },
  { rule: 'focus/focus-manager', pattern: /\bfocusManager\b/g, message: '不用 focusManager 在聚焦时重查。' },
  { rule: 'focus/listener', listener: true, pattern: /\baddEventListener\(\s*['"](?:focus|visibilitychange|pageshow)['"]/g, message: '聚焦、可见或回到页面时不重查数据；真需要监听（动画等）就加入 focusListenerAllowlist 并写明原因。' },
  { rule: 'focus/listener', listener: true, pattern: /\bAppState\.addEventListener\(\s*['"]change['"]/g, message: '回到前台时不重查数据；真需要监听就加入 focusListenerAllowlist 并写明原因。' },
]

export function auditFocusRefetch(file, source) {
  const diagnostics = []
  for (const { rule, pattern, message, listener } of rules) {
    if (listener && Object.hasOwn(focusListenerAllowlist, file)) continue
    for (const match of source.matchAll(pattern)) {
      const before = source.slice(0, match.index)
      const line = before.split('\n').length
      diagnostics.push({ file, line, column: match.index - before.lastIndexOf('\n'), rule, message })
    }
  }
  return diagnostics
}

export function focusPolicyFiles() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/(?:^|\/)(?:node_modules|\.next|dist|out|build)\//.test(file) && !/\.test\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('.d.ts') && file !== 'scripts/focus-refetch-policy.mjs' && existsSync(file))
    .concat(officialRendererFiles)
}

export function auditRepository() {
  return focusPolicyFiles().flatMap(file => auditFocusRefetch(file, readFileSync(file, 'utf8')))
}
