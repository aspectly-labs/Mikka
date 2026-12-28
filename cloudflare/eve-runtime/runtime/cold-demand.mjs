import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

const context = new AsyncLocalStorage()
const digest = value => createHash('sha256').update(value).digest('hex')
const enabled = env => env?.EVE_ENV_MIKKA_DEPLOYMENT_STAGE === 'preview' && Boolean(env.MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT)

/** Scope only diagnostic data to the real DO invocation. Do not alter its request, scheduler, ordering or state. */
export function withColdDemand(env, request, run) {
  if (!enabled(env)) return run()
  let result
  const once=()=>result??=Promise.resolve().then(run)
  try {
    const proof = request.method === 'POST' && new URL(request.url).pathname === '/eve/v1/mikka/automation-event'
      && request.headers.get('x-mikka-automation-proof')
    return context.run(typeof proof === 'string' && /^\d{13}\.[a-f0-9]{64}$/.test(proof) ? digest(proof) : null, once)
  } catch {
    // error-cause: inability to correlate a cold request is never a reason to drop or retry its fetch.
    return once()
  }
}

/** Called from the two SDK startup paths, not merely from an ingress hit. Multiple competing
 * candidates produce multiple records: the private verifier must reject that window. */
export function observeColdDemand(env, ctx) {
  try {
    if (!enabled(env) || ctx.container?.running !== false) return
    const id = ctx.id?.toString()
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return
    console.info({ msg: 'eve_physical_start_demand', instanceSha256: digest(id), requestSha256: context.getStore() ?? null })
  } catch {
    // error-cause: a diagnostic sink or missing physical context cannot prevent normal SDK startup.
  }
}
