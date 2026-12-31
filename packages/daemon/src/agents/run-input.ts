import type { RunAssignment, RunInputBlock } from '@mikka/protocol'
import type { StartOptions } from '../adapters/types'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { materializeChatFiles, type ChatFileSource } from './chat-files'

/** Preserve each source as one user block before the message for this turn. */
export function userTexts(prompt: string, context?: readonly RunInputBlock[]) {
  const blocks = context?.map(block => block.text) ?? []
  blocks.push(prompt)
  return blocks
}

/** Suppress provider echoes of every block, including a resume-only delta. */
export function sensitiveRunInput(assignment?: RunAssignment) {
  if (!assignment) return []
  const texts = userTexts(assignment.prompt, assignment.inputContext)
  if (assignment.followUp) texts.push(...userTexts(assignment.followUp, assignment.followUpContext))
  return texts
}

export async function materializeRunInput(
  assignment: Pick<RunAssignment, 'prompt' | 'followUp' | 'inputContext' | 'followUpContext'>,
  source: ChatFileSource | undefined,
  instructions: (string | undefined)[],
  continuation?: Pick<NonNullable<StartOptions['continueSession']>, 'sessionId' | 'runId' | 'followUpControl'>,
): Promise<Pick<StartOptions, 'prompt' | 'inputContext' | 'continueSession'>> {
  const text = continuation ? assignment.followUp : assignment.prompt
  if (!text && continuation) throw new Error('The current turn is missing from the native continuation')
  const blocks = (continuation ? assignment.followUpContext : assignment.inputContext) ?? []
  // Only user content may introduce downloads. Include each file once even
  // when several blocks reference it. Never download the previous turns.
  const messages = blocks.map(block => block.kind === 'request' || block.kind === 'message' || block.kind === 'task'
    ? splitChatFiles(block.text) : { text: block.text, files: [] })
  const [prompt, ...parts] = await materializeChatFiles([splitChatFiles(text!), ...messages], source)
  const inputContext = blocks.map((block, i) => ({ ...block, text: parts[i]! }))
  if (continuation) return { prompt, continueSession: {
    ...continuation, message: prompt!, ...(inputContext.length ? { inputContext } : {}),
  } }
  for (const instruction of instructions) if (instruction) inputContext.push({ kind: 'instructions', text: instruction })
  return { prompt, ...(inputContext.length ? { inputContext } : {}) }
}
