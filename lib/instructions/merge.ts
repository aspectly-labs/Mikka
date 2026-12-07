import {
  STANDING_INSTRUCTIONS_MAX,
  instructionsWithBot,
  instructionsWithEnvironment,
  instructionsWithThread,
  sanitizeStandingInstructions,
} from '@/lib/coordinator/prompt-parts'

/**
 * Canonical 4-layer standing instruction precedence (broadest -> narrowest):
 * `workspace -> environment -> bot -> thread`.
 * Higher precedence layers refine lower ones and never override platform policy.
 */
const INSTRUCTION_LAYER_ORDER = ['workspace', 'environment', 'bot', 'thread'] as const
type InstructionLayer = (typeof INSTRUCTION_LAYER_ORDER)[number]

const LAYER_RANK: Readonly<Record<InstructionLayer, number>> = {
  workspace: 0,
  environment: 1,
  bot: 2,
  thread: 3,
}

export interface InstructionLayerInput {
  layer: InstructionLayer
  sourceId?: string | null
  content: string
}

interface MergedInstructionLayer {
  layer: InstructionLayer
  precedence: number
  sourceId: string | null
  content: string
  charCount: number
  truncated: boolean
}

interface MergedInstructionsResult {
  layers: MergedInstructionLayer[]
  merged: string
  totalChars: number
}

function isInstructionLayer(value: string): value is InstructionLayer {
  return Object.prototype.hasOwnProperty.call(LAYER_RANK, value)
}

function truncateCodePoints(value: string, maxChars: number): { text: string; charCount: number; truncated: boolean } {
  const points = [...value]
  if (points.length <= maxChars) {
    return { text: value, charCount: points.length, truncated: false }
  }
  return { text: points.slice(0, maxChars).join(''), charCount: maxChars, truncated: true }
}

/** Formats one sanitized standing-instruction layer into its canonical XML-fenced section. */
export function formatInstructionLayerSection(layer: InstructionLayer, content: string): string {
  switch (layer) {
    case 'workspace':
      return `## Workspace instructions\n<workspace_instructions>\n${content}\n</workspace_instructions>`
    case 'environment':
      return `## Environment instructions\n<environment_instructions>\n${content}\n</environment_instructions>`
    case 'bot':
      return `## Bot instructions\n<bot_instructions>\n${content}\n</bot_instructions>`
    case 'thread':
      return `## Thread instructions\n<thread_instructions>\n${content}\n</thread_instructions>`
  }
}

/**
 * Deterministically merges up to 4 standing-instruction layers in canonical
 * `workspace -> environment -> bot -> thread` order regardless of input order.
 * Fails closed on unknown or duplicate layers, strips spoofed XML delimiters,
 * clamps each layer to `maxLayerChars` code points, and drops empty layers.
 */
export function mergeInstructionLayers(
  inputs: readonly InstructionLayerInput[],
  options?: { maxLayerChars?: number },
): MergedInstructionsResult {
  const maxChars = options?.maxLayerChars ?? STANDING_INSTRUCTIONS_MAX
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error(`Invalid maxLayerChars: ${maxChars}`)
  }

  const seen = new Set<InstructionLayer>()
  const validated: InstructionLayerInput[] = []
  for (const input of inputs) {
    if (!isInstructionLayer(input.layer)) {
      throw new Error(`Unknown instruction layer: ${String(input.layer)}`)
    }
    if (seen.has(input.layer)) {
      throw new Error(`Duplicate instruction layer: ${input.layer}`)
    }
    seen.add(input.layer)
    validated.push(input)
  }

  validated.sort((a, b) => LAYER_RANK[a.layer] - LAYER_RANK[b.layer])

  const layers: MergedInstructionLayer[] = []
  let totalChars = 0
  for (const input of validated) {
    const sanitized = sanitizeStandingInstructions(input.content)
    if (!sanitized) continue
    const bounded = truncateCodePoints(sanitized, maxChars)
    if (!bounded.text) continue
    layers.push({
      layer: input.layer,
      precedence: LAYER_RANK[input.layer],
      sourceId: input.sourceId ?? null,
      content: bounded.text,
      charCount: bounded.charCount,
      truncated: bounded.truncated,
    })
    totalChars += bounded.charCount
  }

  const merged = layers.map(layer => formatInstructionLayerSection(layer.layer, layer.content)).join('\n\n')
  return { layers, merged, totalChars }
}

/**
 * Appends the 4 canonical standing instruction layers onto a platform base prompt
 * in strict `workspace -> environment -> bot -> thread` order, preserving each
 * layer's canonical host framing and XML sanitization.
 */
export function composeLayeredStandingInstructions(
  base: string,
  inputs: readonly InstructionLayerInput[],
  applyWorkspace: (instructions: string, workspace: string) => string,
  options?: { maxLayerChars?: number },
): string {
  const { layers } = mergeInstructionLayers(inputs, options)
  let prompt = base
  for (const layer of layers) {
    switch (layer.layer) {
      case 'workspace':
        prompt = applyWorkspace(prompt, layer.content)
        break
      case 'environment':
        prompt = instructionsWithEnvironment(prompt, layer.content)
        break
      case 'bot':
        prompt = instructionsWithBot(prompt, layer.content)
        break
      case 'thread':
        prompt = instructionsWithThread(prompt, layer.content)
        break
    }
  }
  return prompt
}
