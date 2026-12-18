import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { QUARTER_HOUR } from '@mikka/protocol/cron-schedule'
import { readJson } from '../device-gateway/deploy.mjs'
import { actionsMikkaRepository } from '../cloudflare-source.mjs'
import { readCronPromotion } from './promotion.mjs'
import { assertCronDispatch } from './select-release.mjs'
import { affectsWorker } from '../device-gateway/select-release.mjs'

export const WORKER = 'mikka-suggestions-cron'
export const MIKKA_URL = 'https://app.aspectlylabs.com/mikka'
export const CONFIG = 'cloudflare/suggestions-cron/wrangler.jsonc'
export const WRANGLER = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url))
export const CRON_SOURCE_INPUTS = Object.freeze([
  'cloudflare/suggestions-cron/package.json',
  'cloudflare/suggestions-cron/src/index.mjs',
  'cloudflare/suggestions-cron/wrangler.jsonc',
  'packages/protocol/package.json',
  'packages/protocol/src/cron-schedule.mjs',
])
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SHA = /^[a-f0-9]{40}$/
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const execute = promisify(execFile)
const fail = code => { throw new Error(code) }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

/** Only the existing scheduled Worker and its reviewed configuration may be deployed. */
export function validateConfig(text) {
  let config
  try { config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) } catch { fail('cron_config_invalid') }
  const allowed = ['$schema', 'name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'triggers', 'vars', 'observability']
  if (Object.keys(config).some(key => !allowed.includes(key)) || config.name !== WORKER || config.main !== 'src/index.mjs'
    || !/^\d{4}-\d{2}-\d{2}$/.test(config.compatibility_date ?? '')
    || config.workers_dev !== false || config.preview_urls !== false
    || JSON.stringify(config.triggers) !== JSON.stringify({ crons: [QUARTER_HOUR] })
    || JSON.stringify(config.vars) !== JSON.stringify({})
    || JSON.stringify(config.observability) !== JSON.stringify({ enabled: true })) fail('cron_resource_change_refused')
  return config
}

/** Inspect binding metadata only. The native-synced CRON_SECRET value is never read or replaced. */
export function existingWorker(settings, subdomain, schedules, requireNewCadence = false) {
  if (!Array.isArray(settings?.bindings) || settings.bindings.length !== 2) fail('cron_bindings_mismatch')
  const secret = settings.bindings.find(binding => binding.name === 'CRON_SECRET')
  const origin = settings.bindings.find(binding => binding.name === 'MIKKA_URL')
  if (secret?.type !== 'secret_text' || origin?.type !== 'plain_text' || origin.text !== MIKKA_URL) fail('cron_bindings_mismatch')
  if (settings.observability?.enabled !== true) fail('cron_observability_mismatch')
  if (subdomain?.enabled !== false || subdomain?.previews_enabled !== false) fail('cron_public_url_enabled')
  if (!Array.isArray(schedules?.schedules) || schedules.schedules.length !== 1) fail('cron_schedule_mismatch')
  const cadence = schedules.schedules[0].cron
  if (cadence !== QUARTER_HOUR && (requireNewCadence || cadence !== '* * * * *')) fail('cron_schedule_mismatch')
  return cadence
}

export function gitRepository(cwd = ROOT) {
  const git = async args => {
    try { return (await execute('git', args, { cwd, timeout: 30_000, maxBuffer: 2_000_000 })).stdout.trim() }
    catch { fail('release_git_read_failed') }
  }
  return {
    async refreshMain() {
      await git(['fetch', '--quiet', '--no-tags', 'https://github.com/' + (actionsMikkaRepository(process.env) || 'alexj11324/Mikka') + '.git', 'refs/heads/main'])
      return git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
    },
    async contains(ancestor, descendant) {
      if (!SHA.test(ancestor) || !SHA.test(descendant)) fail('release_sha_invalid')
      try { await execute('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, timeout: 30_000 }); return true }
      catch (error) { if (error.code === 1) return false; fail('release_git_read_failed') }
    },
    async sameInputs(before, after) {
      if (!SHA.test(before) || !SHA.test(after)) fail('release_sha_invalid')
      const changed = await git(['diff', '--no-renames', '--name-only', '-z', before, after])
      return !changed.split('\0').some(path => affectsWorker('cron', path))
    },
    async assertCheckout(sourceCommit) {
      if (await git(['rev-parse', 'HEAD']) !== sourceCommit || await git(['status', '--porcelain', '--untracked-files=no'])) fail('release_checkout_changed')
      for (const file of CRON_SOURCE_INPUTS) await git(['cat-file', '-e', sourceCommit + ':' + file])
    },
  }
}

export async function deployCron({ sourceCommit, candidate, expectedVersion, receipt, accountId, cloudflareToken, githubToken, readPromotedWeb,
  repository = gitRepository(), configText = readFileSync(new URL('../../' + CONFIG, import.meta.url), 'utf8'),
  fetchImpl = fetch, deployWorker = wranglerDeploy, log = console.log }) {
  if (!SHA.test(sourceCommit ?? '') || !SHA.test(candidate?.sha ?? '') || !UUID.test(expectedVersion ?? '')
    || !/^[a-f0-9]{64}$/.test(candidate.bundleSha256 ?? '') || !/^[a-f0-9]{64}$/.test(candidate.gatewayVersionSha256 ?? '')
    || candidate.configSha256 !== digest(configText)) fail('cron_candidate_invalid')
  if (!/^[a-f0-9]{32}$/.test(accountId ?? '') || !cloudflareToken || (!readPromotedWeb && !githubToken)) fail('release_credentials_unavailable')
  validateConfig(configText)
  await repository.assertCheckout(sourceCommit)
  const cloudflare = async path => {
    const response = await readJson(new URL('/client/v4/accounts/' + accountId + '/workers/scripts/' + WORKER + '/' + path, 'https://api.cloudflare.com'), cloudflareToken, fetchImpl)
    if (response.success !== true || !response.result) fail('cloudflare_response_invalid')
    return response.result
  }
  const inspect = async (requireNewCadence = false) => {
    const [settings, subdomain, schedules, { deployments }] = await Promise.all(['settings', 'subdomain', 'schedules', 'deployments'].map(cloudflare))
    const cron = existingWorker(settings, subdomain, schedules, requireNewCadence)
    const active = deployments?.[0], versions = active?.versions
    if (!UUID.test(active?.id ?? '') || !Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100
      || !UUID.test(versions[0].version_id ?? '')) fail('cron_deployment_not_active')
    return { deploymentId: active.id, versionId: versions[0].version_id, cron }
  }
  const previous = await inspect()
  if (previous.versionId !== expectedVersion) fail('cron_active_version_changed')
  log(JSON.stringify({ previous }))
  const readApplication = readPromotedWeb ?? (() => readCronPromotion({ receipt, token: githubToken, fetchImpl }))
  const releaseReady = async () => {
    const main = await repository.refreshMain()
    if (!SHA.test(main) || !await repository.contains(sourceCommit, main)) fail('release_source_not_main')
    if (!await repository.sameInputs(sourceCommit, main)) return false
    const production = await readApplication()
    if (!production || production.sha !== candidate.sha || production.id !== candidate.id
      || production.gatewayVersionSha256 !== candidate.gatewayVersionSha256
      || !await repository.contains(production.sha, sourceCommit)) fail('production_release_mismatch')
    return true
  }
  const superseded = { skipped: true, reason: 'newer_cron_source' }
  if (!await releaseReady()) return superseded
  await repository.assertCheckout(sourceCommit)
  if (!await releaseReady()) return superseded
  const current = await inspect()
  if (current.deploymentId !== previous.deploymentId || current.versionId !== previous.versionId || current.cron !== previous.cron) fail('cron_active_version_changed')
  try {
    const versionId = await deployWorker(candidate.sha, { accountId, cloudflareToken, bundleSha256: candidate.bundleSha256 })
    if (!UUID.test(versionId ?? '')) fail('cron_deploy_receipt_missing')
    const active = await inspect(true)
    if (active.versionId !== versionId || active.deploymentId === previous.deploymentId || versionId === previous.versionId) fail('cron_deployment_not_active')
    return { skipped: false, sourceCommit, production: candidate, previous, ...active,
      publicUrls: false, secretBinding: 'CRON_SECRET', observability: true }
  } catch (error) {
    // Wrangler may have activated code before a trigger update or receipt failed. Never retry the write.
    try { log(JSON.stringify({ afterFailure: await inspect() })) }
    catch { log('cron_readback_failed') }
    throw error
  }
}

async function wranglerDeploy(sourceCommit, { accountId, cloudflareToken, bundleSha256 }) {
  const bundle = join(process.env.RUNNER_TEMP, 'cron-serving', 'index.js')
  if (digest(readFileSync(bundle)) !== bundleSha256) fail('cron_bundle_changed')
  let stdout
  try {
    const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'NODE_EXTRA_CA_CERTS']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
    const result = await execute(process.execPath, [WRANGLER,
      'deploy', bundle, '--no-bundle', '--config', CONFIG, '--var', 'MIKKA_URL:' + MIKKA_URL, '--keep-vars', '--message', 'Mikka minute Worker ' + sourceCommit],
    { cwd: ROOT, env: { ...env, CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: cloudflareToken,
        CI: 'true', NO_COLOR: '1', WRANGLER_SEND_METRICS: 'false' }, timeout: 180_000, maxBuffer: 2_000_000 })
    stdout = result.stdout
  } catch { fail('cron_deploy_failed_or_uncertain') }
  return stdout.match(/Current Version ID:\s*([a-f0-9-]{36})/i)?.[1]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.env.GITHUB_ACTIONS !== 'true') fail('reviewed_main_workflow_required')
    assertCronDispatch(process.env)
    const report = await deployCron({ sourceCommit: process.env.GITHUB_SHA, accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      candidate: JSON.parse(process.env.CRON_CANDIDATE), receipt: process.env.CLOUDFLARE_RECEIPT, expectedVersion: process.env.EXPECTED_WORKER_VERSION,
      cloudflareToken: process.env.CLOUDFLARE_API_TOKEN, githubToken: process.env.GITHUB_TOKEN })
    const hash = createHash('sha256')
    for (const file of CRON_SOURCE_INPUTS) {
      hash.update(file + '\0').update(readFileSync(new URL('../../' + file, import.meta.url)))
    }
    const sourceHash = hash.digest('hex')
    console.log(JSON.stringify({ ...report, sourceHash }))
  } catch (error) {
    console.error(error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'cron_release_failed')
    process.exitCode = 1
  }
}
