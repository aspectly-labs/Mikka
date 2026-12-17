import { runSchedule } from '@mikka/protocol/cron-schedule'

export default {
  fetch: () => new Response(null, { status: 404 }),
  /** @param {{ cron: string; scheduledTime: number }} controller @param {Env} env */
  async scheduled(controller, env) {
    await runSchedule(controller.cron, env, fetch, controller.scheduledTime)
  },
}
