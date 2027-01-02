import type { HookCallback, McpServerProvenance, McpServerStatus } from "@anthropic-ai/claude-agent-sdk"

export const PLAN_MCP_DENY_MESSAGE = "Only read-only MCP tools are available in Plan mode."

const STATUS_TIMEOUT_MS = 5_000

/** Parse `mcp__<server>__<tool>` strictly against known registered server names.
 * When `reportedServerName` is present, verify exact server match; when absent,
 * require a single unambiguous prefix match (fail closed on `__` collisions). */
function parseRegisteredMcpTool(
  toolName: string,
  registeredServers: ReadonlySet<string>,
  reportedServerName?: string,
): { serverName: string; mcpToolName: string } | null {
  if (!toolName.startsWith("mcp__")) return null
  if (reportedServerName !== undefined) {
    if (!registeredServers.has(reportedServerName)) return null
    const prefix = `mcp__${reportedServerName}__`
    if (!toolName.startsWith(prefix) || toolName.length <= prefix.length) return null
    return { serverName: reportedServerName, mcpToolName: toolName.slice(prefix.length) }
  }
  const matches: { serverName: string; mcpToolName: string }[] = []
  for (const serverName of registeredServers) {
    const prefix = `mcp__${serverName}__`
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      matches.push({ serverName, mcpToolName: toolName.slice(prefix.length) })
    }
  }
  return matches.length === 1 ? matches[0]! : null
}

function isAnnotatedReadOnly(tool: NonNullable<McpServerStatus["tools"]>[number]): boolean {
  return tool.annotations?.readOnly === true && tool.annotations?.destructive !== true
}

function waitForAbort(signal: AbortSignal | undefined): { promise: Promise<undefined>; cleanup(): void } {
  if (!signal) return { promise: new Promise(() => undefined), cleanup: () => undefined }
  if (signal.aborted) return { promise: Promise.resolve(undefined), cleanup: () => undefined }
  let listener: (() => void) | undefined
  const promise = new Promise<undefined>(resolve => {
    listener = () => resolve(undefined)
    signal.addEventListener("abort", listener, { once: true })
  })
  return { promise, cleanup: () => { if (listener) signal.removeEventListener("abort", listener) } }
}

type PlanMcpGuardOptions = {
  registeredServers: ReadonlySet<string>
  deniedTools: ReadonlySet<string>
  fetchStatus: () => Promise<McpServerStatus[]>
  isLive: () => Promise<boolean>
  onError: (error: unknown) => void
  timeoutMs?: number
}

/** Fail-closed read-only MCP tool guard for Claude Plan mode.
 * Shared across both `PreToolUse` hooks and `canUseTool` so mutating or
 * unannotated MCP tools are never executed in `permissionMode: "plan"`. */
export class ClaudePlanMcpGuard {
  private readonly connectedTools = new Map<string, Map<string, boolean>>()
  private readonly disposeAbort = new AbortController()
  private inFlight: Promise<void> | undefined
  private disposed = false

  constructor(private readonly options: PlanMcpGuardOptions) {}

  dispose() {
    this.disposed = true
    this.disposeAbort.abort()
    this.connectedTools.clear()
    this.inFlight = undefined
    this.bindHandler?.(undefined)
    this.bindHandler = undefined
  }

  /** Warm the connected MCP server tool annotations cache after init. */
  async prime(signal?: AbortSignal): Promise<void> {
    if (this.disposed || signal?.aborted) return
    await this.refresh(signal)
  }

  private startFetch(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight
    const timeoutMs = this.options.timeoutMs ?? STATUS_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    const disposeWaiter = waitForAbort(this.disposeAbort.signal)
    let run: Promise<void> | undefined
    run = (async () => {
      try {
        const fetchPromise = this.options.fetchStatus().then(
          value => value,
          error => {
            if (!this.disposed) this.options.onError(error)
            return undefined
          },
        )
        const statuses = await Promise.race([
          fetchPromise,
          disposeWaiter.promise,
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), timeoutMs)
            timer.unref?.()
          }),
        ])
        if (this.disposed || !Array.isArray(statuses)) return
        const next = new Map<string, Map<string, boolean>>()
        for (const server of statuses) {
          if (!this.options.registeredServers.has(server.name)) continue
          if (server.source === "sdk" || server.status !== "connected" || !Array.isArray(server.tools)) continue
          const map = new Map<string, boolean>()
          for (const tool of server.tools) {
            if (typeof tool.name === "string" && tool.name.length > 0) {
              map.set(tool.name, isAnnotatedReadOnly(tool))
            }
          }
          next.set(server.name, map)
        }
        this.connectedTools.clear()
        for (const [name, tools] of next) this.connectedTools.set(name, tools)
      } finally {
        clearTimeout(timer)
        disposeWaiter.cleanup()
        if (this.inFlight === run) this.inFlight = undefined
      }
    })()
    this.inFlight = run
    return run
  }

  private async refresh(signal?: AbortSignal): Promise<void> {
    if (this.disposed || signal?.aborted) return
    const pending = this.startFetch()
    if (!signal) {
      await pending
      return
    }
    const waiter = waitForAbort(signal)
    try { await Promise.race([pending, waiter.promise]) }
    finally { waiter.cleanup() }
  }

  /** Returns `true` ONLY when `toolName` belongs to a live, connected, registered
   * non-SDK app MCP server, is not in `deniedTools`, and explicitly declares
   * `annotations.readOnly === true` without `destructive === true`. */
  async isReadOnlyTool(
    toolName: string,
    signal: AbortSignal,
    mcpServer?: Pick<McpServerProvenance, "name"> & { source?: string },
  ): Promise<boolean> {
    if (this.disposed || signal.aborted || !await this.options.isLive()) return false
    if (mcpServer?.source === "sdk") return false
    if (this.options.deniedTools.has(toolName)) return false
    const parsed = parseRegisteredMcpTool(toolName, this.options.registeredServers, mcpServer?.name)
    if (!parsed) return false
    if (!this.connectedTools.has(parsed.serverName)) await this.refresh(signal)
    if (this.disposed || signal.aborted || !await this.options.isLive()) return false
    return this.connectedTools.get(parsed.serverName)?.get(parsed.mcpToolName) === true
  }

  private bindHandler: ((session: { mcpServerStatus(): Promise<McpServerStatus[]> } | undefined) => void) | undefined

  static forPlanSession(options: {
    plan: boolean
    servers: Record<string, unknown>
    deniedTools: string[]
    isLive: () => Promise<boolean>
    onError: (error: unknown) => void
  }): ClaudePlanMcpGuard | undefined {
    const names = Object.keys(options.servers)
    if (!options.plan || !names.length) return undefined
    let bound: { mcpServerStatus(): Promise<McpServerStatus[]> } | undefined
    const guard = new ClaudePlanMcpGuard({
      registeredServers: new Set(names),
      deniedTools: new Set(options.deniedTools),
      fetchStatus: () => bound ? bound.mcpServerStatus() : Promise.resolve([]),
      isLive: options.isLive,
      onError: options.onError,
    })
    guard.bindHandler = session => { bound = session }
    return guard
  }

  bindSession(session: { mcpServerStatus(): Promise<McpServerStatus[]> }) {
    this.bindHandler?.(session)
  }

  preToolUseHook(): HookCallback {
    return async (input, _toolUseId, { signal }) => {
      if (input.hook_event_name !== "PreToolUse" || !input.tool_name.startsWith("mcp__")) return {}
      const allowed = await this.isReadOnlyTool(input.tool_name, signal, input.mcp_server)
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: allowed ? "allow" : "deny",
          ...(allowed ? {} : { permissionDecisionReason: PLAN_MCP_DENY_MESSAGE }),
        },
      }
    }
  }

  sdkHooks() {
    return { hooks: { PreToolUse: [{ matcher: "^mcp__", hooks: [this.preToolUseHook()] }] } }
  }
}
