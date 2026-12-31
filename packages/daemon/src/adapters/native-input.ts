import type { RunAssignment, RunInputBlock } from '@mikka/protocol'
import {
  isBlockedClaudeCommand,
  normalizeCommandName,
  parseLeadingSlashCommand,
  resolveSkillMentionsForHarness,
} from '@mikka/protocol/slash-commands'
import { userTexts } from '../agents/run-input'
import type { UserInput } from './codex-protocol'

export function codexInput(text: string, context?: readonly RunInputBlock[]): UserInput[] {
  return userTexts(text, context).map(text => ({ type: 'text', text, text_elements: [] }))
}

/** Only an explicit host directive may reach Claude as a raw command.
 * Earlier context blocks are never interpreted as commands or mentions. */
export function claudeInput(text: string, control: RunAssignment['followUpControl'], options: {
  first: boolean
  terminalSlashCommands: readonly string[]
  skills: readonly string[]
}) {
  if (control?.kind === 'client_composed') return { text, literal: true }
  if (control?.kind === 'compact') {
    const instructions = control.instructions?.trim()
    return { text: instructions ? `/compact ${instructions}` : '/compact', literal: false }
  }
  const command = control?.kind === 'slash' ? control : !options.first && parseLeadingSlashCommand(text)
  if (command) {
    const blocked = isBlockedClaudeCommand(command.name, options.terminalSlashCommands)
    if (blocked.blocked) return blocked
    if (control?.kind !== 'slash') return { text, literal: true }
    const args = control.args?.trim()
    return { text: `/${normalizeCommandName(control.name)}${args ? ` ${args}` : ''}`, literal: false }
  }
  const resolved = resolveSkillMentionsForHarness('claude_code', text, options.skills).text
  return { text: resolved, literal: options.first && parseLeadingSlashCommand(resolved) !== null }
}
