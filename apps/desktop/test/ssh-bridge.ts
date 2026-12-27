import { createRequire } from 'node:module'
import { mock } from 'node:test'
import type { MikkaBridge } from '@mikka/protocol/bridge'
import type { SshInstaller } from '../src/main/ssh-install'

export async function createSshBridge(installer: SshInstaller) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const require = createRequire(import.meta.url)
  const location = new URL('https://app.example.test/mikka')
  let bridge!: MikkaBridge
  mock.module(require.resolve('electron'), { exports: {
    contextBridge: { exposeInMainWorld: (_name: string, value: MikkaBridge) => { bridge = value } },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { parent: null, url: location.href } }, ...args),
      on: () => {}, removeListener: () => {},
    },
    ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    webContents: { getAllWebContents: () => [] },
  } })
  const { registerBridge } = await import('../src/main/bridge')
  registerBridge({ appUrl: location.href, mintEnrollment: async () => '', openExternal: async () => {}, localDevice: async () => ({}), quota: async () => ({}), notifications: {}, consumePendingClick: () => null } as unknown as Parameters<typeof registerBridge>[0], installer)
  const window = { location, get top() { return this } }
  const argv = mock.property(process, 'argv', [...process.argv, `--mikka-app-origin=${location.origin}`])
  Object.assign(globalThis, { window, document: { documentElement: { dataset: {} } } })
  try {
    require('../dist/preload.cjs')
  } finally {
    argv.mock.restore()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  }
  return { bridge, handlers }
}
