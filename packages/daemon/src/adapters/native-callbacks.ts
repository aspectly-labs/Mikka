import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import { nativeQuestion } from '@mikka/protocol/device'
import type { CancellationToken } from 'vscode-jsonrpc/node'
import type { EventQueue } from '../agents/child'
import type { jsonlConnection } from '../agents/jsonl-rpc'
import type { ToolApprovalGate } from '../agents/tool-approval'
import { PLAN_MCP_DENY_MESSAGE, type ClaudePlanMcpGuard } from './claude-plan-mcp'
import type { ItemNotification, ThreadItem } from './codex-protocol'

type InputHost = {
  queue: EventQueue
  approval: ToolApprovalGate
  sensitiveText: string[]
}

export function claudeCanUseTool({ queue, approval, sensitiveText, current, nativeInput = true, planMcpGuard }: InputHost & {
  current(): { firstPromptId?: string; ending: boolean }
  nativeInput?: boolean
  planMcpGuard?: ClaudePlanMcpGuard
}): CanUseTool {
  return async (method, input, { signal, requestId, toolUseID, mcpServer }) => {
    const denied = { behavior: 'deny' as const, message: 'This tool is unavailable.' }
    if (!current().firstPromptId) return denied
    if (planMcpGuard && method.startsWith('mcp__')) {
      if (mcpServer?.source === 'sdk') return { behavior: 'deny' as const, message: PLAN_MCP_DENY_MESSAGE }
      const allowed = await planMcpGuard.isReadOnlyTool(method, signal, mcpServer?.name)
      return allowed
        ? { behavior: 'allow' as const, updatedInput: input }
        : { behavior: 'deny' as const, message: PLAN_MCP_DENY_MESSAGE }
    }
    if (!nativeInput || method !== 'AskUserQuestion') return denied
    const request = nativeQuestion.safeParse({ method, requestId: requestId || toolUseID, params: input }).data
    const live = async () => await approval.checkLive() && !approval.revoked && !current().ending && !signal.aborted
    if (!request || !await live()) return denied
    const answer = await queue.requestInput(request, signal)
    if (answer?.method !== method || !await live()) return denied
    sensitiveText.push(...Object.values(answer.answers))
    return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers } }
  }
}

type CodexHost = InputHost & {
  requestIds: ReturnType<typeof jsonlConnection>['requestIds']
  registeredMcpTool(server: string, tool: string): boolean
  current(): {
    sessionId: string
    activeTurn: string | null
    pendingTurnStart: Promise<void> | undefined
    ending: boolean
    cancelling: boolean
  }
}

/** Keep Codex requests local to one connection. Re-read turn state after each wait. */
export function codexNativeCallbacks({ queue, approval, sensitiveText, requestIds, registeredMcpTool, current }: CodexHost) {
  const inputCalls = new Map<string | number, AbortController>()
  const pendingMcp = new Map<string, { turnId: string; server: string; tool: string; attempted: boolean }>()

  async function requestInput(params: unknown, token: CancellationToken) {
    const method = 'item/tool/requestUserInput'
    const declined = { answers: {} }
    if (!params || typeof params !== 'object' || !('itemId' in params) || token.isCancellationRequested) return declined
    // The answer identifies the question item. Codex resolves the JSON-RPC envelope.
    const rpcId = requestIds.get(params)
    const request = nativeQuestion.safeParse({ method, requestId: params.itemId, params }).data
    if (rpcId === undefined || inputCalls.has(rpcId) || request?.method !== method ||
        request.params.threadId !== current().sessionId) return declined
    const controller = new AbortController()
    inputCalls.set(rpcId, controller)
    const cancellation = token.onCancellationRequested(() => controller.abort())
    const live = async () => {
      if (!await approval.checkLive() || approval.revoked || controller.signal.aborted) return false
      const { ending, cancelling, activeTurn } = current()
      return !ending && !cancelling && request.params.turnId === activeTurn
    }
    try {
      const { pendingTurnStart } = current()
      if (pendingTurnStart !== undefined) await pendingTurnStart
      if (!await live()) return declined
      const answer = await queue.requestInput(request, controller.signal)
      if (answer?.method !== method || !await live()) return declined
      for (const field of Object.values(answer.answers)) for (const text of field.answers) sensitiveText.push(text)
      return { answers: answer.answers }
    } finally {
      cancellation.dispose()
      inputCalls.delete(rpcId)
    }
  }

  function resolved(params: unknown) {
    const resolved = params as { threadId?: unknown; requestId?: unknown } | null
    if (resolved?.threadId === current().sessionId && (typeof resolved.requestId === 'string' || typeof resolved.requestId === 'number'))
      inputCalls.get(resolved.requestId)?.abort()
  }

  function observe(phase: 'started' | 'completed', { item, threadId, turnId }: ItemNotification) {
    if (item.type !== 'mcpToolCall' || threadId !== current().sessionId || typeof turnId !== 'string') return
    const { id, server, tool } = item as Extract<ThreadItem, { type: 'mcpToolCall' }>
    if (phase === 'completed') pendingMcp.delete(id)
    else if (!pendingMcp.has(id) && pendingMcp.size < 1024 && registeredMcpTool(server, tool))
      pendingMcp.set(id, { turnId, server, tool, attempted: false })
  }

  // A transport confirmation can only refer to one observed, advertised MCP tool.
  async function elicit(params: unknown) {
    const { pendingTurnStart } = current()
    if (pendingTurnStart !== undefined) await pendingTurnStart
    const { sessionId, activeTurn, ending } = current()
    const call = params as {
      threadId?: unknown; turnId?: unknown; serverName?: unknown; mode?: unknown
      _meta?: { codex_approval_kind?: unknown }
      requestedSchema?: { type?: unknown; properties?: unknown }
    } | null
    const schema = call?.requestedSchema, properties = schema?.properties
    if (!call || ending || !activeTurn || call.threadId !== sessionId || call.turnId !== activeTurn ||
        call.mode !== 'form' || call._meta?.codex_approval_kind !== 'mcp_tool_call' ||
        !schema || schema.type !== 'object' || Object.keys(schema).some(key => !['type', 'properties'].includes(key)) ||
        !properties || typeof properties !== 'object' || Array.isArray(properties) || Object.keys(properties).length) return { action: 'decline' }
    const candidates = [...pendingMcp.entries()].filter(([, item]) =>
      item.turnId === activeTurn && item.server === call.serverName && !item.attempted)
    if (candidates.length !== 1) return { action: 'decline' }
    const [itemId, item] = candidates[0]
    item.attempted = true
    if (!await approval.checkLive()) return { action: 'decline' }
    const state = current()
    return !state.ending && !approval.revoked && call.turnId === state.activeTurn && pendingMcp.get(itemId) === item
      ? { action: 'accept', content: {} } : { action: 'decline' }
  }

  function endTurn(turnId: string) {
    for (const call of inputCalls.values()) call.abort()
    for (const [id, item] of pendingMcp) if (item.turnId === turnId) pendingMcp.delete(id)
  }

  function close() {
    pendingMcp.clear()
    queue.cancelInputs()
  }

  return { requestInput, resolved, observe, elicit, endTurn, close }
}
