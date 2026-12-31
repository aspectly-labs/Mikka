import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { DEPLOYMENT_SWITCHES, deploymentSwitch, overrideDeploymentSwitch, refreshDeploymentSwitches, resetDeploymentSwitches, deploymentName } from './deployment-switches'

const posthog = (flags: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const requests: unknown[] = []
  const fetcher = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ errorsWhileComputingFlags: false, flags, ...extra })
  }) as unknown as typeof fetch
  return { fetcher, requests }
}
const flag = (enabled: boolean) => ({ enabled, variant: null })

beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'cloud', MIKKA_PUBLIC_POSTHOG_KEY: '', NEXT_PUBLIC_POSTHOG_KEY: '' })
  resetDeploymentSwitches()
  for (const name of Object.keys(DEPLOYMENT_SWITCHES) as (keyof typeof DEPLOYMENT_SWITCHES)[]) overrideDeploymentSwitch(name, undefined)
})

test('without PostHog a switch reads the old variable, then its default', () => {
  assert.equal(deploymentSwitch('issueTools', {}), true, 'shipped on')
  assert.equal(deploymentSwitch('factoryRouting', {}), true, 'all task dispatch ships through Factory')
  assert.equal(deploymentSwitch('factoryRouting', { MIKKA_FACTORY_ROUTING_ENABLED: '1' }), true)
  assert.equal(deploymentSwitch('cloudComputerTasks', { MIKKA_CLOUD_COMPUTER_TASKS: '0' }), false)
  assert.equal(deploymentSwitch('cloudComputerTasks', { MIKKA_CLOUD_COMPUTER_TASKS: 'yes' }), true, 'only 0 turned it off')
  assert.equal(deploymentSwitch('proactiveProfile', { PROACTIVE_PROFILE_ENABLED: 'TRUE' }), true)
  assert.equal(deploymentSwitch('credentialVault', {}), true)
})

test('a switch whose flag exists decides by PostHog and its default only; its old variable is gone', () => {
  for (const [name, variable] of [['issueTools', 'MIKKA_ISSUE_TOOLS_ENABLED'], ['personalMailbox', 'MIKKA_PERSONAL_MAILBOX_ENABLED'], ['personalWrites', 'MIKKA_PERSONAL_WRITES_ENABLED']] as const) {
    assert.equal('legacy' in DEPLOYMENT_SWITCHES[name], false, name)
    for (const value of ['0', '1', 'false', '']) assert.equal(deploymentSwitch(name, { [variable]: value }), true, `${variable}=${value}`)
  }
  // On in production but off by default: keeps its variable so a fresh process does not turn it off.
  assert.equal(deploymentSwitch('byosEnrollment', { MIKKA_EDITION: 'cloud' }), false)
  assert.equal(deploymentSwitch('byosEnrollment', {}), true, 'community uses the deployed enrollment default without PostHog')
  assert.equal(deploymentSwitch('byosEnrollment', { MIKKA_BYOS_ENROLLMENT_ENABLED: '1' }), true)
})

test('a test override wins over PostHog and the variable, and clears', async () => {
  await refreshDeploymentSwitches('phc_test', posthog({ 'mikka-issue-tools-off': flag(false), 'mikka-byos-enrollment': flag(true) }).fetcher)
  overrideDeploymentSwitch('issueTools', false)
  overrideDeploymentSwitch('byosEnrollment', false)
  assert.equal(deploymentSwitch('issueTools', { MIKKA_EDITION: 'cloud' }), false)
  assert.equal(deploymentSwitch('byosEnrollment', { MIKKA_EDITION: 'cloud', MIKKA_BYOS_ENROLLMENT_ENABLED: '1' }), false)
  overrideDeploymentSwitch('issueTools', undefined)
  overrideDeploymentSwitch('byosEnrollment', undefined)
  assert.equal(deploymentSwitch('issueTools', { MIKKA_EDITION: 'cloud' }), true)
  assert.equal(deploymentSwitch('byosEnrollment', { MIKKA_EDITION: 'cloud' }), true)
})

test('the test override is unreachable in production: it throws in a deployment or a production build, and only test code imports it', () => {
  for (const env of [{ NODE_ENV: 'production' }, ...['production', 'preview', 'development'].map(stage => ({ MIKKA_DEPLOYMENT_STAGE: stage }))]) {
    assert.throws(() => overrideDeploymentSwitch('issueTools', false, env), /tests only/, JSON.stringify(env))
  }
  assert.equal(deploymentSwitch('issueTools', {}), true, 'a refused override sets nothing')
  const files = execFileSync('git', ['grep', '-l', 'overrideDeploymentSwitch', '--', '.', ':!docs'], { encoding: 'utf8' }).trim().split('\n')
  const productionFiles = files.filter(file => file !== 'lib/deployment-switches.ts' && file !== 'scripts/knip-production-baseline.json' && !/(\.test|\.db)\.(ts|mts|mjs)$/.test(file) && !file.startsWith('tests/'))
  assert.deepEqual(productionFiles, [])
})

test('PostHog decides once it answers: a kill flag turns a shipped feature off, a gate flag turns one on', async () => {
  const { fetcher, requests } = posthog({ 'mikka-issue-tools-off': flag(true), 'mikka-factory-routing-off': flag(false), 'mikka-skill-model-evaluation': flag(false) })
  await refreshDeploymentSwitches('phc_test', fetcher)
  assert.equal(deploymentSwitch('issueTools', { MIKKA_EDITION: 'cloud' }), false)
  assert.equal(deploymentSwitch('factoryRouting', { MIKKA_EDITION: 'cloud' }), true)
  // An explicit false wins over the old variable that turned it on.
  assert.equal(deploymentSwitch('skillModelEvaluation', { MIKKA_EDITION: 'cloud', MIKKA_SKILL_MODEL_EVALUATION: '1' }), false)
  // A flag PostHog does not have leaves the old variable and default in charge.
  assert.equal(deploymentSwitch('factoryLifecycle', { MIKKA_EDITION: 'cloud', MIKKA_FACTORY_LIFECYCLE_ENABLED: '1' }), true)
  assert.deepEqual(requests, [{ api_key: 'phc_test', distinct_id: 'mikka-deployment', flag_keys_to_evaluate: Object.values(DEPLOYMENT_SWITCHES).map(entry => entry.flag), person_properties: { deployment: deploymentName() } }])
})

test('a kill flag created inactive never turns a shipped feature off', async () => {
  await refreshDeploymentSwitches('phc_test', posthog({ 'mikka-personal-mailbox-off': flag(false) }).fetcher)
  assert.equal(deploymentSwitch('personalMailbox', { MIKKA_EDITION: 'cloud' }), true)
  assert.equal(deploymentSwitch('cloudComputerTasks', { MIKKA_EDITION: 'cloud', MIKKA_CLOUD_COMPUTER_TASKS: '0' }), false, 'no flag answer: the old variable still decides')
  await refreshDeploymentSwitches('phc_test', posthog({ 'mikka-cloud-computer-tasks-off': flag(false) }).fetcher)
  assert.equal(deploymentSwitch('cloudComputerTasks', { MIKKA_EDITION: 'cloud', MIKKA_CLOUD_COMPUTER_TASKS: '0' }), true, 'PostHog answered; the old variable no longer decides')
})

test('group contribution kill flag restores baseline and the recognized environment policy is only a fallback',async()=>{
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud' }),true)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-route-v0'}),false)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-contribution-v1'}),true)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-contribution-v2'}),true)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-contribution-v3'}),true)
  await refreshDeploymentSwitches('phc_test',posthog({'mikka-group-contribution-off':flag(true)}).fetcher)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-contribution-v1'}),false)
  await refreshDeploymentSwitches('phc_test',posthog({'mikka-group-contribution-off':flag(false)}).fetcher)
  assert.equal(deploymentSwitch('groupContribution',{ MIKKA_EDITION: 'cloud',MIKKA_GROUP_DECISION_POLICY:'group-route-v0'}),true,'inactive flag restores the shipped candidate')
})

test('an outage, a partial evaluation or a multivariate flag keeps what was known', async () => {
  await refreshDeploymentSwitches('phc_test', posthog({ 'mikka-agent-kit-off': flag(true) }).fetcher)
  assert.equal(deploymentSwitch('agentKit', { MIKKA_EDITION: 'cloud' }), false)
  await refreshDeploymentSwitches('phc_test', posthog({}, { errorsWhileComputingFlags: true }).fetcher)
  await refreshDeploymentSwitches('phc_test', posthog({}, { quotaLimited: ['feature_flags'] }).fetcher)
  await refreshDeploymentSwitches('phc_test', (async () => new Response('', { status: 503 })) as unknown as typeof fetch)
  await assert.rejects(refreshDeploymentSwitches('phc_test', (async () => { throw new Error('network') }) as unknown as typeof fetch))
  assert.equal(deploymentSwitch('agentKit', { MIKKA_EDITION: 'cloud' }), false, 'no answer replaced the last one')
  await refreshDeploymentSwitches('phc_test', posthog({ 'mikka-agent-kit-off': { enabled: true, variant: 'b' } }).fetcher)
  assert.equal(deploymentSwitch('agentKit', { MIKKA_EDITION: 'cloud' }), true, 'a variant is not a switch answer')
  await refreshDeploymentSwitches(undefined, posthog({ 'mikka-agent-kit-off': flag(true) }).fetcher)
  assert.equal(deploymentSwitch('agentKit', { MIKKA_EDITION: 'cloud' }), true, 'no project key asks nothing')
})

test('every kill flag ends in -off and ships on; every gate ships off', () => {
  for (const [name, entry] of Object.entries(DEPLOYMENT_SWITCHES)) {
    assert.equal(entry.flag.endsWith('-off'), entry.kind === 'kill', name)
    assert.equal(entry.fallback, entry.kind === 'kill', name)
    if (!('legacy' in entry)) assert.equal(entry.kind, 'kill', `${name}: a gate without its variable would turn off in every fresh process`)
    assert.match(entry.flag, /^mikka-[a-z0-9-]+$/, name)
  }
})

test('the deployment says which one it is, so a flag can be on for production only', () => {
  assert.equal(deploymentName({ MIKKA_DEPLOYMENT_STAGE: 'production' }), 'production')
  assert.equal(deploymentName({ MIKKA_DEPLOYMENT_STAGE: 'preview', VERCEL_ENV: 'production' }), 'preview')
  assert.equal(deploymentName({ MIKKA_DEPLOYMENT_STAGE: 'development', VERCEL_ENV: 'preview' }), 'development')
  assert.throws(() => deploymentName({ MIKKA_DEPLOYMENT_STAGE: 'prod' }), /MIKKA_DEPLOYMENT_STAGE_INVALID/)
  assert.equal(deploymentName({ VERCEL_ENV: 'production' }), 'local')
  assert.equal(deploymentName({ VERCEL_ENV: 'preview' }), 'local')
  assert.equal(deploymentName({ VERCEL_ENV: 'development' }), 'local')
  assert.equal(deploymentName({}), 'local')
})

test('community ignores remote deployment answers and never sends a project key', async () => {
  const remote = posthog({ 'mikka-issue-tools-off': flag(true) })
  await refreshDeploymentSwitches('test-key', remote.fetcher)
  assert.equal(deploymentSwitch('issueTools', { MIKKA_EDITION: 'cloud' }), false)
  process.env.MIKKA_EDITION = 'community'
  process.env.MIKKA_PUBLIC_POSTHOG_KEY = 'test-key'
  await refreshDeploymentSwitches('test-key', remote.fetcher)
  assert.equal(remote.requests.length, 1)
  assert.equal(deploymentSwitch('issueTools'), true)
  assert.equal(deploymentSwitch('byosEnrollment'), true)
})
