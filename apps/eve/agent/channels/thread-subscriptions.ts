import { defineChannel, POST } from 'eve/channels'
import { z } from 'zod'
import { internalEveRequestScope } from '../../../../lib/eve/auth'
import { scopeAuth } from '../../../../lib/eve/scope'
import { subscriptionCommandSchema } from '../../../../lib/eve/subscription-command'

const result = z.array(z.object({ id: z.string(), status: z.literal('active') }))

export default defineChannel({
  events: {
    async 'session.started'(_event, ctx) {
      const { bindSubscriptionSession } = await import('../../../../lib/eve/thread-pr-subscriptions')
      await bindSubscriptionSession(ctx.session.auth.current, ctx.session.id)
    },
  },
  routes: [
    POST('/eve/v1/mikka/thread-subscriptions', async (request, { from }) => {
      const scope = internalEveRequestScope(request)
      if (!scope) return new Response(null, { status: 401 })
      const command = subscriptionCommandSchema.parse(await request.json())
      const { assertSubscriptionCommand, rememberSubscriptionReceipt } = await import('../../../../lib/eve/thread-pr-subscriptions')
      const saved = await assertSubscriptionCommand(scope, command)
      if (saved) return Response.json(saved)
      const auth = scopeAuth(scope)
      const delivery = await from(`thread-pr:${command.rootRunId}:${command.generation}`).send('Manage the bound PR subscriptions.', {
        auth: { ...auth, attributes: { ...auth.attributes, subscriptionCommand: JSON.stringify(command) } },
        turnPolicy: 'queue',
      })
      const settled = await delivery.result({ signal: request.signal })
      try {
        const receipts = result.parse(JSON.parse(settled.reply ?? 'null'))
        if (receipts.length !== command.calls.length) throw new Error('eveSubscriptionIncomplete')
        await rememberSubscriptionReceipt(command, delivery.sessionId, receipts.map(item => item.id))
        return Response.json({ sessionId: delivery.sessionId, receipts })
      } catch {
        return Response.json({ error: 'eveSubscriptionIncomplete' }, { status: 503 })
      }
    }),
    POST('/eve/v1/mikka/thread-subscriptions/stop', async request => {
      const scope = internalEveRequestScope(request)
      if (!scope) return new Response(null, { status: 401 })
      const command = subscriptionCommandSchema.pick({ rootRunId: true, generation: true }).parse(await request.json())
      const { endSubscriptionSession } = await import('../../../../lib/eve/thread-pr-subscriptions')
      await endSubscriptionSession(scope, command)
      return new Response(null, { status: 204 })
    }),
  ],
})
