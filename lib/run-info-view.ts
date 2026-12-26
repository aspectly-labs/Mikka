type RunMachine = { kind: 'cloud' } | { kind: 'device'; name: string }

export interface RunInfo {
  /** The machine: a device by name, or the cloud (E2B). */
  machine: RunMachine | null
  /** The Agent that ran it (claude_code, codex…). */
  harness: string | null
  /** The model, when one was frozen for the run. */
  model: string | null
  /** Whose subscription pays, when the run was pinned to one. */
  payer: { provider: string; plan: string | null; ownerName: string | null } | null
  /** Where it went on after its machine was lost. */
  movedTo: RunMachine | null
}
