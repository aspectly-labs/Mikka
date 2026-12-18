import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { releaseIdentity, waitForReleaseChecks } from '../release/ci-gate.mjs'
import { CONFIG, gitRepository, validateConfig, WRANGLER } from './deploy.mjs'
import { readCronPromotion } from './promotion.mjs'
import { assertCronDispatch } from './select-release.mjs'

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex') }

export function compareBundles(current, serving) {
  validateConfig(serving.config)
  if (serving.config !== current.config || !serving.bytes.length || !serving.bytes.equals(current.bytes)) {
    throw Error('cron_served_inputs_differ')
  }
  return digest(serving.bytes)
}

function bundle(source, outdir, env) {
  const config = readFileSync(join(source, CONFIG), 'utf8')
  validateConfig(config)
  execFileSync(process.execPath, [WRANGLER, 'deploy', '--dry-run', '--minify', '--config', CONFIG, '--outdir', outdir],
    { cwd: source, env, stdio: 'pipe', timeout: 120_000 })
  if (readdirSync(outdir).some(file => !['index.js', 'index.js.map', 'README.md'].includes(file))) throw Error('cron_unexpected_module')
  return { config, bytes: readFileSync(join(outdir, 'index.js')) }
}

async function prepare(env) {
  assertCronDispatch(env)
  const identity = releaseIdentity(env)
  const repository = gitRepository()
  await repository.assertCheckout(identity.sha)
  const token = env.GITHUB_TOKEN
  const production = await readCronPromotion({ receipt: env.CLOUDFLARE_RECEIPT, token })
  if (!await repository.contains(production.sha, identity.sha)) throw Error('cron_source_not_on_main')
  const checks = await waitForReleaseChecks({ ...identity, sha: production.sha }, { token })
  const source = join(env.RUNNER_TEMP, 'cron-source')
  const clean = { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: env.HOME, CI: 'true', WRANGLER_SEND_METRICS: 'false' }
  execFileSync('/usr/bin/git', ['worktree', 'add', '--quiet', '--detach', source, production.sha], { env: clean, stdio: 'pipe' })
  // Earlier releases have a self-contained Worker. Workspace imports must resolve against their own lockfile.
  if (existsSync(join(source, 'cloudflare/suggestions-cron/package.json'))) {
    if (!isAbsolute(env.PNPM_HOME ?? '')) throw Error('cron_pnpm_path_invalid')
    execFileSync(join(env.PNPM_HOME, 'pnpm'), ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: source, env: clean, stdio: 'pipe', timeout: 300_000 })
  }
  execFileSync(process.execPath, ['--test', 'cloudflare/suggestions-cron/src/index.test.mjs'], { cwd: source, env: clean, stdio: 'pipe', timeout: 60_000 })
  const current = bundle(process.cwd(), join(env.RUNNER_TEMP, 'cron-main'), clean)
  const serving = bundle(source, join(env.RUNNER_TEMP, 'cron-serving'), clean)
  const bundleSha256 = compareBundles(current, serving)
  const candidate = { ...production, bundleSha256, configSha256: digest(serving.config) }
  console.log(JSON.stringify({ ...candidate, checks }))
  appendFileSync(env.GITHUB_OUTPUT, 'candidate=' + JSON.stringify(candidate) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await prepare(process.env) }
  catch (error) {
    console.error(/^[a-zA-Z0-9_:.-]+$/.test(error?.message) ? error.message : 'cron_preparation_failed')
    process.exitCode = 1
  }
}
