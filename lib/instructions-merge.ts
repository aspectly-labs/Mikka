import { z } from 'zod'
import { STANDING_INSTRUCTIONS_MAX, sanitizeStandingInstructions } from '@/lib/coordinator/prompt-parts'

/**
 * Canonical standing-instruction hierarchy (Mikka #4075 Slice 2):
 * ordered from broadest (lowest precedence) to most specific (highest precedence).
 *
 * `workspace` -> `environment` -> `bot` -> `thread`
 *
 * Later layers refine earlier layers for the active scope and never override
 * platform, safety, or authorization rules. No parallel instruction tables are added.
 */
export const INSTRUCTION_LAYER_ORDER = [
  'workspace',
  'environment',
  'bot',
  'thread',
] as const

export type InstructionLayer = (typeof INSTRUCTION_LAYER_ORDER)[number]
export const instructionLayerSchema = z.enum(INSTRUCTION_LAYER_ORDER)

export interface InstructionLayerInput {
  layer: InstructionLayer
  sourceId?: string | null
  sourceLabel?: string | null
  content?: string | null
}

export interface ResolvedInstructionLayer {
  layer: InstructionLayer
  precedence: number
  sourceId: string | null
  sourceLabel: string | null
  content: string
  charCount: number
  truncated: boolean
}

export interface InstructionProvenanceEntry {
  layer: InstructionLayer
  precedence: number
  sourceId: string | null
  sourceLabel: string | null
  charCount: number
  truncated: boolean
}

export interface MergedInstructionsResult {
  layers: ResolvedInstructionLayer[]
  merged: string
  totalChars: number
  sources: InstructionProvenanceEntry[]
}

export interface MergeScopedInstructionsOptions {
  maxCharsPerLayer?: number
}

const LAYER_META: Record<InstructionLayer, { heading: string; tag: string }> = {
  workspace: { heading: 'Workspace instructions', tag: 'workspace_instructions' },
  environment: { heading: 'Environment instructions', tag: 'environment_instructions' },
  bot: { heading: 'Bot instructions', tag: 'bot_instructions' },
  thread: { heading: 'Thread instructions', tag: 'thread_instructions' },
}

/** Numeric precedence rank (0 = broadest `workspace`, 3 = most specific `thread`). */
export function instructionLayerPrecedence(layer: InstructionLayer): number {
  return INSTRUCTION_LAYER_ORDER.indexOf(layer)
}

/** Deterministic comparator ordering layers from lowest to highest precedence. */
export function compareInstructionLayers(a: InstructionLayer, b: InstructionLayer): number {
  return instructionLayerPrecedence(a) - instructionLayerPrecedence(b)
}

function truncateByCodePoints(value: string, maxChars: number): { content: string; charCount: number; truncated: boolean } {
  const chars = [...value]
  if (chars.length <= maxChars) {
    return { content: value, charCount: chars.length, truncated: false }
  }
  const sliced = chars.slice(0, maxChars).join('').trimEnd()
  return { content: sliced, charCount: [...sliced].length, truncated: true }
}

function formatLayerSection(layer: ResolvedInstructionLayer): string {
  const { heading, tag } = LAYER_META[layer.layer]
  return `## ${heading}\n<${tag}>\n${layer.content}\n</${tag}>`
}

/**
 * Deterministically merges multi-layer instructions in canonical precedence order
 * (`workspace` -> `environment` -> `bot` -> `thread`) with sanitized delimiters
 * and full source provenance.
 *
 * Fails closed on duplicate layers or invalid layer names.
 */
export function mergeScopedInstructions(
  inputs: readonly InstructionLayerInput[],
  options: MergeScopedInstructionsOptions = {},
): MergedInstructionsResult {
  const maxChars = options.maxCharsPerLayer ?? STANDING_INSTRUCTIONS_MAX
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error('maxCharsPerLayer must be a positive integer')
  }

  const seen = new Set<InstructionLayer>()
  const normalized: InstructionLayerInput[] = []
  for (const entry of inputs) {
    const layer = instructionLayerSchema.parse(entry.layer)
    if (seen.has(layer)) {
      throw new Error(`Duplicate instruction layer: ${layer}`)
    }
    seen.add(layer)
    normalized.push({ ...entry, layer })
  }

  normalized.sort((a, b) => compareInstructionLayers(a.layer, b.layer))

  const layers: ResolvedInstructionLayer[] = []
  for (const entry of normalized) {
    const sanitized = sanitizeStandingInstructions(entry.content ?? '')
    if (!sanitized) continue
    const bounded = truncateByCodePoints(sanitized, maxChars)
    if (!bounded.content) continue
    layers.push({
      layer: entry.layer,
      precedence: instructionLayerPrecedence(entry.layer),
      sourceId: entry.sourceId?.trim() || null,
      sourceLabel: entry.sourceLabel?.trim() || null,
      content: bounded.content,
      charCount: bounded.charCount,
      truncated: bounded.truncated,
    })
  }

  const merged = layers.map(formatLayerSection).join('\n\n')
  const totalChars = layers.reduce((sum, layer) => sum + layer.charCount, 0)
  const sources: InstructionProvenanceEntry[] = layers.map(layer => ({
    layer: layer.layer,
    precedence: layer.precedence,
    sourceId: layer.sourceId,
    sourceLabel: layer.sourceLabel,
    charCount: layer.charCount,
    truncated: layer.truncated,
  }))

  return { layers, merged, totalChars, sources }
}
