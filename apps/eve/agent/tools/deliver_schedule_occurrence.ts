import { schedules } from 'eve/schedules'
import { defineTool } from 'eve/tools'
import { scheduledOccurrence, SCHEDULE_CLOCK_AUTH } from '../../../../lib/eve/scheduled-occurrence'
import automationClock from '../schedules/automation-clock'

export default defineTool({
  description: 'Deliver a leased automation occurrence from the host clock.',
  inputSchema: scheduledOccurrence,
  async execute(input, ctx) {
    const auth = ctx.session.auth.current
    if (auth?.authenticator !== SCHEDULE_CLOCK_AUTH) throw new Error('scheduleExecutionUnavailable')
    const { readClockOccurrence } = await import('../../../../lib/schedules/runtime')
    const job = await readClockOccurrence(input)
    if (!job || job.ownerId !== auth.principalId) return { status: 'superseded' }
    const client = await schedules(automationClock)
    await client.create({ name: `${input.id}--${input.lease}`, payload: input,
      expression: { type: 'single', at: job.claim.due_at.toISOString().slice(0, 16), timezone: 'UTC' } })
    return { status: 'dispatched' }
  },
})
