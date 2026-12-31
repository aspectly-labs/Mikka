import { splitChatFiles, type ChatFile } from '@mikka/protocol/chat-attachments'
import type { RunAssignment } from '@mikka/protocol/device'

/** Match only the user blocks materialized by the daemon. File syntax in a
 * plan, an observation or a quoted reply grants no access to the file. */
export function referencesRunFile(
  file: Pick<ChatFile, 'id' | 'name'>,
  input: Pick<RunAssignment, 'prompt' | 'inputContext' | 'followUpContext'>,
  messages: readonly string[],
) {
  const matches = (text: string) => splitChatFiles(text).files.some(ref => ref.id === file.id.toLowerCase() && ref.name === file.name)
  if (matches(input.prompt) || messages.some(matches)) return true
  return [...(input.inputContext ?? []), ...(input.followUpContext ?? [])].some(block =>
    (block.kind === 'request' || block.kind === 'message' || block.kind === 'task') && matches(block.text))
}
