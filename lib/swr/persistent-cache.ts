/** The current client never stores reads in this database. Notify any open
 * legacy tab before removing its persisted data on account/server changes. */
export async function clearPersistentReadCaches() {
  const name = 'mikka-read-cache'
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(name)
    channel.postMessage({ type: 'clear' })
    channel.close()
  }
  if (typeof indexedDB === 'undefined') return
  try {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
      // A suspended tab can hold a connection. Deletion remains queued until it closes.
      request.onblocked = () => resolve()
    })
  } catch { /* Browser storage can be unavailable. */ }
}
