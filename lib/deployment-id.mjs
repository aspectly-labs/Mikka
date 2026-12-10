// Node/release-environment access for the canonical protocol deployment-id
// format. A rerun gets a distinct identifier even when the source revision is
// unchanged.

import { pathToFileURL } from 'node:url'
import { buildDeploymentId, isValidDeploymentId } from '@mikka/protocol/deployment-id'
import { envValue, runtimeEnv } from './env/runtime.mjs'

export { buildDeploymentId, isValidDeploymentId, releaseBuiltAfter } from '@mikka/protocol/deployment-id'

/** The id selected by the release workflow, or undefined outside a release build. */
export function configuredDeploymentId(env = runtimeEnv()) {
  const id = env.MIKKA_DEPLOYMENT_ID
  if (!id) return undefined
  if (!isValidDeploymentId(id)) throw new Error(`MIKKA_DEPLOYMENT_ID ${JSON.stringify(id)} is not a valid release id`)
  return id
}

// `node lib/deployment-id.mjs` prints the id for this run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${buildDeploymentId({ sha: envValue('GITHUB_SHA'), runId: envValue('GITHUB_RUN_ID'), runAttempt: envValue('GITHUB_RUN_ATTEMPT') })}\n`)
}
