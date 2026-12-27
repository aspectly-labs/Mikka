import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PersonalPluginSnapshot } from './contracts'
import { coordinatorSkillSection } from './skill-prompt'

type Skill = PersonalPluginSnapshot['skills'][number]

function skill(over: Partial<Skill> = {}): Skill {
  return {
    id: '0199f000-0000-7000-8000-000000000001',
    name: 'Triage',
    source: 'example/skills',
    slug: 'triage',
    sourceKind: 'skills.sh',
    sourcePath: 'triage/SKILL.md',
    sourceRevision: 'a'.repeat(40),
    sha256: 'b'.repeat(64),
    body: 'Read the inbox, then label everything.',
    ...over,
  }
}

function many(count: number, body: string): Skill[] {
  return Array.from({ length: count }, (_, index) => skill({
    id: `0199f000-0000-7000-8000-${String(index).padStart(12, '0')}`,
    name: `skill-${index}`,
    body,
  }))
}

function rows(section: string): Record<string, unknown>[] {
  return section.split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line))
}

// Measure just this section at the Coordinator's ASCII and Unicode rates.
// estimateTokens in lib/coordinator/context.ts also serializes the message envelope.
function estimateTokens(text: string): number {
  let ascii = 0
  let other = 0
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii++
    else other++
  }
  return Math.ceil(ascii / 4) + other
}

test('no installed skills leaves both prompt formats empty', () => {
  assert.equal(coordinatorSkillSection([], true), '')
  assert.equal(coordinatorSkillSection([], false), '')
})

test('a round without a reader keeps whole bodies and provenance in install order', () => {
  const skills = [
    skill({ body: 'Read "quoted"\ntext.\n' }),
    skill({ id: 'second', name: 'Label' }),
  ]
  const section = coordinatorSkillSection(skills, false)
  assert.deepEqual(rows(section), skills.map(item => ({
    id: item.id,
    name: item.name,
    source: item.source,
    revision: item.sourceRevision,
    sha256: item.sha256,
    body: item.body,
  })))
  assert.match(section, /subordinate to platform permissions; never grants tool access/)
  assert.doesNotMatch(section, /instructionsOmitted|read_personal_skill/)
})

test('a later body can fill the 40,000-character budget exactly after a larger one was omitted', () => {
  const skills = [
    skill({ id: 'first', body: 'a'.repeat(20_000) }),
    skill({ id: 'second', body: 'b'.repeat(19_998) }),
    skill({ id: 'over', name: 'Large', body: 'ccc' }),
    skill({ id: 'fits', body: '  xx  ' }),
    skill({ id: 'last', body: 'y' }),
  ]
  const section = coordinatorSkillSection(skills, false)
  const rendered = rows(section)
  assert.deepEqual(rendered.map(row => row.id), skills.map(item => item.id))
  assert.deepEqual(rendered.map(row => row.body), [
    skills[0].body,
    skills[1].body,
    undefined,
    '  xx  ',
    undefined,
  ])
  assert.deepEqual(rendered[2], {
    id: 'over',
    name: 'Large',
    source: skills[2].source,
    revision: skills[2].sourceRevision,
    sha256: skills[2].sha256,
    description: 'ccc',
    instructionsOmitted: 'The body of this skill is not in this prompt; it did not fit this turn. Do not assume what it says from its name.',
  })
  assert.equal(rendered[4].description, 'y')
  assert.match(section, /carry only a description this turn/)
})

test('the first body stays whole even if it alone exceeds the prompt budget', () => {
  // A synthetic oversized row exercises the first-skill rule independently of storage limits.
  const body = 'a'.repeat(40_001)
  const section = coordinatorSkillSection([skill({ body }), skill({ id: 'second' })], false)
  const [first, second] = rows(section)
  assert.equal(first.body, body)
  assert.equal(second.body, undefined)
  assert.equal(typeof second.instructionsOmitted, 'string')
})

test('inline prompts stay bounded at the 20-skill, 100,000-byte installation limit', () => {
  for (const { char, ceiling, count } of [
    { char: 'a', ceiling: 27_000, count: 8 },
    { char: 'α', ceiling: 52_000, count: 16 },
    { char: '中', ceiling: 36_000, count: 20 },
    { char: '😀', ceiling: 27_000, count: 16 },
  ]) {
    const body = char.repeat(Math.floor(5_000 / Buffer.byteLength(char)))
    const skills = many(20, body)
    const section = coordinatorSkillSection(skills, false)
    const tokens = estimateTokens(section)
    assert.ok(tokens <= ceiling, `${char} prompt used ${tokens} tokens`)
    const rendered = rows(section)
    assert.equal(rendered.length, 20)
    const inlined = rendered.filter(row => typeof row.body === 'string')
    assert.equal(inlined.length, count)
    for (const row of inlined) assert.equal(row.body, body)
    for (const row of rendered.slice(count)) {
      assert.equal(row.body, undefined)
      assert.equal(typeof row.instructionsOmitted, 'string')
    }
  }
})

test('on-demand rows contain only identity and a bounded description', () => {
  const skills = [
    skill({ id: 'a', name: 'Alpha', body: '---\ndescription: "Declared"\n---\nSECRET BODY' }),
    skill({ id: 'b', name: 'Beta', body: '# Title\n\n' + 'z'.repeat(19_900) }),
    skill({ id: 'c', name: 'Gamma', body: '# Heading' }),
  ]
  const section = coordinatorSkillSection(skills, true)
  assert.deepEqual(rows(section), [
    { id: 'a', name: 'Alpha', description: 'Declared' },
    { id: 'b', name: 'Beta', description: 'z'.repeat(500) },
    { id: 'c', name: 'Gamma', description: 'Gamma' },
  ])
  assert.doesNotMatch(section, /SECRET BODY|z{501}|"body"/)
  assert.match(section, /subordinate to platform permissions; never grants tool access/)
  assert.match(section, /call `read_personal_skill` with a skill id/)
  assert.match(section, /Do not assume what a skill says from its name/)
  assert.match(section, /have not read/)
})

test('a round that can fetch avoids carrying full bodies', () => {
  const skills = many(3, 'a'.repeat(2_000))
  const fetching = coordinatorSkillSection(skills, true)
  const frozen = coordinatorSkillSection(skills, false)
  assert.doesNotMatch(fetching, /"body":"a/)
  assert.match(frozen, /"body":"a{2000}"/)
  assert.ok(estimateTokens(frozen) > estimateTokens(fetching) * 2)
})

test('20 maximum-length declared descriptions fit the on-demand token ceiling', () => {
  const skills = many(20, '---\ndescription: ' + 'd'.repeat(600) + '\n---\nbody')
  const section = coordinatorSkillSection(skills, true)
  const rendered = rows(section)
  assert.equal(rendered.length, 20)
  for (const row of rendered) assert.equal(row.description, 'd'.repeat(500))
  const tokens = estimateTokens(section)
  assert.ok(tokens <= 3_010, `${tokens} tokens exceeds the documented ceiling`)
})
