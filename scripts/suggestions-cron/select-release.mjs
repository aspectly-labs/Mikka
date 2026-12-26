import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { actionsMikkaRepository } from '../cloudflare-source.mjs'
import { readWebAuthority } from '../release/cloudflare-promoted-web.mjs'
import { BREAK_GLASS_OWNER } from '../release/release-policy.mjs'

export function assertCronDispatch(env) {
  if (!actionsMikkaRepository(env) || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
    || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '') || env.GITHUB_ACTOR_ID !== String(BREAK_GLASS_OWNER.id)
    || env.GITHUB_ACTOR !== BREAK_GLASS_OWNER.login || env.GITHUB_TRIGGERING_ACTOR !== BREAK_GLASS_OWNER.login
    || !/^pipeline:[1-9][0-9]{0,15}:[1-9][0-9]{0,15}$/.test(env.CLOUDFLARE_RECEIPT ?? '')
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(env.EXPECTED_WORKER_VERSION ?? '')) throw Error('reviewed_main_workflow_required')
}

export async function selectCronRelease(env = process.env, fetchImpl = fetch) {
  if (env.GITHUB_EVENT_NAME === 'push') return false
  assertCronDispatch(env)
  return (await readWebAuthority(fetchImpl)).provider === 'cloudflare'
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'publish=' + await selectCronRelease() + '\n')
}
