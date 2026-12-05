import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'nitro'
import type { ModuleOptions as WorkflowOptions } from 'workflow/nitro'
import { configuredDeploymentId } from '../../lib/deployment-id.mjs'
import { deploymentStage } from '../../lib/deployment-stage.mjs'
import { publicEnv, withLegacyPublicDefines } from '../../lib/public-env.mjs'
import { envValue } from '../../lib/env/runtime.mjs'
import { apiAliases } from './compat-aliases.mjs'
import { nodeRuntimePackages, productWorkflowDirectories, workflowNodeExternals } from './build-contract.mjs'
import { publicAssetConfiguration } from './public-assets.mjs'
import { nodeRequestAuthority } from './request-authority-module.mjs'
import { builtinServices } from './builtin-services-module.mjs'
import { workflowDevelopmentAliases } from './workflow-development-aliases.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const stage = deploymentStage()
const revision = envValue('MIKKA_BUILD_REVISION') || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('API_BUILD_SHA_REQUIRED')
// An empty value counts as unset, under either name (lib/public-env.mjs).
const build = publicEnv('MIKKA_PUBLIC_BUILD') || revision
const assets = await publicAssetConfiguration(root)

export default defineConfig({
  workspaceDir: root,
  serverDir: false,
  builder: 'rolldown',
  buildDir: `${root}/node_modules/.cache/mikka-api`,
  modules: [workflowNodeExternals, 'workflow/nitro', workflowDevelopmentAliases, nodeRequestAuthority, builtinServices],
  plugins: [`${root}/apps/api/plugins/security-headers.ts`, `${root}/apps/api/plugins/workflow-world.ts`, `${root}/apps/api/plugins/eve-service.ts`],
  routes: { '/**': `${root}/apps/api/runtime/entry.ts` },
  ...assets,
  manifest: { deploymentId: configuredDeploymentId() },
  alias: apiAliases,
  rolldownConfig: { external: nodeRuntimePackages },
  // The external AI SDK imports these at startup. Workflow still compiles Gateway's serializers.
  traceDeps: [...nodeRuntimePackages.map(name => `${name}*`), '@ai-sdk/gateway*', '@vercel/oidc', 'zod*'],
  // Discover only product sources. Eve compiles its independent World under
  // apps/eve/.eve and .output before this build; those are never product inputs.
  workflow: { dirs: productWorkflowDirectories, runtime: 'nodejs24.x', sourcemap: false, dashboard: false } satisfies WorkflowOptions,
  // Each public constant is also replaced under its legacy NEXT_PUBLIC_* name until phase 2 (lib/public-env.mjs).
  replace: withLegacyPublicDefines({
    'process.env.MIKKA_UI_OVERLAY_SHA': JSON.stringify(envValue('MIKKA_UI_OVERLAY_SHA') ?? ''),
    'process.env.MIKKA_BASE_PATH': JSON.stringify('/mikka'),
    'process.env.MIKKA_PUBLIC_BUILD': JSON.stringify(build),
    'process.env.MIKKA_TEST_BUILD_SHA': JSON.stringify(envValue('MIKKA_TEST_DEPLOYMENT_SHA') ?? ''),
    'process.env.MIKKA_PUBLIC_COMPUTER_DEPLOYMENT': JSON.stringify(stage ?? ''),
  }),
  sourcemap: false,
  compatibilityDate: '2026-11-05',
})
