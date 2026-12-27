import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actionsMikkaRepository, hasGitHubOrigin, frontendRemote, frontendRepository } from './cloudflare-source.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SHA = /^[a-f0-9]{40}$/
const BASE_STAGES = ['public-install', 'private-install', 'script-tests']
const fail = code => { throw new Error(code) }

function command(bin, args, { cwd = root, env = process.env, capture = false } = {}) {
  try {
    const output = execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
    return capture ? output.trim() : undefined
  } catch {
    // Private source diagnostics can include source text and build credentials.
    fail('CI_COMMAND_FAILED')
  }
}
const git = (args, cwd = root, env = process.env) => command('git', args, { cwd, env, capture: true })

export function sourceContext(env, publicSha, privateSha) {
  if (!SHA.test(publicSha ?? '') || !SHA.test(privateSha ?? '')) fail('CI_SOURCE_SHA_REQUIRED')
  const repository = actionsMikkaRepository(env)
  if (env.GITHUB_ACTIONS !== 'true' || !repository) fail('CI_PUBLIC_GITHUB_CONTEXT_REQUIRED')
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main') fail('CI_MANUAL_MAIN_REQUIRED')
  if (env.GITHUB_SHA !== publicSha || env.GITHUB_WORKFLOW_SHA !== publicSha) fail('CI_PUBLIC_SOURCE_MISMATCH')
  if (env.GITHUB_WORKFLOW_REF !== repository + '/.github/workflows/cloudflare-api-image.yml@refs/heads/main') fail('CI_WORKFLOW_REQUIRED')
  if (env.GITHUB_ACTOR_ID !== '183887963' || env.GITHUB_ACTOR !== 'alexj11324'
      || env.GITHUB_TRIGGERING_ACTOR !== 'alexj11324') fail('CI_RELEASE_OWNER_REQUIRED')
  if (env.OVERLAY_SHA !== privateSha) fail('CI_OVERLAY_SOURCE_MISMATCH')
  for (const name of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) if (!/^[1-9][0-9]*$/.test(env[name] ?? '')) fail('CI_BUILD_ID_REQUIRED')
  return { provider: 'github-actions', repository: env.GITHUB_REPOSITORY, repositoryId: env.GITHUB_REPOSITORY_ID,
    publicSha, privateSha, branch: 'main', ref: env.GITHUB_REF, workflowRef: env.GITHUB_WORKFLOW_REF,
    workflowSha: env.GITHUB_WORKFLOW_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT,
    buildId: env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT, actor: env.GITHUB_ACTOR,
    actorId: env.GITHUB_ACTOR_ID, triggeringActor: env.GITHUB_TRIGGERING_ACTOR }
}

export function childEnvironment(env, publicSha, privateSha) {
  if (!SHA.test(publicSha) || !SHA.test(privateSha)) fail('CI_SOURCE_SHA_REQUIRED')
  const names = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']
  return {
    ...Object.fromEntries(names.filter(name => env[name] !== undefined).map(name => [name, env[name]])),
    // oxlint-disable-next-line no-control-regex -- Restrict Docker access to a local socket without control bytes.
    ...(/^unix:\/\/\/[^\s\x00-\x1f\x7f]+$/.test(env.DOCKER_HOST ?? '') ? { DOCKER_HOST: env.DOCKER_HOST } : {}),
    CI: 'true', NODE_OPTIONS: '--max-old-space-size=6144', ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
    MIKKA_BUILD_REVISION: publicSha, MIKKA_PUBLIC_BUILD: publicSha,
    MIKKA_UI_OVERLAY_SHA: privateSha, MIKKA_UI_OVERLAY_DIR: join(root, '.hosted-ui'),
  }
}

export function verifyOverlayMain(work, sha, env = process.env) {
  if (!SHA.test(sha ?? '')) fail('CF_OCI_OVERLAY_SOURCE_REQUIRED')
  const shallow = git(['rev-parse', '--is-shallow-repository'], work, env)
  git(['fetch', '--quiet', '--no-tags', '--filter=blob:none', ...(shallow === 'true' ? ['--unshallow'] : []),
    frontendRemote, 'refs/heads/main'], work, env)
  try {
    git(['merge-base', '--is-ancestor', sha, 'FETCH_HEAD'], work, env)
  } catch {
    fail('CF_OCI_STAGE_OVERLAY_MAIN_ANCESTRY_FAILED')
  }
}

// A retained manifest may predate the current frontend. Check only the release
// selected for promotion, using Git history without checking out or rebuilding it.
export async function verifyReleaseFrontend(manifest, env = process.env) {
  const { sourceCommit, overlayCommit, services } = manifest
  if (services?.web?.overlayCommit !== overlayCommit || services?.api?.overlayCommit !== overlayCommit) fail('CI_OVERLAY_SOURCE_MISMATCH')
  const child = childEnvironment(env, sourceCommit, overlayCommit)
  const directory = await mkdtemp(join(tmpdir(), 'mikka-frontend-'))
  try {
    git(['init', '--quiet', '--bare'], directory, child)
    verifyOverlayMain(directory, overlayCommit, child)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function checkoutFrontend(env) {
  const { MIKKA_UI_OVERLAY_SHA: sha, MIKKA_UI_OVERLAY_DIR: directory } = env
  if (!SHA.test(sha ?? '')) fail('CI_OVERLAY_SOURCE_MISMATCH')
  // A fresh directory prevents a stale checkout or its Git configuration being reused.
  await mkdir(directory)
  const run = (...args) => git(args, directory, env)
  run('init', '--quiet')
  run('fetch', '--quiet', '--no-tags', '--depth=1', frontendRemote, sha)
  run('checkout', '--quiet', '--detach', 'FETCH_HEAD')
  if (run('rev-parse', '--show-prefix') || run('rev-parse', 'HEAD') !== sha) fail('CI_OVERLAY_SOURCE_MISMATCH')
  verifyOverlayMain(directory, sha, env)
  if (JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).packageManager !== 'pnpm@10.34.3') fail('CI_PNPM_PIN_MISMATCH')
}

export const frontendInstall = ['pnpm', '--dir', '.hosted-ui', 'install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']

export function validateReceipt(receipt, context) {
  if (receipt?.version !== 1 || receipt.publication !== 'none' || receipt.publicSha !== context.publicSha
      || receipt.privateSha !== context.privateSha || receipt.provider !== context.provider) fail('CI_RECEIPT_INVALID')
  for (const [name, value] of Object.entries(context)) if (receipt.context?.[name] !== value) fail('CI_RECEIPT_SOURCE_MISMATCH')
  if (receipt.overlayCheckout?.repository !== frontendRepository
      || receipt.overlayCheckout.requestedSha !== context.privateSha
      || receipt.overlayCheckout.actualSha !== context.privateSha) fail('CI_OVERLAY_RECEIPT_MISMATCH')
  if (receipt.target !== 'native-api') fail('CI_BUILD_TARGET_INVALID')
  if (receipt.stages?.length !== BASE_STAGES.length || receipt.stages.some((step, index) => step.name !== BASE_STAGES[index] || step.exit !== 0)) fail('CI_RECEIPT_GATE_INCOMPLETE')
  return receipt
}

async function verifyReceipt(context) {
  const receipt = JSON.parse(await readFile(join(root, '.cloudflare-ci/receipt.json'), 'utf8'))
  validateReceipt(receipt, context)
  for (const [directory, sha] of [[root, receipt.publicSha], [join(root, '.hosted-ui'), context.privateSha]]) {
    if (git(['rev-parse', '--show-prefix'], directory) || git(['rev-parse', 'HEAD'], directory) !== sha) fail('CI_CHECKOUT_CHANGED')
    git(['diff', '--quiet', 'HEAD', '--'], directory)
  }
  console.log('MIKKA_GITHUB_API_SOURCE_RECEIPT=' + JSON.stringify(receipt))
  return receipt
}

export async function runCi({ env = process.env, verify = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22) fail('CI_NODE_22_REQUIRED')
  const publicSha = git(['rev-parse', 'HEAD'])
  const context = sourceContext(env, publicSha, env.OVERLAY_SHA)
  if (verify) return verifyReceipt(context)
  git(['diff', '--quiet', 'HEAD', '--'])
  if (!hasGitHubOrigin(git(['remote', 'get-url', 'origin']), context.repository)) fail('CI_PUBLIC_REPOSITORY_REQUIRED')
  const childEnv = childEnvironment(env, publicSha, context.privateSha)
  await checkoutFrontend(childEnv)
  if (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).packageManager !== 'pnpm@10.34.3') fail('CI_PNPM_PIN_MISMATCH')
  const definitions = [
    ['corepack', ['pnpm', 'install', '--frozen-lockfile']],
    ['corepack', frontendInstall],
    ['node', ['--test', 'scripts/cloudflare-ci.test.mjs', 'scripts/cloudflare-native-oci.test.mjs', 'scripts/cloudflare-cloud-ci.test.mjs', 'scripts/cloudflare-runtime-release.test.mjs', 'scripts/release/zero-install-protocol.test.mjs']],
  ]
  const stages = []
  for (const [index, [bin, args]] of definitions.entries()) {
    console.log(JSON.stringify({ stage: BASE_STAGES[index], status: 'started' }))
    command(bin, args, { env: childEnv })
    stages.push({ name: BASE_STAGES[index], exit: 0 })
    console.log(JSON.stringify({ stage: BASE_STAGES[index], status: 'passed' }))
  }
  const receipt = { version: 1, context, publicSha, privateSha: context.privateSha, provider: context.provider,
    overlayCheckout: { repository: frontendRepository, requestedSha: context.privateSha, actualSha: context.privateSha },
    workRoot: root, target: 'native-api', stages, node: process.version, packageManager: 'pnpm@10.34.3', publication: 'none' }
  await mkdir(join(root, '.cloudflare-ci'), { recursive: true })
  await writeFile(join(root, '.cloudflare-ci/receipt.json'), JSON.stringify(receipt) + '\n', { mode: 0o600 })
  return verifyReceipt(context)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2]
    if (!['build', 'verify', 'verify-frontend'].includes(mode) || process.argv.length !== 3) fail('CI_ARGUMENT_INVALID')
    if (mode === 'verify-frontend') await verifyReleaseFrontend(JSON.parse(await readFile(process.env.MIKKA_RELEASE_MANIFEST, 'utf8')))
    else await runCi({ verify: mode === 'verify' })
  } catch (error) {
    console.error(/^CI_[A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'CI_BUILD_FAILED')
    process.exitCode = 1
  }
}
