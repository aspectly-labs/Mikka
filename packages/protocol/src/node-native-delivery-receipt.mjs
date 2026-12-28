import {AsyncLocalStorage} from 'node:async_hooks'

// The SDK handler and app may be bundled separately in the same process. Receipt lookup is lazy:
// neither a broken preview store nor its metadata can change native delivery or repeat the handler.
const key=Symbol.for('mikka.preview.business-world-delivery')
export async function withNativeDeliveryReceipt(makeReceipt,handle) {
  let result
  const once=()=>result??=Promise.resolve().then(handle)
  try {
    const receipt=await makeReceipt()
    const store=globalThis[key]??=new AsyncLocalStorage()
    return store.run(receipt,once)
  } catch {
    // error-cause: failed observation must not fail or retry the business callback.
    return once()
  }
}
export const currentNativeDeliveryReceipt=()=>globalThis[key]?.getStore()
