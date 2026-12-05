import { defineDynamic, defineInstructions } from 'eve/instructions'
import { subscriptionCommand } from '../../../lib/eve/subscription-command'
import { eveEventSubscriptionsEnabled } from '../../../lib/eve/subscription-release'

export default defineDynamic(async ctx => {
  const { instructionsForSession } = await import('../../../lib/eve/runtime')
  const content = await instructionsForSession(ctx)
  if (subscriptionCommand(ctx.session.auth.current) || !eveEventSubscriptionsEnabled()) return defineInstructions({ content })
  const { evaluationBindingId } = await import('../../../lib/eve/evaluation-context')
  const { eveFactorySessionAuth } = await import('../../../lib/eve/factory/session')
  const auth = ctx.session.auth.current
  if (ctx.session.parent || evaluationBindingId(auth) || eveFactorySessionAuth(auth) || auth?.authenticator !== 'mikka') {
    return defineInstructions({ content })
  }
  const { turnRequest } = await import('../../../lib/eve/runtime')
  if (turnRequest.get().scheduledRead) return defineInstructions({ content })
  return defineInstructions({ content: `${content}

After opening a GitHub pull request yourself, use eve__subscribe to follow that PR's CI results, review feedback and closure in this thread using the GitHub event source, or the Mikka Cloud GitHub events if the repository is connected through Mikka Cloud. Use its exact repository and PR number. Continue the work while waiting. Read GitHub after registering so a result that arrived before registration is not missed. Before reporting all checks passed, verify the required checks for the current PR head commit. Stop these subscriptions when the PR is closed or merged, or the person asks you to stop. A merge alone does not complete the Mikka task. If a subscription cannot be established, report that rather than promising a follow-up.` })
})
