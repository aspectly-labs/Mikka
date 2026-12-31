/** A persisted execution prompt and its independently recorded, code-point task range. */
export type RunPromptSource = { prompt: string; promptTaskStart?: number | null; promptTaskLength?: number | null }
export type CopiedRunPrompt = { prompt: string; promptTaskStart: number | null; promptTaskLength: number | null }

export function validTaskRange(prompt: string, start: number | null | undefined, length: number | null | undefined): boolean {
  return Number.isInteger(start) && Number.isInteger(length) && start! >= 0 && length! >= 0 && start! + length! <= Array.from(prompt).length
}

/** Recovery guidance travels separately. Keep the exact prompt and Unicode
 * task range together, even when a user writes text resembling a host note. */
export function copyRunPrompt({ prompt, promptTaskStart, promptTaskLength }: RunPromptSource): CopiedRunPrompt {
  return validTaskRange(prompt, promptTaskStart, promptTaskLength)
    ? { prompt, promptTaskStart: promptTaskStart!, promptTaskLength: promptTaskLength! }
    : { prompt, promptTaskStart: null, promptTaskLength: null }
}

type FrozenRun = RunPromptSource & { agentDefinition?: { inputDigest?: string; promptDigest?: string } | null }

/** A change of placement or model cannot substitute another task's input. */
export function sameRunInput(source: FrozenRun, retry: FrozenRun) {
  return source.prompt === retry.prompt && source.promptTaskStart === retry.promptTaskStart &&
    source.promptTaskLength === retry.promptTaskLength && source.agentDefinition?.inputDigest === retry.agentDefinition?.inputDigest &&
    source.agentDefinition?.promptDigest === retry.agentDefinition?.promptDigest
}
