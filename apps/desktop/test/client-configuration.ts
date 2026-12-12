import type { TestContext } from 'node:test'

/** Install the bundled window before the renderer registers its flag source. */
export async function bundledConfiguration(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const window = { mikka: { bundled: {} }, location: { origin: 'mikka://app', pathname: '/mikka' } }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const { setClientConfiguration } = await import('../src/renderer/client-configuration')
  return setClientConfiguration
}
