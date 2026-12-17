import assert from 'node:assert/strict'
import { test } from 'node:test'
import { oauthResumePath, safeAuthReturn } from './auth-return'

const workspaceId = 'f6a2f5d8-1c08-4f20-9ba5-ffb596f2443c'
const issueId = 'e98b4c53-dc40-4c49-9d83-3af884c6e00e'

test('allows supported local destinations with validated settings context', () => {
  assert.equal(safeAuthReturn('/'), '/')
  assert.equal(safeAuthReturn('/settings?section=preferences'), '/settings?section=preferences')
  assert.equal(safeAuthReturn(`/settings?section=workspace&workspace=${workspaceId}`), `/settings?section=workspace&workspace=${workspaceId}`)
  assert.equal(safeAuthReturn('/settings?section=integrations'), '/settings?section=integrations')
  assert.equal(safeAuthReturn('/settings?section=account'), '/settings?section=account')
  assert.equal(safeAuthReturn('/settings?section=notifications'), '/settings?section=notifications')
  assert.equal(safeAuthReturn('/settings?section=constructor'), '/')
  assert.equal(safeAuthReturn(`/settings/teams?workspace=${workspaceId}&create=1`), `/settings/teams?workspace=${workspaceId}&create=1`)
  assert.equal(safeAuthReturn(`/settings/members?workspace=${workspaceId}&invite=1`), `/settings/members?workspace=${workspaceId}&invite=1`)
  assert.equal(safeAuthReturn(`/?issue=${issueId}`), `/?issue=${issueId}`)
  assert.equal(safeAuthReturn(`/invite/${'a'.repeat(64)}`), `/invite/${'a'.repeat(64)}`)
  assert.equal(safeAuthReturn(`/organization-invite/${'b'.repeat(64)}`), `/organization-invite/${'b'.repeat(64)}`)
  assert.equal(safeAuthReturn('/devices'), '/settings?section=devices')
  assert.equal(safeAuthReturn('/device'), '/device')
  assert.equal(safeAuthReturn('/device?user_code=ABCD-EFGH'), '/device?user_code=ABCD-EFGH')
  assert.equal(safeAuthReturn('/design-team'), '/design-team')
  assert.equal(safeAuthReturn('/w/design-team'), '/design-team')
  assert.equal(safeAuthReturn('/workspaces/new'), '/workspaces/new')
  assert.equal(safeAuthReturn('/api/integrations/composio/callback'), '/api/integrations/composio/callback')
})

test('rejects external redirects, unsupported settings state, and malformed context', () => {
  assert.equal(safeAuthReturn('/organization-invite/' + 'b'.repeat(63)), '/')
  assert.equal(safeAuthReturn('/organization-invite/' + 'B'.repeat(64)), '/')
  assert.equal(safeAuthReturn('/organization-invite/' + 'b'.repeat(64) + '?next=https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/organization-invite/' + 'b'.repeat(64) + '/extra'), '/')
  assert.equal(safeAuthReturn('/w/design-team?next=https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/design-team?next=https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/w/a'), '/')
  assert.equal(safeAuthReturn('/api'), '/')
  assert.equal(safeAuthReturn('/login'), '/')
  assert.equal(safeAuthReturn('/en'), '/')
  assert.equal(safeAuthReturn('//attacker.example'), '/')
  assert.equal(safeAuthReturn('/device?user_code=ABCD-EFGH&next=https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/device?user_code=ABCD&user_code=EFGH'), '/')
  assert.equal(safeAuthReturn('https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/settings?section=administration'), '/')
  assert.equal(safeAuthReturn('/settings?next=https://attacker.example'), '/')
  assert.equal(safeAuthReturn('/settings/teams?workspace=not-a-uuid'), '/')
  assert.equal(safeAuthReturn('/settings/members?invite=0'), '/')
  assert.equal(safeAuthReturn('/settings/members?invite=1&invite=1'), '/')
  assert.equal(safeAuthReturn('/?issue=bad-id'), '/')
  assert.equal(safeAuthReturn('/api/integrations/composio/callback/other'), '/')
  assert.equal(safeAuthReturn('https://example.com/api/integrations/composio/callback'), '/')
})

test('OAuth resume URLs omit app-only parameters while preserving the signed request', () => {
  const path = oauthResumePath({ sig: 'signed', exp: '123', client_id: 'client', response_type: 'code', oauth: 'failed', continue: 'google', next: '/' })
  assert.equal(path, '/api/auth/oauth2/authorize?client_id=client&response_type=code')
})

test('cold desktop links retain the existing workspace selection through sign-in', () => {
  for (const path of [
    `/?bot=${workspaceId}`,
    `/?group=${workspaceId}`,
    `/?bot=${workspaceId}&thread=${issueId}`,
    `/?issue=${issueId}&thread=${workspaceId}`,
    `/?artifact=${issueId}`,
    '/?threads=all',
    `/?threads=${workspaceId}`,
    '/?section=all-issues',
    `/?section=team-projects&team=${workspaceId}&project=${issueId}`,
    `/?section=agent&session=${workspaceId}`,
  ]) assert.equal(safeAuthReturn(path), path)
  for (const path of [
    `/?bot=${workspaceId}&next=https://attacker.example`,
    `/?bot=${workspaceId}&bot=${issueId}`,
    '/?bot=https://attacker.example', '/?artifact=bad-id', '/?threads=everything',
    '/?section=constructor', '/?section=all-issues#https://attacker.example',
    '/?section=all-issues&app=https://attacker.example', '/?thread=',
  ]) assert.equal(safeAuthReturn(path), '/', path)
})

test('returns to the plugins page and any store app page, nothing else', () => {
  assert.equal(safeAuthReturn('/?section=plugins'), '/?section=plugins')
  assert.equal(safeAuthReturn('/?section=plugins&app=gmail'), '/?section=plugins&app=gmail')
  assert.equal(safeAuthReturn('/?section=plugins&app=github'), '/?section=plugins&app=github')
  // Any store app (a toolkit slug), not only the first seven.
  assert.equal(safeAuthReturn('/?section=plugins&app=hubspot'), '/?section=plugins&app=hubspot')
  assert.equal(safeAuthReturn('/?section=plugins&app=google_maps'), '/?section=plugins&app=google_maps')
  // Only the slug's shape: never a URL, a path, another case or an overlong value.
  for (const app of ['HubSpot', 'hub-spot', '1password', '_x', 'https://evil.test', '//evil.test', '../settings', 'a%2Fb', 'gmail&next=/', '', 'x'.repeat(65)]) {
    assert.equal(safeAuthReturn(`/?section=plugins&app=${encodeURIComponent(app)}`), '/', app)
  }
  assert.equal(safeAuthReturn('/?section=plugins&app=gmail&next=//evil.test'), '/')
  assert.equal(safeAuthReturn('/?section=plugins&app=gmail&app=hubspot'), '/')
})

test('returns to an app page under 设置 › 连接, and only there', () => {
  assert.equal(safeAuthReturn('/settings?section=connections&app=github'), '/settings?section=connections&app=github')
  assert.equal(safeAuthReturn('/settings?section=connections&app=hubspot'), '/settings?section=connections&app=hubspot')
  assert.equal(safeAuthReturn('/settings?section=connections&app=Not%20A%20Slug'), '/')
  assert.equal(safeAuthReturn('/settings?section=account&app=github'), '/')
})

test('Slack handoff accepts an opaque intent and an optional allowlisted Settings destination', () => {
  const token = 'a'.repeat(43)
  const path = '/api/integrations/slack/connect?intent=' + token
  for (const target of [path, path + '&settings=connections', path + '&settings=integrations']) {
    assert.equal(safeAuthReturn(target), target)
  }
  for (const target of [
    path + '&next=https://example.invalid',
    path + '&settings=https://example.invalid',
    path + '&settings=account',
    path + '&settings=integrations&settings=connections',
    path + '&intent=' + token,
    path + '!',
    path.replace('slack', 'other'),
  ]) assert.equal(safeAuthReturn(target), '/')
})

test('authentication returns to an exact shared Thread and Workspace', () => {
  const thread = '40000000-0000-4000-8000-000000000001'
  const workspace = '40000000-0000-4000-8000-000000000002'
  const address = `/?sharedThread=${thread}&workspace=${workspace}`
  assert.equal(safeAuthReturn(address), address)
  assert.equal(safeAuthReturn(`/?sharedThread=${thread}`), '/')
  assert.equal(safeAuthReturn(address + '&next=https://example.invalid'), '/')
})
