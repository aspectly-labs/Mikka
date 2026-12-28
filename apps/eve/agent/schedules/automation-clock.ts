import { defineDynamicSchedules, type ScheduleProvider } from 'eve/schedules'
import { createHash } from 'node:crypto'
import { readEnv } from '../../../../lib/env/server'
import { scheduledOccurrence, SCHEDULE_CLOCK_AUTH } from '../../../../lib/eve/scheduled-occurrence'

async function productOwned(): Promise<never> {
  throw new Error('Manage automation rules from Mikka.')
}

/** The product clock already owns a persisted, leased occurrence. The provider
 * delivers that occurrence through Eve's authenticated schedule callback. */
const provider: ScheduleProvider = {
  kind: 'mikka-durable-clock',
  async create(context, definition) {
    const [id, lease] = definition.name.split('--', 2)
    const input = scheduledOccurrence.parse({ id, lease })
    const { readClockOccurrence } = await import('../../../../lib/schedules/runtime')
    const job = await readClockOccurrence(input)
    if (!job || !context.target.deliver) throw new Error('scheduleExecutionUnavailable')
    const scheduledAt = job.claim.due_at.toISOString()
    await context.target.deliver({
      payload: definition.payload,
      occurrence: { scheduleId: job.claim.schedule_id, executionId: job.claim.operation_id, name: definition.name, scheduledAt },
    })
    return { name: definition.name, scheduleId: job.claim.schedule_id, expression: definition.expression,
      state: 'completed', createdAt: job.claim.created_at.getTime(), updatedAt: Date.now() }
  },
  get: async () => null,
  list: async () => ({ data: [], cursor: null }),
  update: productOwned, enable: productOwned, disable: productOwned, invoke: productOwned, delete: productOwned,
}

export default defineDynamicSchedules({
  id: 'automation-clock',
  tool: false,
  inputSchema: scheduledOccurrence,
  provider,
  // A native callback receipt is not a model turn or a business result. Only staging needs
  // this evidence; never log the schedule name (it contains a lease), contents or principal.
  events: {
    'occurrence.dispatched': ({ occurrence, sessionIds }) => {
      try {
        if (readEnv('MIKKA_DEPLOYMENT_STAGE') !== 'preview' || readEnv('MIKKA_EVE_SCHEDULE_OBSERVE') !== '1') return
        const instance = readEnv('CLOUDFLARE_DURABLE_OBJECT_ID')
        if (!instance || !/^[a-f0-9]{64}$/.test(instance)) return
        console.info(JSON.stringify({ msg: 'eve_schedule_dispatched',
          instanceSha256: createHash('sha256').update(instance).digest('hex'),
          operationSha256: createHash('sha256').update(occurrence.executionId).digest('hex'),
          startedSessions: sessionIds?.length ?? 0 }))
      } catch {
        // error-cause: the optional receipt cannot invalidate an occurrence Eve already dispatched.
      }
    },
  },
  scope(context) {
    const auth = context.session.auth.current
    const occurrence = auth?.attributes.occurrence
    const binding = scheduledOccurrence.safeParse(Array.isArray(occurrence) ? { id: occurrence[0], lease: occurrence[1] } : null)
    if (auth?.authenticator !== SCHEDULE_CLOCK_AUTH || !binding.success || context.operation !== 'create' ||
      context.name !== `${binding.data.id}--${binding.data.lease}`) return null
    return [auth.principalId, binding.data.id]
  },
  async auth({ principal, payload }) {
    if (principal.authenticator !== SCHEDULE_CLOCK_AUTH) return null
    const { readClockOccurrence } = await import('../../../../lib/schedules/runtime')
    const job = await readClockOccurrence(payload)
    return job?.ownerId === principal.principalId ? { attributes: { workspaceId: job.workspaceId } } : null
  },
  async run({ payload, auth }) {
    const { executeClockOccurrence } = await import('../../../../lib/schedules/runtime')
    await executeClockOccurrence(payload, auth.principalId)
  },
})
