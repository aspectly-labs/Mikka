import type { ThreadMessage } from '@/lib/task-discussion'

/** A deleted message: no body and no files, kept so the thread's replies keep their place. */
export const isDeletedMessage = (message: Pick<ThreadMessage, 'deletedAt'>) => typeof message.deletedAt === 'string'

/** An inline file atom in a saved task description has no child content.
 * { type: 'taskFile', attrs: { id, name, size, mediaType } } uses the inline upload
 * response (omit placement). Resolve bytes against the current task at display time. */
export const TASK_FILE_NODE = 'taskFile'
