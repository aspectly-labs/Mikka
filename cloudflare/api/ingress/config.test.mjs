import assert from 'node:assert/strict'
import test from 'node:test'
import { ingressConfig } from './config.mjs'

const id = 'aaaaaaaaaaaa-1949-1'

test('ingress maps the selected image with a private route and a bounded staging pool', () => {
  const input = { release: id, origin: 'https://app.example', image: 'registry.cloudflare.com/' + 'e'.repeat(32) + '/mikka-api@sha256:' + '3'.repeat(64) }
  const config = ingressConfig(input)
  assert.equal(config.workers_dev, false)
  assert.equal(config.preview_urls, false)
  assert.equal(config.containers[0].max_instances, 1)
  assert.equal(config.containers[0].image, input.image)
  assert.equal(config.vars.MIKKA_DEPLOYMENT_ID, input.release)
  assert.equal(config.ai, undefined)
})

test('ingress maps custom deployment metadata and underscore service names', () => {
  const input = { release: 'custom_release_v2', image: 'registry.example.test/team/api:release_2',
    origin: 'http://localhost:4310', taskMachine: 'task_service', eveService: 'eve_service',
    businessWorld: 'business_world', credentialIdentityService: 'identity_service',
    credentialBrokerService: 'broker_service' }
  const config = ingressConfig(input)
  assert.equal(config.name, 'mikka-api-' + input.release)
  assert.equal(config.containers[0].image, input.image)
  assert.deepEqual(config.vars, { PUBLIC_ORIGIN: input.origin, MIKKA_DEPLOYMENT_ID: input.release })
  assert.deepEqual(config.services, [
    { binding: 'TASK_MACHINE', service: input.taskMachine },
    { binding: 'EVE_SERVICE', service: input.eveService, entrypoint: 'EveService' },
    { binding: 'BUSINESS_WORLD', service: input.businessWorld, entrypoint: 'BusinessWorldService' },
    { binding: 'CREDENTIAL_IDENTITY', service: input.credentialIdentityService, entrypoint: 'AppIdentity' },
    { binding: 'CREDENTIAL_BROKER', service: input.credentialBrokerService, entrypoint: 'CredentialBroker' },
  ])
})


test('the API binds a dedicated task machine service only when a release names one', () => {
  const bound = ingressConfig({release:id,origin:'https://test.example',image:'registry.cloudflare.com/'+'0'.repeat(32)+'/mikka-api@sha256:'+'2'.repeat(64),taskMachine:'dedicated-machines'})
  assert.deepEqual(bound.services, [{ binding:'TASK_MACHINE', service:'dedicated-machines' }])
})

test('the API binds the LiteLLM service only when a release names one', () => {
  const input = { release: id, origin: 'https://test.example', image: 'registry.cloudflare.com/' + '0'.repeat(32) + '/mikka-api@sha256:' + '2'.repeat(64) }
  assert.equal(ingressConfig(input).services, undefined)
  assert.deepEqual(ingressConfig({ ...input, liteLlmService: 'mikka-litellm-staging' }).services, [{ binding: 'LITELLM', service: 'mikka-litellm-staging' }])
})
