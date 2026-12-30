import { z } from 'zod'
import { cronJob } from '@/lib/background'
import { defineRoute } from '@/lib/primitives/define-route'
import { replayCoordinatorWake } from '@/lib/coordinator/wake'

export const maxDuration = 60
const headers = { 'cache-control': 'no-store' }

/** Explicit single-event coordinator wake replay; routine sweeps run via /api/cron/reconcile. */
const handlePOST = defineRoute(
  { auth: 'cron-secret', origin: 'any', workspace: 'none', bodySchema: z.strictObject({ eventId: z.uuid() }) },
  async ({ request, body }) => {
    try { return Response.json({ replayed: await replayCoordinatorWake(body.eventId, AbortSignal.any([request.signal, AbortSignal.timeout(45_000)])) }, { headers }) }
    catch { return Response.json({ error: 'coordinatorWakeReplayFailed' }, { status: 502, headers }) }
  },
)

export const POST = cronJob('coordinator-wakes', handlePOST)
