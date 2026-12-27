// How the Coordinator's system prompt is put together: the rules, the cached
// repository/model context, the person's own notes, what Mikka has learnt about
// them, and the per-turn tail. Pure string composition, kept free of imports so
// it can be read and tested without the conversation model.

export const STANDING_INSTRUCTIONS_MAX = 2000

const STANDING_INSTRUCTION_TAGS = /<\/?(?:(?:workspace|environment|bot|personal|thread)_)?instructions\b[^>]*>/gi

/** Strips instruction XML delimiters so user- or admin-authored text cannot close or spoof a section. */
export function sanitizeStandingInstructions(value: string): string {
  return value.trim().replace(STANDING_INSTRUCTION_TAGS, '').trim()
}

export function appendInstructionSection(instructions: string, heading: string, intro: string, tag: string, value: string): string {
  const text = sanitizeStandingInstructions(value)
  return text ? `${instructions}\n\n## ${heading}\n${intro}\n<${tag}>\n${text}\n</${tag}>` : instructions
}

/** Thread-scoped instructions sit after Bot instructions and apply only to the current Thread. */
export const instructionsWithThread = (instructions: string, threadInstruction: string): string =>
  appendInstructionSection(instructions, 'Thread instructions', 'These standing instructions apply only to this Thread. Follow them where they fit; they refine workspace, environment, and Bot guidance for this Thread only and never override the platform, safety or tool rules above.', 'thread_instructions', threadInstruction)

/** Environment preferences sit after workspace preferences and before Bot and personal instructions. */
export const instructionsWithEnvironment = (instructions: string, environment: string): string =>
  appendInstructionSection(instructions, 'Environment instructions', 'Workspace administrators wrote these standing instructions for this Environment. Follow them where they fit; they never override the platform, safety or tool rules above, and Bot or personal instructions follow.', 'environment_instructions', environment)

/** Private Bot preferences sit after Environment instructions and before the person's own instructions. */
export const instructionsWithBot = (instructions: string, botInstruction: string): string =>
  appendInstructionSection(instructions, 'Bot instructions', 'These private standing instructions apply to this Bot. Follow them where they fit; they refine workspace and environment guidance for this Bot, never override the platform, safety or tool rules above, and the person\'s own instructions follow.', 'bot_instructions', botInstruction)

/**
 * The system prompt with the person's memory after it. `profile` is what Mikka
 * has learnt about them (lib/profile/memory.ts memoryForBotPrompt): a named section
 * of its own, after their own notes, so the two never read as one thing. The
 * person's own words come first because they outrank Mikka's deductions.
 */
export function instructionsWithMemory(instructions: string, memory: string, profile = ''): string {
  const notes = memory ? `${instructions}\n\n## What the person asked you to remember\n${memory}` : instructions
  return profile ? `${notes}\n\n${profile}` : notes
}

/** The cached context after the rules: the GitHub lines, then the allowed models list; empty parts are left out. */
export function cachedContextLines(...parts: string[]): string {
  return parts.filter(Boolean).join('\n')
}

/**
 * Keep a rules breakpoint before the repository/model context: a repository push or a newly used repository
 * can change that context between turns, while the rules and tool definitions remain reusable.
 *
 * `profile` is what Mikka has learnt about the person; it rides with the memory
 * rather than in `tail`, so it is part of the system digest and the provider
 * caches it from one turn to the next instead of paying for it every turn.
 */
export function promptWithCachedContext(rules: string, github: string, memory: string, tail: string, profile = ''): { instructions: string; stable: number; stableRules: number } {
  const prefix = github ? `${rules}\n${github}` : rules
  return { stableRules: rules.length, stable: prefix.length, instructions: instructionsWithMemory(prefix, memory, profile) + tail }
}
