import { defineChannel, POST } from 'eve/channels'
import { AUTOMATION_DELIVERY_PATH, automationDelivery, verifyAutomationDelivery } from '../../../../lib/eve/automation-events'
import { eveEventSubscriptionsEnabled } from '../../../../lib/eve/integration-events'
import { SCHEDULE_CLOCK_AUTH } from '../../../../lib/eve/scheduled-occurrence'

export default defineChannel({
  routes: [
    POST(AUTOMATION_DELIVERY_PATH, async (request, ctx) => {
      if (!eveEventSubscriptionsEnabled()) return new Response(null, { status: 404 })
      const { readGitHubWebhookBody } = await import('../../../../lib/github/webhook-dispatch')
      const body = await readGitHubWebhookBody(request, 1_000_000)
      if (body === null) return new Response(null, { status: 413 })
      if (!verifyAutomationDelivery(body, request.headers.get('x-mikka-automation-proof'))) return new Response(null, { status: 401 })
      let message: unknown
      try { message = JSON.parse(body) } catch { return new Response(null, { status: 400 }) }
      const input = automationDelivery.safeParse(message)
      if (!input.success) return new Response(null, { status: 400 })
      const { ScheduleError } = await import('../../../../lib/schedules/contract')
      try {
        if (input.data.source === 'clock') {
          const { readClockOccurrence } = await import('../../../../lib/schedules/runtime')
          const job = await readClockOccurrence(input.data.occurrence)
          if (!job) return Response.json({ status: 'superseded' })
          const result = await ctx.invokeTool('deliver_schedule_occurrence', input.data.occurrence, { auth: {
            authenticator: SCHEDULE_CLOCK_AUTH, principalType: 'user', principalId: job.ownerId,
            attributes: { occurrence: [input.data.occurrence.id, input.data.occurrence.lease] },
          } })
          if (result.outcome !== 'completed') return Response.json({ error: 'scheduleExecutionUnavailable' }, { status: 503 })
          return Response.json({ status: 'dispatched' })
        }
        const { dispatchAutomationDelivery } = await import('../../../../lib/schedules/runtime')
        return Response.json(await dispatchAutomationDelivery(input.data))
      } catch (error) {
        if (error instanceof ScheduleError) return Response.json({ error: error.code }, { status: error.status })
        throw error
      }
    }),
  ],
})
