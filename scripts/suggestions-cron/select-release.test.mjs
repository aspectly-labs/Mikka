import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectCronRelease } from './select-release.mjs'

const env = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40),
  GITHUB_REPOSITORY: 'aspectly-labs/Mikka', GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '359279274',
  GITHUB_ACTOR: 'alexj11324', GITHUB_ACTOR_ID: '183887963', GITHUB_TRIGGERING_ACTOR: 'alexj11324',
  CLOUDFLARE_RECEIPT: 'pipeline:42:1', EXPECTED_WORKER_VERSION: '11111111-1111-4111-8111-111111111111',
}
function network(provider) { return async url => {
  if (String(url).startsWith('https://cloudflare-dns.com/')) return Response.json({ Status: 3, Question: [{ name: '_mikka-release.aspectlylabs.com.', type: 16 }] })
  return Response.json({ build: env.GITHUB_SHA }, { headers: provider === 'cloudflare' ? { 'cf-ray': 'fixture', 'x-mikka-gateway-version-sha256': 'b'.repeat(64) } : { 'x-vercel-id': 'fixture' } })
} }

test('only a pinned manual Cloudflare release from the official owner on main can publish', async () => {
  assert.equal(await selectCronRelease(env, network('cloudflare')), true)
  assert.equal(await selectCronRelease(env, network('vercel')), false)
  assert.equal(await selectCronRelease({ ...env, GITHUB_EVENT_NAME: 'push' }), false)
  for (const patch of [
    { GITHUB_REF: 'refs/pull/3/merge' }, { GITHUB_REPOSITORY_ID: '2' }, { GITHUB_REPOSITORY_OWNER_ID: '183887963' },
    { GITHUB_REPOSITORY: 'other/Mikka' }, { GITHUB_ACTOR_ID: '7' }, { GITHUB_ACTOR: 'other' },
    { GITHUB_TRIGGERING_ACTOR: 'other' }, { CLOUDFLARE_RECEIPT: 'actions:42:1' }, { EXPECTED_WORKER_VERSION: '' },
  ]) await assert.rejects(selectCronRelease({ ...env, ...patch }, network('cloudflare')), /reviewed_main_workflow_required/)
})
