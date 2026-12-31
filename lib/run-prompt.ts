import { PROJECT_DECISION_INSTRUCTIONS } from './project-decision-prompt'
import { formatInstructionLayerSection, mergeInstructionLayers, type InstructionLayerInput } from './instructions/merge'
import { assertContextScopeBoundary } from './instructions/context-scope'
import type { RunInputBlock } from '@mikka/protocol/device'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { ActionFailureError } from './action-error'

/** Display and retry keep the admitted text. Execution reads the frozen
 * request, issue and Worker definition directly, never this display range. */
export function runTaskText(title: string, body: string, note?: string) {
  const prompt = note || body || title
  return { prompt, promptTaskLength: Array.from(prompt).length }
}

const DELIVERY_INSTRUCTIONS = 'Before editing, compare this task with the actual Git origin, HEAD and repository files. If this checkout is wrong, identify the correct repository using the owner’s authorized GitHub access and call the mikka switch_repository tool with the target and evidence. The host preserves this checkout and creates a newly authorized execution in the selected repository. Do not change origin or submit a nested clone as this checkout’s delivery. Independent checks must inspect their fixed candidate; report a mismatch instead of switching. Follow the delivery rules supplied for this run; commit and push only when those rules authorize it. When you are done, hand in your work with a short summary of what changed.'

interface RunPromptScopedOptions {
  /** Optional 4-layer standing instructions (`workspace -> environment -> bot -> thread`) merged deterministically. */
  scopedLayers?: readonly InstructionLayerInput[]
  /** Thread identity when `scopedLayers` includes a `thread` layer, enforcing single-thread scope isolation. */
  threadId?: string | null
  targetThreadId?: string | null
}

/** Only the frozen Agent and Worker supply standing instructions on a direct turn. */
export function workerRoleInstructions(worker?: Pick<WorkerDefinitionSnapshot, 'instructions' | 'agentProfile'> | null): RunInputBlock[] {
  const blocks: RunInputBlock[] = []
  if (worker?.instructions) blocks.push({ kind: 'instructions', text: worker.instructions })
  if (worker?.agentProfile?.instructions) blocks.push({ kind: 'instructions', text: worker.agentProfile.instructions })
  return blocks
}

export function workerInstructions(
  worker?: Pick<WorkerDefinitionSnapshot, 'instructions' | 'agentProfile' | 'followUpControl'> | null,
  scoped?: RunPromptScopedOptions,
): RunInputBlock[] {
  const blocks = workerRoleInstructions(worker)
  if (worker?.followUpControl?.kind !== 'plan')
    blocks.unshift({ kind: 'instructions', text: DELIVERY_INSTRUCTIONS }, { kind: 'instructions', text: PROJECT_DECISION_INSTRUCTIONS })
  if (scoped?.scopedLayers?.length) {
    if (scoped.scopedLayers.some(layer => layer.layer === 'thread')) {
      assertContextScopeBoundary({
        store: 'thread_context',
        category: 'thread_instruction',
        sourceThreadId: scoped.threadId ?? null,
        targetThreadId: scoped.targetThreadId ?? scoped.threadId ?? null,
      })
    }
    const { layers } = mergeInstructionLayers(scoped.scopedLayers)
    for (const layer of layers) {
      if (layer.truncated) throw new ActionFailureError('validationGeneric')
      blocks.push({ kind: 'instructions', text: formatInstructionLayerSection(layer.layer, layer.content) })
    }
  }
  return blocks
}
