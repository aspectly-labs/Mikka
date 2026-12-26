import type { ProfileMarkValue } from './factory/agent-profile-mark'

/** What the server read projects for a run that has a sub-agent card; the renderers fill the rest from the run. */
export type SubagentFacts = {
  /** The custom Agent Profile the run used, with its stored mark; null for Default and runs before Profiles. */
  profile: ({ name: string } & ProfileMarkValue) | null
  /** The model it ran on (observed) or was dispatched with; a raw id. */
  model: string | null
  brief: string | null
}
