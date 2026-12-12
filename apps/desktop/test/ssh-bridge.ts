import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { mock } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { MikkaBridge } from '@mikka/protocol/bridge'
import type { SshInstaller } from '../src/main/ssh-install'

/** Connect the compiled preload to real main-process handlers without an Electron window. */
export async function createSshBridge(installer: SshInstaller) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  mock.module(createRequire(import.meta.url).resolve('electron'), { namedExports: {
    ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    webContents: { getAllWebContents: () => [] },
  } })
  const { registerBridge } = await import('../src/main/bridge')
  const appUrl = 'https://app.example.test/mikka'
  registerBridge({ appUrl, mintEnrollment: async () => '', openExternal: async () => {}, localDevice: async () => ({}), quota: async () => ({}), notifications: {}, consumePendingClick: () => null } as unknown as Parameters<typeof registerBridge>[0], installer)
  let bridge!: MikkaBridge
  // The hardened preload checks the complete URL and top-frame identity.
  const preloadWindow: { location: URL; top?: unknown } = { location: new URL(appUrl) }
  preloadWindow.top = preloadWindow
  runInNewContext(await readFile(new URL('../dist/preload.cjs', import.meta.url), 'utf8'), {
    window: preloadWindow,
    document: { documentElement: { dataset: {} } },
    process: { platform: 'linux', argv: [`--mikka-app-origin=${new URL(appUrl).origin}`] },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: MikkaBridge) => { bridge = value } },
      ipcRenderer: {
        invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { parent: null, url: appUrl } }, ...args),
        on: () => {}, removeListener: () => {},
      },
    }),
  })
  return { bridge, handlers }
}
