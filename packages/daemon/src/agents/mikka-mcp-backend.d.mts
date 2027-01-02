/** Real shared MCP metadata and handlers. Preparation does not authorize a call. */
export interface MikkaMcpTool {
  name: string
  inputSchema: Record<string, unknown>
  [key: string]: unknown
}
export interface MikkaMcpRequest {
  jsonrpc?: string
  id: string | number
  method: string
  params?: Record<string, unknown>
}
export interface MikkaMcpResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}
export interface MikkaMcpContext {
  handoffFile: string
  nativeInput?: boolean
  capturesDir?: string | null
  captureRoots?: string[]
  /** The run's pinned Profile Skills manifest, written by the daemon. */
  profileSkillsDir?: string | null
  repositoryRoot?: string | null
  artifactRoot?: string | null
  decisionUrl?: string
  decisionToken?: string
  decisionCatalogue?: string
  workerTools?: boolean
  preparedOnly?: boolean
  /** Host-bound telemetry only; never task authority or tool input. */
  decisionTraceparent?: string
  observationUrl?: string
  env?: Record<string, string | undefined>
}
export interface MikkaMcpProfile {
  nativeInput?: boolean
  decisionCatalogue?: string
  workerTools?: boolean
  repositorySelection?: boolean
  captures?: boolean
  artifactInspection?: boolean
  /** Advertise `load_skill`; the bound context must carry profileSkillsDir. */
  profileSkills?: boolean
}
export interface MikkaMcpAuthority {
  signal: AbortSignal
  /** Synchronous, local-only check of the bound task's existing authority. */
  assertLive(): void
}
export interface MikkaMcpBackend {
  handle(message: MikkaMcpRequest): Promise<MikkaMcpResponse>
  handle(message: Partial<MikkaMcpRequest>): Promise<MikkaMcpResponse | undefined>
  tools(): Promise<MikkaMcpTool[]>
  /** EOF drains accepted calls; cancellation also aborts pending HTTP. */
  close(options?: { abort?: boolean }): Promise<void>
}
export function createMikkaMcpBackend(
  context: MikkaMcpContext,
  options?: { signal?: AbortSignal; assertLive?: () => void },
): MikkaMcpBackend
export function mikkaMcpToolCatalogue(profile?: MikkaMcpProfile): MikkaMcpTool[]
