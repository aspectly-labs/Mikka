import { isCloudEdition } from '../edition'

// #438: the BYO flag and E2BKeyError, with no store/workspace-access imports, so runtime.ts and
// e2b-runtime.ts can be imported on the hot paths (routes, workers) without loading the settings store.
import { runtimeEnv } from '@/lib/env/server'

export type E2BKeyErrorCode = 'e2b_key_missing' | 'e2b_key_invalid' | 'e2b_limit_reached' | 'e2b_template_unavailable' | 'e2b_unavailable'
/** Thrown at dispatch / sandbox creation; the client shows a prompt per code. */
export class E2BKeyError extends Error {
  constructor(readonly code: E2BKeyErrorCode, readonly detail?: string) { super(code); this.name = 'E2BKeyError' }
}

/** Personal E2B credentials are a self-hosted setting. */
export const byoE2BKeyEnabled = (env: Readonly<Record<string, string | undefined>> = runtimeEnv()) => !isCloudEdition(env)

/** Official Cloud hides personal-key error codes behind generic service unavailability. */
export const publicE2BErrorCode = (code: E2BKeyErrorCode, env: Readonly<Record<string, string | undefined>> = runtimeEnv()): E2BKeyErrorCode =>
  !byoE2BKeyEnabled(env) && (code === 'e2b_key_missing' || code === 'e2b_key_invalid') ? 'e2b_unavailable' : code

/** Storage cannot create secrets without this deployment encryption key. */
export const workspaceSecretsConfigured = (env: Readonly<Record<string, string | undefined>> = runtimeEnv()) => Boolean(env.WORKSPACE_SECRETS_KEY?.trim())
