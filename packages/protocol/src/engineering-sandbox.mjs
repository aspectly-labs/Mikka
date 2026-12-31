export const AUDIENCE = 'mikka-engineering-sandbox'
export const REPOSITORY = 'alexj11324/Mikka'
const workflow = '/.github/workflows/engineering-sandbox.yml@refs/heads/main'
export const DEADLINE_MS = 10 * 60_000
export const EVE_DEADLINE_MS = 15 * 60_000
export const RECEIPT_MS = 7 * 24 * 60 * 60_000

export const sourceSuites = {
  'factory-handoff': [
    'scripts/dev-local/factory-device-acceptance.test.mjs',
    'scripts/dev-local/factory-device-acceptance.mjs',
    'scripts/dev-local/daemon-fault.mjs',
    'scripts/dev-local/model-scripts.mjs',
    'scripts/dev-local/native-model-script.mjs',
  ],
  'startup-timing': [
    'scripts/acceptance/cloud-startup-report.test.mjs',
    'scripts/acceptance/cloud-startup-report.mjs',
    'scripts/acceptance/cloud-startup.mjs',
    'scripts/acceptance/cloud-startup-evidence.mjs',
    'scripts/acceptance/eve-session.mjs',
    'scripts/acceptance/owned-codex-actor.mjs',
    'scripts/acceptance/personal-workspace.mjs',
    'scripts/acceptance/team-workspace.mjs',
    'packages/daemon/harness/pins.json',
    'lib/smoke-account.ts',
    'lib/account/avatar-file.ts',
    'lib/desktop-rpc/version.ts',
    'lib/desktop-rpc/wire.ts',
  ],
}

export const jobs = {
  ...sourceSuites,
  'postgres-policy': ['drizzle/20261029011701_cli_run_policy.sql'],
}

export function githubRun(claims, repository, repositoryId) {
  if (!repository || !/^[1-9][0-9]*$/.test(repositoryId ?? '') ||
      claims.repository !== repository || claims.repository_id !== repositoryId ||
      claims.workflow_ref !== repository + workflow || claims.ref !== 'refs/heads/main' ||
      claims.sub !== 'repo:' + repository + ':ref:refs/heads/main' ||
      claims.event_name !== 'workflow_dispatch' ||
      !/^[1-9][0-9]{0,19}$/.test(claims.run_id) || !/^[1-9][0-9]{0,5}$/.test(claims.run_attempt)) return null
  return claims.run_id + '/' + claims.run_attempt
}

export function validJob(input) {
  return input && Object.hasOwn(jobs, input.workload) && /^[0-9a-f]{40}$/.test(input.sha) &&
    Number.isSafeInteger(input.issue) && input.issue > 0 && input.issue < 2 ** 31
}


// The workload inventory and GitHub OIDC admission rules are wire/security
// facts shared by the Cloudflare sandbox Worker and the trusted Actions client.
// Container execution and immutable-source retrieval remain Worker ownership.
