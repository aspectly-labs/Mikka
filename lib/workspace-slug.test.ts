import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  extractWorkspaceSlug,
  isReservedWorkspaceSlug,
  isValidWorkspaceSlug,
  workspaceSlug,
} from './workspace-slug'

test('reserved top-level paths cannot be used as workspace slugs', () => {
  for (const reserved of [
    'api', 'auth', 'login', 'logout', 'oauth', 'settings', 'invite', 'join',
    'issue', 'w', 'en', 'zh-cn', 'zh-CN', 'mikka', 'assets', '_next',
    'dashboard', 'sign-in', 'sign-up', 'device', 'devices', 'workspaces',
    'billing', 'preview', 'admin', 'status', 'health', 'mcp', 'rpc',
  ]) {
    assert.equal(isReservedWorkspaceSlug(reserved), true, reserved)
    assert.equal(isValidWorkspaceSlug(reserved), false, reserved)
    assert.equal(extractWorkspaceSlug(`/${reserved}`), null, reserved)
  }
})

test('valid non-reserved workspace slugs resolve at top-level /<slug>', () => {
  for (const slug of ['acme', 'design-team', 'product-eng', 'a1b', 'my-company-2026']) {
    assert.equal(isReservedWorkspaceSlug(slug), false, slug)
    assert.equal(isValidWorkspaceSlug(slug), true, slug)
    assert.equal(extractWorkspaceSlug(`/${slug}`), slug, slug)
  }
  assert.equal(extractWorkspaceSlug('/acme/settings'), null)
  assert.equal(extractWorkspaceSlug('/w/acme'), null)
  assert.equal(extractWorkspaceSlug('/a'), null)
  assert.equal(extractWorkspaceSlug('/-acme'), null)
  assert.equal(extractWorkspaceSlug('/acme-'), null)
})

test('workspaceSlug appends suffix when generated slug collides with a reserved route', () => {
  assert.equal(workspaceSlug('Acme Corp', 'abcde'), 'acme-corp')
  assert.equal(workspaceSlug('Settings', 'abcde'), 'settings-abcde')
  assert.equal(workspaceSlug('API', 'abcde'), 'api-abcde')
  assert.equal(workspaceSlug('Login', 'abcde'), 'login-abcde')
  assert.equal(workspaceSlug('QA 第二工作区', 'abcde'), 'qa-abcde')
  assert.equal(workspaceSlug('', 'abcde'), '')
})
