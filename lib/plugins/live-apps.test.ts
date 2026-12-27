// No hard-coded app list decides which Composio apps can be listed, connected, governed or have an
// identity: each of these takes any toolkit Composio lists and keeps per-app code as an optional extra.
import assert from 'node:assert/strict'
import test from 'node:test'
import { policyRows, setAppPolicyInput } from '@/lib/app-policy/apps'
import { isComposioToolkitSlug, providerIdentity } from '@/lib/composio-accounts'

test('the workspace app policy lists and accepts any Composio toolkit, never Mikka’s own integrations', () => {
  const stored = new Map([['hubspot', 'deny' as const], ['github', 'deny' as const]])
  assert.deepEqual(policyRows(stored, ['zendesk', 'hubspot', 'linear', 'BAD SLUG', 'gmail']), [
    { app: 'gmail', access: 'allow' }, { app: 'hubspot', access: 'deny' }, { app: 'zendesk', access: 'allow' },
  ])
  assert.ok(setAppPolicyInput.safeParse({ app: 'salesforce', access: 'deny' }).success)
  assert.ok(setAppPolicyInput.safeParse({ app: 'googledrive', access: 'allow' }).success)
  for (const app of ['github', 'linear', 'telegram', 'Gmail', '']) assert.equal(setAppPolicyInput.safeParse({ app, access: 'deny' }).success, false, app)
})

test('an identity lookup is an optional extra: any other toolkit has none and is still a Composio toolkit', () => {
  assert.ok(providerIdentity('gmail'))
  assert.equal(providerIdentity('hubspot'), null)
  assert.equal(providerIdentity('constructor'), null)
  assert.equal(isComposioToolkitSlug('hubspot'), true)
  assert.equal(isComposioToolkitSlug('github'), false)
  assert.equal(isComposioToolkitSlug('BAD SLUG'), false)
})
