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

// Files (f) follow a delegated turn to its worker thread (r), never the entire parent history.
export const foremanFileForRunSql = `(f."workspaceId"=r."workspaceId" AND (
  f."foremanThreadId"=r.thread_id OR EXISTS (
    SELECT 1 FROM factory_thread_turns parent JOIN factory_thread_turns child
      ON child.worker_run_id=parent.worker_run_id AND child.message=parent.message
    WHERE parent.thread_id=f."foremanThreadId" AND child.thread_id=r.thread_id
      AND parent.owner_id=r."userId" AND child.owner_id=parent.owner_id
      AND parent.workspace_id=r."workspaceId" AND child.workspace_id=parent.workspace_id
      AND parent.bot_id=r."botId" AND child.bot_id=parent.bot_id
      AND strpos(lower(parent.message), '[mikka-file:' || f.id::text || ':')>0
)))`
