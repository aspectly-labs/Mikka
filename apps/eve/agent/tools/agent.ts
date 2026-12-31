import { defineDynamic } from 'eve/tools'
import agent from 'eve/tools/agent'
import { turnRequest } from '../../../../lib/eve/runtime'
import { threadForeman } from '../../../../lib/eve/foreman/session'

/** Native eve delegation keeps the active model and its provider connection. */
export default defineDynamic(ctx => {
  if (threadForeman(ctx.session.auth.current)) return null
  const { goal, planMode } = turnRequest.get()
  return goal || planMode ? null : agent
})
