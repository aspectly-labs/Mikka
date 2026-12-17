import assert from 'node:assert/strict'
import test from 'node:test'

test('an async placement failure records the provider image class without exposing provider text', async () => {
  const { startTaskImage, TaskStartError } = await import('./start.mjs')
  const generic = new Error('The container has not been started')
  let starts = 0
  const vm = {
    running: false,
    start() { starts++ },
    monitor: async () => { throw Error('Image not found for private locator') },
    setInactivityTimeout: async () => { throw generic },
  }
  await assert.rejects(startTaskImage(vm, {}, 60_000), error =>
    error instanceof TaskStartError && error.code === 'task_image_unavailable' && error.message === error.code)
  await assert.rejects(startTaskImage({ ...vm, monitor: async () => null }, {}, 60_000), { message: 'task_start_failed' })
  await assert.rejects(startTaskImage({ ...vm, running: true }, {}, 60_000), error => error === generic)
  await startTaskImage({ ...vm, running: true, monitor: () => new Promise(() => {}),
    setInactivityTimeout: async ms => assert.equal(ms, 60_000) }, {}, 60_000)
  assert.equal(starts, 4)
})
