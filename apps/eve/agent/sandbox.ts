import { defineSandbox } from 'eve/sandbox'
import { PortableScratchSandbox } from '../../../lib/eve/sandbox'
import { threadForeman } from '../../../lib/eve/foreman/session'

/** Per-session scratch/attachments; native execution remains on Mikka task machines. */
export const environment = PortableScratchSandbox.environment()

export default defineSandbox(ctx => {
  // Eve can request a background sandbox even with no advertised tools.
  // A private Foreman never opens an app-backed environment.
  if (threadForeman(ctx.session.auth.current ?? ctx.session.auth.initiator)) throw new Error('sandboxUnavailable')
  return environment.open()
})
