/** Server readers share the build scripts' runtime boundary. Each consumer validates its own settings. */
import { envValue, type EnvMap } from './runtime.mjs'

export { envValue as readEnv, envTrimmed as envString, runtimeEnv, type EnvMap } from './runtime.mjs'

/** Exact-value check (e.g. `envExact('FOO', '1')`). */
export function envExact(name: string, expected = '1', env?: EnvMap): boolean {
  return envValue(name, env) === expected
}
