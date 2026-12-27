import assert from 'node:assert/strict'
import test from 'node:test'

import { workspaceLink, workspaceSectionLink } from './workspace-navigation'

const BOT = '3f0c9d2e-5b1a-4c7e-9f00-1a2b3c4d5e6f'
const ISSUE = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const RUN = '0f1e2d3c-4b5a-4968-8776-655443322110'
const ARTIFACT = '2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901'
const WORKSPACE = '5f4e3d2c-1b0a-4987-8675-64534231201f'

test('links built from nothing and explicit workspace section links', () => {
  assert.equal(workspaceLink({ issue: ISSUE }), `/?issue=${ISSUE}`)
  assert.equal(workspaceLink({ issue: ISSUE, thread: RUN }), `/?issue=${ISSUE}&thread=${RUN}`)
  assert.equal(workspaceLink({ issue: ISSUE, thread: RUN }, WORKSPACE), `/?issue=${ISSUE}&thread=${RUN}&workspace=${WORKSPACE}`)
  assert.equal(workspaceLink({ bot: BOT }), `/?bot=${BOT}`)
  assert.equal(workspaceLink({ section: 'coordinator' }), '/')
  assert.equal(workspaceLink({ section: 'all-issues' }), '/?section=all-issues')
  assert.equal(workspaceSectionLink('artifacts', WORKSPACE), `/?section=artifacts&workspace=${WORKSPACE}`)
})

test('task, artifact and integration links retain the server target and query order', () => {
  assert.equal(workspaceLink({}), '/')
  assert.equal(workspaceLink({ section: 'coordinator', issue: ISSUE }), `/?section=coordinator&issue=${ISSUE}`)
  assert.equal(workspaceLink({ bot: BOT, issue: ISSUE, thread: RUN }), `/?bot=${BOT}&issue=${ISSUE}&thread=${RUN}`)
  assert.equal(workspaceLink({ issue: ISSUE, thread: null }), `/?issue=${ISSUE}`)
  assert.equal(workspaceLink({ artifact: ARTIFACT }), `/?artifact=${ARTIFACT}`)
  assert.equal(workspaceLink({ issue: ISSUE, artifact: ARTIFACT }), `/?issue=${ISSUE}&artifact=${ARTIFACT}`)
  assert.equal(workspaceLink({ section: 'artifacts', bot: BOT, artifact: ARTIFACT }), `/?section=artifacts&artifact=${ARTIFACT}`)
  assert.equal(workspaceLink({ section: 'plugins' }), '/?section=plugins')
  assert.equal(workspaceLink({ section: 'automations' }), '/?section=automations')
})

test('query values cannot override the selected workspace or inject another destination', () => {
  const url = new URL(workspaceLink({ issue: 'a&workspace=b#evil', thread: '//example.test' }, WORKSPACE), 'https://mikka.invalid')
  assert.equal(url.origin, 'https://mikka.invalid')
  assert.equal(url.pathname, '/')
  assert.equal(url.hash, '')
  assert.deepEqual([...url.searchParams], [['issue', 'a&workspace=b#evil'], ['thread', '//example.test'], ['workspace', WORKSPACE]])
})
