// Subscription failure categories can cross the daemon boundary. Native prose cannot.
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"

const ASSISTANT_ERRORS = new Set([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required",
  "billing_error", "rate_limit", "overloaded", "invalid_request", "model_not_found", "server_error",
  "unknown", "max_output_tokens", "cloud_credential_error",
])

/** The CLI's own terminal reasons that say more than "the API failed". */
const TERMINAL_REASONS = new Set([
  "blocking_limit", "rapid_refill_breaker", "prompt_too_long", "image_error", "model_error",
  "malformed_tool_use_exhausted", "aborted_streaming", "aborted_tools", "stop_hook_prevented",
  "hook_stopped", "max_turns", "budget_exhausted", "structured_output_retry_exhausted",
  "tool_deferred_unavailable", "turn_setup_failed",
])

const SUBTYPES: Record<string, string> = {
  error_max_turns: "max_turns",
  error_max_budget_usd: "budget_exhausted",
  error_during_execution: "execution_error",
  error_max_structured_output_retries: "structured_output_retry_exhausted",
}

/** The CLI exited (or the SDK stream broke) before the turn's result. */
export const CLI_EXITED_EARLY = "cli_exited_early"

/**
 * A failed result's class: the CLI's specific terminal reason, else the API
 * error the turn's assistant message carried, else the result subtype.
 */
export function subscriptionFailureCategory(
  result: SDKResultMessage,
  assistantError: unknown,
  status?: number,
): string {
  const terminal = "terminal_reason" in result ? result.terminal_reason : undefined
  if (typeof terminal === "string" && TERMINAL_REASONS.has(terminal)) return terminal
  if (typeof assistantError === "string")
    return `api_error:${ASSISTANT_ERRORS.has(assistantError) ? assistantError : "unknown"}`
  if (result.subtype !== "success") return Object.hasOwn(SUBTYPES, result.subtype) ? SUBTYPES[result.subtype] : "unknown"
  return status ? `api_error:http_${status}` : "api_error"
}
