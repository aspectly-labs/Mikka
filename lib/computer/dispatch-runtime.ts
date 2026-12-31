import 'server-only'
import type { Pool } from 'pg'
import { ensureBotCloudRuntime } from './auto-runtime'
import { runCredentialSource } from '@/lib/run-credential-source'
import { nativeRunBinding } from './native-run-binding'
import type { RunModel } from './run-model'
import { computerPermission } from './permission'
import { ComputerError } from './store'

type Actor = { userId: string; workspaceId: string }
type CloudSelection = Pick<RunModel, 'subscriptionBindingId' | 'apiKeyId' | 'modelDispatch'> & { agentId: string }

/** Check the selected account before registration and again inside the queue transaction. */
export async function cloudRunCredentials(query: Pick<Pool, 'query'>, actor: Actor, input: CloudSelection,
  harness: string, model: string) {
  if (input.modelDispatch?.entry?.source.kind === 'local_cli') throw new ComputerError(409, 'Bot subscription unavailable')
  const binding = input.apiKeyId ? null
    : await nativeRunBinding(query, actor.userId, input.agentId, harness, actor.workspaceId, input.subscriptionBindingId)
  if (input.subscriptionBindingId && (!binding || binding.id !== input.subscriptionBindingId || model !== binding.modelId)) throw new ComputerError(409, 'Bot subscription unavailable')
  const { subscription, apiKey, credits } = await runCredentialSource(query, { ownerId: actor.userId, workspaceId: actor.workspaceId, harness, model,
    keyId: input.apiKeyId, selection: input, subscription: binding })
  // A key selected before runtime preparation can be withdrawn during registration.
  if (input.apiKeyId && apiKey?.keyId !== input.apiKeyId) throw new ComputerError(409, 'Bot subscription unavailable')
  if (!subscription && !apiKey && !credits) throw new ComputerError(409, 'Bot subscription unavailable')
  // The hosted runner starts a subscription run only on that subscription's own model: a different one is refused here, not at startup.
  if (subscription && subscription.modelId !== model) throw new ComputerError(409, 'Bot subscription unavailable')
  return { subscription, apiKey, credits }
}

/** The caller has authorized the Bot, workspace, issue and optional suggestion.
 * Check the selected credential and desktop policy before registration.
 * The queue rechecks admission under lock. */
export async function prepareBotCloudTaskRuntime(pool: Pool, actor: Actor, input: CloudSelection & {
  botId: string; harness: 'codex' | 'claude_code'; model: string; repo?: string
}) {
  if (!input.repo) {
    const policy = (await pool.query('SELECT permission FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]
    if (computerPermission(policy?.permission) !== 'allow') throw new ComputerError(409, 'Bot computer task is unavailable')
  }
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!model || model === 'auto' || (input.subscriptionBindingId && input.apiKeyId)) throw new ComputerError(409, 'Bot subscription unavailable')
  const { agentId, subscriptionBindingId, apiKeyId, modelDispatch } = input
  const { apiKey } = await cloudRunCredentials(pool, actor, { agentId, subscriptionBindingId, apiKeyId, modelDispatch }, input.harness, model)
  if (apiKey && apiKey.model !== model) throw new ComputerError(409, 'Bot subscription unavailable')
  // A replacement computer can move the selected Agent and its repository together.
  const runtime = await ensureBotCloudRuntime(pool, actor, input.botId, { harness: input.harness })
  return runtime?.agentId === agentId ? runtime : null
}
