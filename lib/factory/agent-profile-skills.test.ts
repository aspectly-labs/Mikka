import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { parseAgentProfile } from './agent-profile-definition'
import { agentProfileSkillSource, agentProfileSkillsCatalog, profileSkillRunAssignment, resolveAgentProfileSkills } from './agent-profile-skills'

const digestOf = (value: string) => createHash('sha256').update(value).digest('hex')

test('official catalogue keeps the legacy three and adds reviewed coding capabilities without bodies', () => {
  const catalog = agentProfileSkillsCatalog()
  for (const id of ['implementation-evidence', 'independent-review', 'systematic-debugging', 'test-driven-development', 'verification-before-completion', 'performance-investigation', 'security-review']) {
    const skill = catalog.find(item => item.id === id)
    assert.ok(skill, id)
    assert.equal(skill.source, 'official')
    assert.equal(skill.available, true)
    assert.ok(skill.description.length > 0 && skill.description.length <= 500)
    assert.ok(!('content' in skill))
  }
  assert.equal(new Set(catalog.map(skill => skill.id)).size, catalog.length)
  assert.ok(catalog.every(skill => skill.digest.length === 64))
})

test('namespaced Skill references parse, stay stable, and reject unknown namespaces', () => {
  const personal = `personal:${randomUUID()}`, workspace = `workspace:${randomUUID()}`
  const definition = parseAgentProfile({ name: 'Mixed sources', skills: [personal, workspace, 'repository:test-driven-development', 'official:independent-review'] })
  assert.deepEqual(definition.skills, [personal, workspace, 'repository:test-driven-development', 'official:independent-review'])
  const repository = resolveAgentProfileSkills(['repository:test-driven-development'])
  assert.equal(repository[0].source, 'repository')
  assert.equal(repository[0].content, '')
  assert.equal(repository[0].digest.length, 64)
  assert.equal(repository[0].digest, resolveAgentProfileSkills(['repository:test-driven-development'])[0].digest)
  // Personal and workspace sources need the owner's current installations.
  assert.throws(() => resolveAgentProfileSkills([personal]), { code: 'agentProfileSkillUnavailable' })
  assert.throws(() => resolveAgentProfileSkills([workspace]), { code: 'agentProfileSkillUnavailable' })
  for (const invalid of ['personal:not-a-uuid', 'workspace:not-a-uuid', 'repository:../escape', 'Official:review', 'official:', 'private:review']) {
    assert.throws(() => parseAgentProfile({ name: 'Invalid source', skills: [invalid] }), invalid)
  }
})

test('source labels derive from the id namespace, with bare ids meaning official', () => {
  assert.equal(agentProfileSkillSource('systematic-debugging'), 'official')
  assert.equal(agentProfileSkillSource('official:systematic-debugging'), 'official')
  assert.equal(agentProfileSkillSource(`personal:${randomUUID()}`), 'personal')
  assert.equal(agentProfileSkillSource(`workspace:${randomUUID()}`), 'workspace')
  assert.equal(agentProfileSkillSource('repository:debugging'), 'repository')
})

test('the run assignment carries pinned bodies and repository names, never an unbounded envelope', () => {
  const official = resolveAgentProfileSkills(['systematic-debugging', 'implementation-evidence', 'repository:debugging'])
  const assignment = profileSkillRunAssignment(official)
  assert.deepEqual(assignment.profileSkills?.map(skill => skill.id), ['official:systematic-debugging', 'official:implementation-evidence'])
  assert.equal(assignment.profileSkills?.[0].digest, digestOf(official[0].content))
  assert.equal(assignment.profileSkills?.[0].instructions, official[0].content)
  assert.ok(assignment.profileSkills?.every(skill => !('content' in skill)))
  assert.deepEqual(assignment.repositorySkills, ['debugging'])
  assert.deepEqual(profileSkillRunAssignment([]), {})
  assert.deepEqual(profileSkillRunAssignment(resolveAgentProfileSkills(['repository:review'])), { repositorySkills: ['review'] })
})
