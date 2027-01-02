import { daemonTestMode } from '@mikka/protocol/repository'
import { localTestAccountsMode } from '@mikka/protocol/local-test-mode'
import { LOCALHOST_HOSTNAME, LOOPBACK_IPV4, LOOPBACK_IPV6_BRACKETED } from '@mikka/protocol/host-constants'
import { runtimeEnv } from './env/runtime.mjs'

/** Only the disposable GitHub Actions browser job, or its run in local test mode, can request a mock recording. */
export function runTestFixture(harness: string, env: Record<string, string | undefined> = runtimeEnv()): string | undefined {
  const ci = env.CI === 'true' && env.GITHUB_ACTIONS === 'true'
  if (harness !== 'mock' || !daemonTestMode(env) || env.MIKKA_MVP_E2E !== '1' || !(ci || localTestAccountsMode(env)) || env.VERCEL || env.VERCEL_ENV) return undefined
  const rawUrls = [env.E2E_DATABASE_URL, env.MIKKA_DATABASE_URL, env.DATABASE_URL].map(value => URL.parse(value ?? ''))
  if (rawUrls.some((url): url is null => url === null)) return undefined
  const urls = rawUrls as URL[]
  if (urls.some(url => !['postgres:', 'postgresql:'].includes(url.protocol) || ![LOOPBACK_IPV4, LOCALHOST_HOSTNAME, LOOPBACK_IPV6_BRACKETED].includes(url.hostname) || url.pathname !== '/mikka_e2e' || url.search || url.hash)) return undefined
  if (urls.some(url => url.href !== urls[0].href)) return undefined
  return 'mvp-core-loop'
}
