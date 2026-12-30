import { z } from 'zod'
import type { FactoryNeedsYou, FactoryPublicStage } from './factory/public-flow'
import { pullRequestSchema } from './issue-metadata'
import type { UserWorkStatus } from './user-work-status'
import type { WorkAttentionKind } from './work-attention'

export const archiveIdleDays = [0, 3, 7, 14, 30, 90] as const

// Released clients send only the UUID. New clients retain the object's kind.
export const conversationTargetInput = z.union([z.uuid(), z.strictObject({ kind: z.enum(['run', 'chat']), id: z.uuid() })])
export type ConversationTarget = z.infer<typeof conversationTargetInput>

export const directoryInput = z.strictObject({
  search: z.string().trim().max(120).default(''),
  /** Current work across a directory that spans several pages. */
  activity: z.literal(true).optional(),
  state: z.enum(['all', 'working', 'waiting', 'idle', 'failed']).default('all'),
  archived: z.union([z.boolean(), z.literal('any')]).default(false),
  pullState: z.enum(['all', 'linked', 'open', 'draft', 'merged', 'closed']).default('all'),
  botId: z.uuid().optional(),
  /** Threads of tasks in this workspace project (workspace_project_tasks). */
  projectId: z.uuid().optional(),
  /** Threads with a pull request opened at or after this instant. */
  since: z.iso.datetime({ offset: true }).optional(),
  /** 查看运行: only the threads of tasks this automation's runs made. */
  automationId: z.uuid().optional(),
  cursor: z.object({ pinned: z.boolean(), at: z.iso.datetime({ precision: 6 }), id: z.uuid(), kind: z.enum(['run', 'chat']).optional() }).optional(),
})
export type DirectoryInput = z.input<typeof directoryInput>
export type DirectoryState = Exclude<z.output<typeof directoryInput>['state'], 'all'>

export type DirectoryTaskLink = { id: string; identifier: string | null; title: string }

/** A delivered pull request as the directory lists it: the task's record plus who opened it, when, and from which branch. */
export const directoryPullSchema = pullRequestSchema.extend({
  head: z.string().max(1024).optional(),
  headSha: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  author: z.string().max(100).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
})
export type DirectoryPull = z.infer<typeof directoryPullSchema>

export interface ConversationDirectoryPage {
  items: {
    pulls: DirectoryPull[]; taskTitle: string | null; kind: 'run' | 'chat'; id: string; issueId: string | null; identifier: string | null; title: string
    /** Persisted identity when available. id remains the legacy cursor and organization key. */
    threadId?: string
    botId?: string | null
    linkedTasks?: DirectoryTaskLink[]
    state: DirectoryState; workStatus: UserWorkStatus; attentionKind: WorkAttentionKind | null
    needsYouKind?: FactoryNeedsYou['kind'] | null; factoryStage?: FactoryPublicStage | null
    at: string; pinned: boolean; unread?: boolean
    folder?: string | null; tags?: string[]
  }[]
  cursor: NonNullable<DirectoryInput['cursor']> | null
}
