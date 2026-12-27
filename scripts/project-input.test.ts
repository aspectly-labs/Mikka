import assert from 'node:assert/strict'
import { test } from 'node:test'
import { personalProjectSelection, projectInput, projectPatch, projectPeople, hasDependencyCycle, DEFAULT_PROJECT_PROPERTIES } from '../lib/project-input'

const input = { name: '项目验收', summary: '', description: '', status: 'backlog', priority: 'none', lead: '', team: 'Mikka', startDate: '', targetDate: '', properties: DEFAULT_PROJECT_PROPERTIES }
const a = '00000000-0000-4000-8000-000000000001'
const b = '00000000-0000-4000-8000-000000000002'
const c = '00000000-0000-4000-8000-000000000003'
const node = (id: string, dependencyIds: string[]) => ({ id, properties: { dependencyIds } })

test('new projects support no priority and default properties', () => { assert.equal(projectInput.parse(input).priority, 'none'); const { properties: _, ...legacy } = input; assert.deepEqual(projectInput.parse(legacy).properties, DEFAULT_PROJECT_PROPERTIES) })
test('rejects a blank project name', () => assert.equal(projectInput.safeParse({ ...input, name: '  ' }).success, false))
test('trims the project title', () => assert.equal(projectInput.parse({ ...input, name: '  项目  ' }).name, '项目'))
test('rejects invalid statuses and priorities', () => { for (const [key, value] of [['status', 'unknown'], ['priority', 'invalid']]) assert.equal(projectInput.safeParse({ ...input, [key]: value }).success, false) })
test('rejects invalid calendar dates', () => assert.equal(projectInput.safeParse({ ...input, startDate: '2026-02-30' }).success, false))
test('rejects target date before start date', () => assert.equal(projectInput.safeParse({ ...input, startDate: '2026-10-25', targetDate: '2026-10-20' }).success, false))
test('allows clearing dates', () => assert.equal(projectInput.safeParse({ ...input, targetDate: '2026-10-25' }).success, true))
test('accepts stable people IDs; Workspace authority is validated inside the write transaction', () => {
  const parsed = projectInput.parse({ ...input, lead: 'person-a', properties: { ...DEFAULT_PROJECT_PROPERTIES, members: ['person-a', 'person-b'] } })
  assert.deepEqual(projectPeople(parsed, 'actor'), { leadUserId: 'person-a', memberIds: ['person-a', 'person-b'] })
})
test('legacy me aliases resolve only to this authenticated actor', () => {
  assert.deepEqual(projectPeople(projectInput.parse({ ...input, lead: 'me', properties: { ...DEFAULT_PROJECT_PROPERTIES, members: ['me', 'actor'] } }), 'actor'), { leadUserId: 'actor', memberIds: ['actor'] })
})
test('explicit nullable lead and member IDs override legacy compatibility input', () => {
  assert.deepEqual(projectPeople(projectInput.parse({ ...input, lead: 'me', leadUserId: null, memberIds: ['person-b'], properties: { ...DEFAULT_PROJECT_PROPERTIES, members: ['me'] } }), 'actor'), { leadUserId: null, memberIds: ['person-b'] })
})
test('Team display names carry no validation or tenancy authority', () => assert.equal(projectInput.parse({ ...input, team: 'Other display name' }).team, 'Other display name'))
test('rejects duplicate labels after trimming', () => assert.equal(projectInput.safeParse({ ...input, properties: { ...DEFAULT_PROJECT_PROPERTIES, labels: ['设计', ' 设计 '] } }).success, false))
test('rejects unnamed milestones', () => assert.equal(projectInput.safeParse({ ...input, properties: { ...DEFAULT_PROJECT_PROPERTIES, milestones: [{ id: a, name: '', targetDate: '', completed: false }] } }).success, false))
test('rejects duplicate milestone ids', () => { const milestone = { id: a, name: '交付', targetDate: '', completed: false }; assert.equal(projectInput.safeParse({ ...input, properties: { ...DEFAULT_PROJECT_PROPERTIES, milestones: [milestone, milestone] } }).success, false) })
test('property updates require a valid id and revision', () => { assert.equal(projectPatch.safeParse({ id: a, revision: 1, changes: { status: 'started' } }).success, true); assert.equal(projectPatch.safeParse({ id: a, changes: { status: 'started' } }).success, false) })
test('status-only updates never inject defaults or erase labels and milestones', () => { const patch = projectPatch.parse({ id: a, revision: 1, changes: { status: 'paused' } }); assert.deepEqual(patch.changes, { status: 'paused' }); assert.equal('properties' in patch.changes, false) })
test('rejects empty property updates', () => assert.equal(projectPatch.safeParse({ id: a, revision: 1, changes: {} }).success, false))
test('rejects self dependencies', () => assert.equal(hasDependencyCycle(a, [a], []), true))
test('rejects indirect dependency cycles', () => assert.equal(hasDependencyCycle(a, [b], [node(b, [c]), node(c, [a])]), true))
test('allows shared dependencies without cycles', () => assert.equal(hasDependencyCycle(a, [b, c], [node(b, [c]), node(c, [])]), false))
test('replaces old dependency edges when validating an update', () => assert.equal(hasDependencyCycle(a, [], [node(a, [b]), node(b, [a])]), false))
test('keeps the installed renderer’s personal project selection read contract', () => {
  const empty = { organizationId: null, projectId: null, revision: 0, projects: [] }
  assert.deepEqual(personalProjectSelection.parse(empty), empty)
  const selected = { organizationId: a, projectId: b, revision: 2, projects: [{ id: b, name: '项目' }] }
  assert.deepEqual(personalProjectSelection.parse(selected), selected)
  for (const fields of [{ organizationId: 'invalid' }, { projectId: 'invalid' }, { revision: -1 }, { revision: 1.5 },
    { projects: [{ id: 'invalid', name: '项目' }] }, { projects: [{ id: b }] }]) {
    assert.equal(personalProjectSelection.safeParse({ ...selected, ...fields }).success, false)
  }
})
test('unneeded Project input internals remain private', async () => {
  const mod = await import('../lib/project-input') as Record<string, unknown>
  for (const retired of ['projectProperties', 'projectFields']) {
    assert.equal(retired in mod, false, `${retired} must not be exported`)
  }
})
