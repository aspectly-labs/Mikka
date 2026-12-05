import { defineChannel, POST } from 'eve/channels'
import { z } from 'zod'
import { internalEveRequestScope } from '../../../../lib/eve/auth'
import { scopeAuth } from '../../../../lib/eve/scope'
import { subscriptionCommandSchema } from '../../../../lib/eve/subscription-command'

const result = z.array(z.object({ id: z.string(), status: z.enum(['active', 'stopping']) }))

export default defineChannel({
  routes: [
    POST('/eve/v1/mikka/thread-subscriptions', async (request, { from }) => {
      const scope = internalEveRequestScope(request)
      if (!scope) return new Response(null, { status: 401 })
      const command = subscriptionCommandSchema.parse(await request.json())
      const { assertSubscriptionCommand } = await import('../../../../lib/eve/thread-pr-subscriptions')
      await assertSubscriptionCommand(scope, command)
      const auth = scopeAuth(scope)
      const delivery = await from(`thread-pr:${command.rootRunId}:${command.generation}`).send('Manage the bound PR subscriptions.', {
        auth: { ...auth, attributes: { ...auth.attributes, subscriptionCommand: command } },
        turnPolicy: 'queue', idempotencyKey: command.commandId,
      })
      const settled = await delivery.result({ signal: request.signal })
      try {
        const receipts = result.parse(JSON.parse(settled.reply ?? 'null'))
        if (receipts.length !== command.calls.length) throw new Error('eveSubscriptionIncomplete')
        return Response.json({ sessionId: delivery.sessionId, receipts })
      } catch {
        return Response.json({ error: 'eveSubscriptionIncomplete' }, { status: 503 })
      }
    }),
  ],
})
