// The model credential a run is given at start: the Mikka model gateway's
// explicit base URL, protocol and run-scoped token. It reaches the
// CLI only through its environment, never a file or an argument.
//
// - Claude Code takes `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL`.
// - Codex takes OpenAI-compatible endpoints as a custom model provider in
//   its run config (`-c model_providers.mikka...`), reading the key from
//   the env var it names.
import type { RunAssignment } from "@mikka/protocol"
import { runModelCredentialSchema, type RunModelCredential } from "@mikka/protocol/device"

// Both paid keys and subscriptions can use the same gateway URL. The claim
// supplies the binding. A CLI with no supplied key retains its own login.
export type ModelAccess = Pick<RunAssignment, "modelCredential" | "subscriptionBinding">
export function credentialSource(access: ModelAccess) {
  return access.subscriptionBinding || !access.modelCredential ? "subscription" : "api_key"
}

const KEY_ENV = "MIKKA_MODEL_API_KEY"
function checked(credential: RunModelCredential) {
  if (credential.kind !== "provider") throw new Error("Run credential unavailable")
  if (!runModelCredentialSchema.safeParse(credential).success) throw new Error("Run credential unavailable")
  return credential
}

/** The gateway's host, which the run's network policy must allow. */
export function credentialDomain(credential: RunModelCredential | undefined): string | undefined {
  return credential?.kind === "provider" ? new URL(credential.baseUrl).hostname : undefined
}

export function claudeCredentialEnv(credential: RunModelCredential | undefined): Record<string, string> {
  if (!credential) return {}
  const value = checked(credential)
  if (value.protocol !== "anthropic") throw new Error("Claude Code takes Anthropic-compatible providers only")
  return {
    ANTHROPIC_API_KEY: value.key,
    ANTHROPIC_BASE_URL: value.baseUrl,
  }
}

/** `-c` overrides plus the env holding the key, for a Codex run. */
export function codexCredential(credential: RunModelCredential | undefined): { args: string[]; env: Record<string, string> } {
  if (!credential) return { args: [], env: {} }
  const value = checked(credential)
  if (value.protocol !== "openai") throw new Error("Codex takes OpenAI-compatible providers only")
  return {
    args: [
      "-c", 'model_provider="mikka"',
      "-c", 'model_providers.mikka.name="Mikka"',
      "-c", `model_providers.mikka.base_url=${JSON.stringify(value.baseUrl)}`,
      "-c", `model_providers.mikka.env_key="${KEY_ENV}"`,
      "-c", 'model_providers.mikka.wire_api="responses"',
    ],
    env: { [KEY_ENV]: value.key },
  }
}
