import assert from 'node:assert/strict'
import { test } from 'node:test'
import { safeAuthReturn } from './auth-return'
import { serverPageKind } from './server-pages'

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
  assert.equal(safeAuthReturn(`/?issue=${issueId}&workspace=bad`), '/')
  assert.equal(serverPageKind(new URL(`https://example.test/mikka/?issue=${issueId}&workspace=${workspaceId}`)), null)
  assert.equal(safeAuthReturn('/api/integrations/composio/callback/other'), '/')
  assert.equal(safeAuthReturn('https://example.com/api/integrations/composio/callback'), '/')
})

test('cold desktop links retain the existing workspace selection through sign-in', () => {
  for (const path of [
    `/?bot=${workspaceId}`,
    `/?group=${workspaceId}`,
    `/?bot=${workspaceId}&thread=${issueId}`,
    `/?issue=${issueId}&thread=${workspaceId}`,
    `/?issue=${issueId}&workspace=${workspaceId}`,
    `/?section=automations&automation=${issueId}&workspace=${workspaceId}`,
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

test('authentication returns remain server documents without a workspace session', () => {
  for (const path of ['/sign-in', '/sign-up', '/device', '/oauth/consent', '/invite/' + 'a'.repeat(64), '/organization-invite/' + 'b'.repeat(64)]) {
    assert.equal(serverPageKind(new URL('/mikka' + path, 'https://self.example')), 'authentication')
  }
  assert.equal(serverPageKind(new URL('https://self.example/mikka/invite/invalid')), null)
})

test('desktop sign-in returns accept current settings and legacy section names', () => {
  for (const id of ['preferences', 'security', 'mcp', 'skills-mcp', 'developer', 'members', 'teams', 'billing', 'cloud', 'profile', 'devices', 'workspace', 'bots']) {
    const path = '/settings?section=' + id
    assert.equal(safeAuthReturn(path), path, id)
  }
})

test('withheld, retired and unknown section names cannot be used for sign-in returns', () => {
  for (const id of ['review-repositories', 'review-config', 'referrals', 'experiments', 'cloud-credentials', 'bot-permissions', 'unknown', 'constructor']) {
    assert.equal(safeAuthReturn('/settings?section=' + id), '/', id)
  }
})
