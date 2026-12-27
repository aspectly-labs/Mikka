// Workflow steps still accept the runtime selection recorded with a turn.
export type CoordinatorRuntime =
  | { harness: "ai_sdk" }
  | { harness: "claude_code" | "codex"; deviceId: string; model?: string | undefined }
