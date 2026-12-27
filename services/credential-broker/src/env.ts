export type BrokerEnvMap = Readonly<Record<string, string | undefined>>

/** Broker-local environment composition; the isolated service must not import the application env owner. */
export function brokerEnv(): BrokerEnvMap {
  return typeof process === 'undefined' ? {} : process.env
}

export function readBrokerEnv(name: string, env: BrokerEnvMap = brokerEnv()) {
  return env[name]
}
