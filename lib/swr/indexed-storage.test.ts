import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { clearPersistentReadCaches } from './persistent-cache'

const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
beforeEach(() => { Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() }) })
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'indexedDB', original)
  else Reflect.deleteProperty(globalThis, 'indexedDB')
})

test('account changes remove the retired cache and never recreate an empty database', async () => {
  const request = indexedDB.open('mikka-read-cache', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('reads').put('old account', 'workspace')
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  db.onversionchange = () => db.close()
  await clearPersistentReadCaches()
  assert.deepEqual(await indexedDB.databases(), [])
  await clearPersistentReadCaches()
  assert.deepEqual(await indexedDB.databases(), [])
})
