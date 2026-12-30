import { isDeepStrictEqual } from 'node:util'
import type { WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { entryKey } from '@/lib/model-order-plan'

type NativeDefinition = Partial<Pick<WorkerDefinitionSnapshot, 'harness' | 'model' | 'agentProfile' | 'modelSource' | 'modelDispatch' | 'pinnedDeviceId' | 'subscription' | 'apiKey' | 'credits'>> | null | undefined

/* Only the explicitly selected CLI on a pinned device can run without a
 * managed credential. Missing credentials never imply local login. */
export function hasNativeExecutionAccount(definition: NativeDefinition): boolean {
  if (!definition) return false
  const { apiKey, subscription, credits } = definition
  const entry = definition.modelDispatch?.entry, target = definition.agentProfile?.targetEntry
  if (definition.modelSource === 'local_cli' || entry?.source.kind === 'local_cli' || target?.source.kind === 'local_cli')
    return definition.modelSource === 'local_cli' && !!definition.pinnedDeviceId && !apiKey && !subscription && !credits &&
      definition.modelDispatch?.location === 'local' && definition.modelDispatch.mode === 'picked' &&
      entry?.source.kind === 'local_cli' && !!entry.id && entry.harness === definition.harness &&
      entry.model === definition.model && !!entry.model && entry.model !== 'auto' && isDeepStrictEqual(entry, target)
  if ([apiKey, subscription, credits].filter(Boolean).length !== 1) return false
  const account = apiKey?.keyId ?? subscription?.bindingId ?? credits?.model
  return typeof account === 'string' && account.trim().length > 0
}

/** A claim must retain its exact model source through credential preparation.
 * Credits and an unbound local CLI can share the same billing identity. */
export function hasClaimExecutionAccount(current: NativeDefinition, prepared?: NativeDefinition): boolean {
  const harness = prepared?.harness ?? current?.harness
  if (harness !== 'codex' && harness !== 'claude_code') return true
  if (current?.harness !== harness || !hasNativeExecutionAccount(current)) return false
  if (prepared && (current.modelSource === 'local_cli' || prepared.modelSource === 'local_cli'))
    return hasNativeExecutionAccount(prepared) && current.modelSource === prepared.modelSource &&
      current.pinnedDeviceId === prepared.pinnedDeviceId && isDeepStrictEqual(current.modelDispatch, prepared.modelDispatch)
  return !prepared || (current.model === prepared.model &&
    isDeepStrictEqual(current.apiKey, prepared.apiKey) && isDeepStrictEqual(current.credits, prepared.credits) &&
    isDeepStrictEqual(current.subscription, prepared.subscription))
}

/** A new run can retain files and ancestry while starting a new native session.
 * A frozen role or provider change must never inherit the old native SID. */
export function profileNativeSessionMatches(source: NativeDefinition, target: NativeDefinition): boolean {
  if (!source?.harness || source.harness !== target?.harness ||
      ((source.harness === 'codex' || source.harness === 'claude_code') &&
        (!hasNativeExecutionAccount(source) || !hasNativeExecutionAccount(target))) ||
      source.subscription?.bindingId !== target.subscription?.bindingId ||
      source.apiKey?.keyId !== target.apiKey?.keyId || Boolean(source.credits) !== Boolean(target.credits)) return false
  const before = source.agentProfile, after = target.agentProfile
  if (source.modelSource === 'local_cli' && (source.pinnedDeviceId !== target.pinnedDeviceId ||
      before?.targetEntry?.id !== after?.targetEntry?.id)) return false
  if (!before?.scope?.ownerId || !before.scope.workspaceId || !before.targetEntry || !after?.targetEntry || before.targetEntry.harness !== source.harness ||
      before.targetEntry.model !== source.model || !isDeepStrictEqual(before.scope, after.scope)) return false
  return before.profileId === after.profileId && before.version === after.version && before.digest === after.digest &&
    before.effort === after.effort && entryKey(before.targetEntry) === entryKey(after.targetEntry) &&
    source.model === target.model
}
