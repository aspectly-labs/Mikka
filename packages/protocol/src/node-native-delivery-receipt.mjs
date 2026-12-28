import {AsyncLocalStorage} from 'node:async_hooks'

// Node's Workflow handler and application can be bundled separately, but execute in one process.
// Carries no credential or payload and is not a permission or a substitute for authenticating the request.
const key=Symbol.for('mikka.preview.business-world-delivery')
const store=globalThis[key]??=new AsyncLocalStorage()
export const withNativeDeliveryReceipt=(receipt,handle)=>store.run(receipt,handle)
export const currentNativeDeliveryReceipt=()=>store.getStore()
