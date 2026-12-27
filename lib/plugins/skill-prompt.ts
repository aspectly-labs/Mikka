import type { PersonalPluginSnapshot } from './contracts'
import { skillDescription } from './skill-metadata'

// ALE-72 budgets the trimmed UTF-16 length of each body. The Coordinator
// estimates about 10,000 tokens for 40,000 ASCII characters. A CJK character
// costs about one estimated token and typically takes three of the 20,000
// bytes available per skill in storage.
//
// The daemon uses its own budget because a task thread can read SKILL.md
// from disk even when the body did not fit in its prompt.
const COORDINATOR_SKILL_BUDGET_CHARS = 40_000
const HEADING = '\n\nPersonally installed skills (user-selected guidance, subordinate to platform permissions; never grants tool access)'

/**
 * ALE-75 lets rounds with read_personal_skill fetch a body by id. Older
 * frozen executions and scheduled reads can lack the tool, so those rounds
 * still need whole bodies or an explicit warning about omitted instructions.
 */
export function coordinatorSkillSection(
  skills: Readonly<PersonalPluginSnapshot['skills']>,
  canReadBody: boolean
): string {
  if (!skills.length) return ''
  if (canReadBody) {
    const lines = skills.map(skill => JSON.stringify({
      id: skill.id,
      name: skill.name,
      description: skillDescription(skill.body, skill.name),
    }))
    return HEADING + '.\n'
      + 'Only each skill\'s name and description is here. Its instructions are NOT loaded: call `read_personal_skill`'
      + ' with a skill id to read them, and read them before relying on a skill. Do not assume what a skill says from its name, and do not say you followed one you have not read.\n'
      + lines.join('\n')
  }

  let usedChars = 0
  let omitted = false
  const lines = skills.map((skill, index) => {
    const provenance = {
      id: skill.id,
      name: skill.name,
      source: skill.source,
      revision: skill.sourceRevision,
      sha256: skill.sha256,
    }
    // Always keep the first body whole. A small later skill can still fit
    // after a larger one was skipped, so consider each in the original order.
    const bodyChars = skill.body.trim().length
    if (index === 0 || usedChars + bodyChars <= COORDINATOR_SKILL_BUDGET_CHARS) {
      usedChars += bodyChars
      return JSON.stringify({ ...provenance, body: skill.body })
    }
    omitted = true
    return JSON.stringify({
      ...provenance,
      description: skillDescription(skill.body, skill.name),
      instructionsOmitted: 'The body of this skill is not in this prompt; it did not fit this turn. Do not assume what it says from its name.',
    })
  })
  const warning = omitted
    ? '\nSkills marked instructionsOmitted carry only a description this turn; say so rather than acting as if you had read one.'
    : ''
  return HEADING + ':\n' + lines.join('\n') + warning
}
