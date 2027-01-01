import { splitChatFiles, type ChatFile } from '@mikka/protocol/chat-attachments'
import type { RunAssignment } from '@mikka/protocol/device'

export function referencesChatFile(file: Pick<ChatFile, 'id' | 'name'>, text: string) {
  return splitChatFiles(text).files.some(ref => ref.id === file.id.toLowerCase() && ref.name === file.name)
}

/** Match only the user blocks materialized by the daemon. File syntax in a
 * plan, an observation or a quoted reply grants no access to the file. */
export function referencesRunFile(
  file: Pick<ChatFile, 'id' | 'name'>,
  input: Pick<RunAssignment, 'prompt' | 'inputContext' | 'followUpContext'>,
  messages: readonly string[],
) {
  const matches = (text: string) => referencesChatFile(file, text)
  if (matches(input.prompt) || messages.some(matches)) return true
  return [...(input.inputContext ?? []), ...(input.followUpContext ?? [])].some(block =>
    (block.kind === 'request' || block.kind === 'message' || block.kind === 'task') && matches(block.text))
}

// The run's own thread needs no delegation. For each parent, check the actual
// messages with the protocol parser before issuing a download URL or bytes.
export const foremanThreadsSql = `LATERAL (
  SELECT r.thread_id, NULL::text[] AS messages
  UNION ALL
  SELECT parent.thread_id, array_agg(parent.message)
  FROM factory_thread_turns parent JOIN factory_thread_turns child
    ON child.worker_run_id=parent.worker_run_id AND child.message=parent.message
  WHERE child.thread_id=r.thread_id AND parent.thread_id<>child.thread_id
    AND parent.owner_id=r."userId" AND child.owner_id=parent.owner_id
    AND parent.workspace_id=r."workspaceId" AND child.workspace_id=parent.workspace_id
    AND parent.bot_id=r."botId" AND child.bot_id=parent.bot_id
  GROUP BY parent.thread_id
) foreman`
