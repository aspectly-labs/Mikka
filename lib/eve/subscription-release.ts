import { readEnv, runtimeEnv, type EnvMap } from '../env/server'

export function eveEventSubscriptionsEnabled(env: EnvMap = runtimeEnv()) {
  const configured = readEnv('MIKKA_EVE_EVENT_SUBSCRIPTIONS', env)
  return configured === undefined ? readEnv('MIKKA_DEPLOYMENT_STAGE', env) === 'preview' : configured === '1'
}
