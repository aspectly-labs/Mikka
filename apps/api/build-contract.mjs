import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runtimeEnv } from '../../lib/env/runtime.mjs'

const sha = /^[a-f0-9]{40}$/

/** Only the Nightly restore step supplies this Web source. Keep the exact
 * checked-out API revision separate from the checked and staged renderer. */
export async function compiledNightlyWeb(root, revision, html, env = runtimeEnv()) {
  const build = env.MIKKA_NIGHTLY_WEB_BUILD
  if (build === undefined) return undefined
  const { assertMvpEnvironment } = await import('../../tests/mvp/isolated-env.mjs')
  assertMvpEnvironment(env)
  const overlaySha = env.MIKKA_UI_OVERLAY_SHA
  const receipt = JSON.parse(await readFile(join(root, '.cache/nightly/ui-origin.json'), 'utf8'))
  const indexDigest = 'sha256:' + createHash('sha256').update(html).digest('hex')
  if (!sha.test(build) || !sha.test(overlaySha ?? '') || env.MIKKA_TEST_DEPLOYMENT_SHA !== revision
    || receipt.source !== revision || receipt.webSource !== build || receipt.overlay !== overlaySha
    || receipt.indexDigest !== indexDigest) throw new Error('API_NIGHTLY_WEB_RECEIPT_MISMATCH')
  return { build, overlaySha }
}

/** Main product World only; native Eve artifacts have an independent compiler. */
export const productWorkflowDirectories = ['workflows', 'lib']

/** pg and every tracing package must remain one real Node module instance so
 * the early bootstrap instruments both API and Workflow step queries. */
export const nodeRuntimePackages = [
  'pg', 'ai', '@ai-sdk/gateway', 'drizzle-orm', 'officeparser', '@e965/xlsx', 'music-metadata', 'sharp',
  // Local World reads its adjacent package.json during real startup. Bundling
  // it loses that metadata and makes initDataDir reject the fallback 'bundled'.
  '@workflow/world-local',
  '@opentelemetry/api', '@opentelemetry/core', '@opentelemetry/exporter-trace-otlp-proto',
  '@opentelemetry/api-logs', '@opentelemetry/sdk-logs', '@opentelemetry/exporter-logs-otlp-proto',
  '@opentelemetry/instrumentation', '@opentelemetry/instrumentation-pg', '@opentelemetry/resources',
  '@opentelemetry/sdk-trace-base', '@opentelemetry/sdk-trace-node', '@opentelemetry/semantic-conventions',
]

export function workflowNodeExternals(nitro) {
  // @workflow/nitro 5.0.6 reads the old externals.external key even on Nitro3's
  // LocalBuilder branch. Rolldown's separate external list is not enough.
  nitro.options.externals = { ...(typeof nitro.options.externals === 'object' ? nitro.options.externals : {}),
    external: [...new Set([...(nitro.options.externals?.external ?? []), ...nodeRuntimePackages])] }
}

export function assertApiBuildConfiguration(nitro, root, { development = false } = {}) {
  const options = nitro.options
  const configured = options.routes?.['/**']
  const entry = typeof configured === 'string' ? configured : configured?.handler
  const expected = join(root, `apps/api/runtime/${development ? 'dev-entry' : 'entry'}.ts`)
  // `@/…` resolves through the repository root alias, so the contract checks
  // that the root is wired and that the historical framework specifiers are
  // gone from the alias table — a leftover entry would silently shadow the
  // application's own modules. Both sides go through `resolve`: the real
  // callers derive `root` from a directory URL, which keeps a trailing slash,
  // while the alias table holds the same path without one. The key must be
  // present: `resolve('')` is the working directory, which would match `root`
  // whenever the build runs from the repository.
  const aliasRoot = options.alias?.['@']
  if (entry !== expected || typeof aliasRoot !== 'string' || resolve(aliasRoot) !== resolve(root)
    || Object.keys(options.alias ?? {}).some(key => key === 'next' || key.startsWith('next/'))
    || Object.keys(options.alias ?? {}).some(key => key.startsWith('next-intl'))
    || options.workflow?.dirs?.length !== productWorkflowDirectories.length
    || productWorkflowDirectories.some((directory, index) => options.workflow.dirs[index] !== directory)
    || !options.plugins?.includes(join(root, 'apps/api/plugins/security-headers.ts'))
    || !options.plugins?.includes(join(root, 'apps/api/plugins/workflow-world.ts'))
    || !options.externals?.external?.includes('pg')) throw new Error('API_CONFIG_NOT_LOADED')
}
