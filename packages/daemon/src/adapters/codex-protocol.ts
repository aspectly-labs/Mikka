// The part of the `codex app-server` protocol the Codex adapter uses. Copied
// from `codex app-server generate-ts` (codex-cli 0.162.1, `v2/`), trimmed to
// the fields read here; regenerate with `bun run codex:types` and compare
// when bumping the CLI. Transport: newline-delimited JSON-RPC 2.0 on stdio
// (no Content-Length headers).

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"
export type AskForApproval = "untrusted" | "on-request" | "never"

/** Experimental official app-server host-managed auth. Private runner RPC only. */
export interface ChatGPTAuthTokens {
  accessToken: string
  chatgptAccountId: string
  chatgptPlanType?: string
}

export type UserInput = {
  type: "text"
  text: string
  text_elements: unknown[]
}

export interface ThreadStartParams {
  /** Experimental host tools (app-server `dynamicTools`). */
  dynamicTools?: { type: 'function'; name: string; description: string; inputSchema: Record<string, unknown> }[]
  cwd?: string | null
  approvalPolicy?: AskForApproval | null
  sandbox?: SandboxMode | null
  model?: string | null
  /** Codex app-server service tier ('fast' | 'ultrafast'), passed only when verified supported by the server. */
  serviceTier?: 'fast' | 'ultrafast' | null
  developerInstructions?: string | null
}

// Official 0.163.0 resumes its persisted catalogue; it does not accept
// dynamicTools. Sending that unknown field silently leaves the old tools.
export interface ThreadResumeParams extends Omit<ThreadStartParams, 'dynamicTools'> {
  threadId: string
}

export interface ThreadResponse {
  thread: { id: string; path?: string | null }
  model?: string
  collaborationMode?: { mode: 'plan' | 'default' }
}

export interface TurnStartParams {
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  serviceTier?: 'fast' | 'ultrafast'
  threadId: string
  input: UserInput[]
  sandboxPolicy?: { type: 'readOnly'; networkAccess: boolean }
  collaborationMode?: {
    mode: 'plan' | 'default'
    settings: { model: string; reasoning_effort: TurnStartParams['effort'] | null; developer_instructions: string | null }
  }
}

export interface TurnSteerParams {
  threadId: string
  input: UserInput[]
  expectedTurnId: string
}

export interface TurnInterruptParams {
  threadId: string
  turnId: string
}

export type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress"

export interface Turn {
  id: string
  status: TurnStatus
  error: TurnError | null
}

/** `codexErrorInfo` tells a usage limit or HTTP failure apart (e.g. "usageLimitExceeded"). */
export interface TurnError { message: string; codexErrorInfo?: unknown }

export type PatchChangeKind =
  | { type: "add" }
  | { type: "delete" }
  | { type: "update"; move_path: string | null }

export interface ThreadCompactStartParams {
  threadId: string
}

export type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string | null }
  | { type: "custom"; instructions: string }

export interface ReviewStartParams {
  threadId: string
  target: ReviewTarget
  delivery?: "inline" | "detached"
}

export interface SkillsListParams {
  cwds?: string[]
  forceReload?: boolean
}

export interface SkillsListEntry {
  name: string
  description?: string
  shortDescription?: string | null
  enabled?: boolean
}

export interface SkillsListResponse {
  data?: { cwd?: string; skills?: SkillsListEntry[] }[]
  skills?: SkillsListEntry[]
}

export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string }
  | { type: "plan"; id: string; text: string }
  | { type: "reasoning"; id: string; summary: string[] }
  | { type: "contextCompaction"; id: string }
  | { type: "enteredReviewMode"; id: string; review?: string }
  | { type: "exitedReviewMode"; id: string; review?: string }
  | {
      type: "commandExecution"
      id: string
      command: string
      aggregatedOutput: string | null
      exitCode: number | null
    }
  | {
      type: "fileChange"
      id: string
      changes: { path: string; kind: PatchChangeKind }[]
      status: string
    }
  | {
      type: "mcpToolCall"
      id: string
      server: string
      tool: string
      arguments: unknown
      status: "inProgress" | "completed" | "failed"
      result: { content: unknown[] } | null
      error: { message: string } | null
    }
  | { type: string; id: string }

export interface ItemNotification {
  item: ThreadItem
  threadId: string
  turnId: string
}

export interface DeltaNotification {
  threadId: string
  turnId: string
  itemId: string
  delta: string
}

export interface TurnNotification {
  threadId: string
  turn: Turn
}

/** `turn/plan/updated`: the whole plan each time the agent writes it (its `update_plan` tool). */
export interface TurnPlanUpdatedNotification {
  threadId: string
  turnId: string
  explanation: string | null
  plan: { step: string; status: "pending" | "inProgress" | "completed" }[]
}

export interface ErrorNotification {
  error: TurnError
  willRetry: boolean
  threadId: string
  turnId: string
}

export interface TokenUsageNotification {
  threadId: string
  tokenUsage: {
    total: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number }
    last?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number }
  }
}

/** `account/rateLimits/updated`: the ChatGPT plan's windows, with their resets in Unix seconds. */
export interface RateLimitsNotification {
  rateLimits: { primary?: { usedPercent?: number; resetsAt?: number | null } | null; secondary?: { usedPercent?: number; resetsAt?: number | null } | null }
}

