import { splitCitations } from './coordinator/citation-parts'

export type ThreadReference = {
  kind: 'task' | 'thread' | 'pr' | 'bot' | 'device' | 'subagent' | 'plugin' | 'slack_channel'
  id: string
  title: string
  conversationKind?: 'chat'
  detail?: string
}
const pullRequest = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/

/** Strip machine-only context wrappers prepended/appended for the agent so human bubbles display only the user's text. */
export function stripMachineContextBlocks(text: string): string {
  return text
    .replace(/^(?:<(?:mentions|references)>\n[\s\S]*?\n<\/(?:mentions|references)>\n\n)+/, '')
    .replace(/\n\n\[Mikka skill request: [^\]]+\]$/, '')
}

/** A person's other words, UUIDs, and Markdown stay literal. */
export function personReferenceParts(text: string) {
  return splitCitations(stripMachineContextBlocks(text), true).map(part => {
    if (part.type === 'chat' || part.type === 'bot') return { kind: part.type, id: part.id }
    if (part.type === 'citation' && part.kind) return { kind: part.kind === 'issue' ? 'task' as const : 'thread' as const, id: part.id }
    if (part.type === 'link' && pullRequest.test(part.url)) return { kind: 'pr' as const, id: part.url }
    return { kind: 'text' as const, text: part.type === 'text' ? part.text : 'raw' in part ? part.raw : '' }
  })
}
