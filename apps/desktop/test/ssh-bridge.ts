import { createRequire } from 'node:module'
import { mock } from 'node:test'
import type { MikkaBridge } from '@mikka/protocol/bridge'
import type { SshInstaller } from '../src/main/ssh-install'

/** Connect the compiled preload to real main-process handlers without an Electron window. */
export async function createSshBridge(installer: SshInstaller) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const require = createRequire(import.meta.url)
  const appUrl = 'https://app.example.test/mikka'
  let bridge!: MikkaBridge
  mock.module(require.resolve('electron'), { namedExports: {
    contextBridge: { exposeInMainWorld: (_name: string, value: MikkaBridge) => { bridge = value } },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { parent: null, url: appUrl } }, ...args),
      on: () => {}, removeListener: () => {},
    },
    ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    webContents: { getAllWebContents: () => [] },
  } })
  const { registerBridge } = await import('../src/main/bridge')
  registerBridge({ appUrl, mintEnrollment: async () => '', openExternal: async () => {}, localDevice: async () => ({}), quota: async () => ({}), notifications: {}, consumePendingClick: () => null } as unknown as Parameters<typeof registerBridge>[0], installer)
  // The hardened preload checks the complete URL and top-frame identity.
  const preloadWindow: { location: URL; top?: unknown } = { location: new URL(appUrl) }
  preloadWindow.top = preloadWindow
  const argv = process.argv
  const browser = { window: preloadWindow, document: { documentElement: { dataset: {} } } }
  const previous = Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  try {
    for (const [key, value] of Object.entries(browser)) Object.defineProperty(globalThis, key, { configurable: true, value })
    process.argv = [`--mikka-app-origin=${preloadWindow.location.origin}`]
    require('../dist/preload.cjs')
  } finally {
    process.argv = argv
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  return { bridge, handlers }
}
