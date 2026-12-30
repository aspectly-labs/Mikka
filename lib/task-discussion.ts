export interface ThreadMessage {
  id: string
  author: string
  authorUserId?: string
  /** Identifies a specific comment when multiple Factory stages share the same thread. */
  replyToMessageId?: string
  body: string
  at: string
  /** Last edit to the body or files of a saved comment. */
  editedAt?: string
  /** A deleted message keeps its place (empty body, no files) while its thread has replies. */
  deletedAt?: string
  deletedBy?: string
  /** Inline task files the message shows. */
  attachments?: { id: string; name: string; size: number; mediaType: string | null }[]
}

export interface ThreadRecord {
  id: string
  author: string
  createdAt: string
  resolved: boolean
  messages: ThreadMessage[]
}
