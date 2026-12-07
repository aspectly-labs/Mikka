import 'server-only'
import { asSchema, type ToolSet } from 'ai'
import type { AgentExecution } from '../agent-kit/store'
import type { DefinitionSnapshot } from '../agent-kit/definition'
import type { HostedApiKeySnapshot, HostedRuntimeSnapshot } from '../hosted-model-selection'
import type { ScheduledRead } from '../schedules/contract'
import { productRpc } from './product-rpc'
import { requiresEveProductApproval } from './approval-bridge'
import { snapshotMailboxTools } from '../personal-mailbox-capability'
import type { EveScope } from './scope'
import type { ProductCatalogueEntry } from './product-rpc'
import { supportsWritePlanning } from '../operations/write-planning-model'
import type { ProductCatalogueOperation } from './catalogue-operation'
import { asProductPrincipal } from './product-principal'
import { readEveTurnSource } from './turn-source'
export { asProductPrincipal } from './product-principal'
export { beginProductAction } from './product-execution'

type Scope = EveScope
type ExecutionBinding = { sessionId: string; turnId: string; executionId?: string | null }
type TurnRequest = { sourceEventId?: string; scheduledRead: ScheduledRead | null; planMode?: boolean }

export const describeProductTools = (tools: ToolSet): Promise<ProductCatalogueEntry[]> => Promise.all(
  Object.entries(tools).map(async ([name, definition]) => ({
    name, description: typeof definition.description === 'string' ? definition.description : name, inputSchema: await asSchema(definition.inputSchema).jsonSchema,
    needsApprovalReview: requiresEveProductApproval(name),
  })),
)

/** Native discovery uses the Bot's business policy; actions resolve their own execution. */
export function productCatalogue(scope: Scope, binding: Pick<ExecutionBinding, 'sessionId' | 'turnId'>,
  policy: Pick<DefinitionSnapshot, 'definition' | 'effectiveTools'> | null, runtime: HostedRuntimeSnapshot,
  request: TurnRequest): Promise<ProductCatalogueEntry[]> {
  return describeNativeCatalogue(scope, binding, policy ? {
    effectiveTools: policy.effectiveTools,
    mailboxTools: snapshotMailboxTools(policy),
  } : null, runtime, supportsWritePlanning(runtime), request)
}

type CataloguePolicy = ProductCatalogueOperation['policy']

async function describeNativeCatalogue(scope: Scope, binding: Pick<ExecutionBinding, 'sessionId' | 'turnId'>,
  policy: CataloguePolicy, runtime: HostedRuntimeSnapshot, writePlanning: boolean,
  { scheduledRead, sourceEventId, planMode }: TurnRequest): Promise<ProductCatalogueEntry[]> {
  return asProductPrincipal(scope, async () => {
    const steps = await import('../../workflows/coordinator/steps')
    const { coordinatorTools, coordinatorWriteCatalogue, readCoordinatorSwitches } = await import('../../workflows/coordinator/tools')
    const mailboxTools = policy?.mailboxTools ?? []
    const readOnly = Boolean(scheduledRead || planMode)
    const tools = coordinatorTools(scope.ownerId, scope.botId,
      scheduledRead ? { scheduledRead: { botId: scope.botId, occurrence: scheduledRead } } : undefined, {
        policy: policy ?? undefined, runtime, sourceEventId, switches: readCoordinatorSwitches(),
        coordinator: await steps.isCoordinatorChat(scope.ownerId, scope.botId),
        computerEnabled: !readOnly && await steps.computerToolsEnabled(),
        writeEnabled: Boolean(policy) && writePlanning && !readOnly && await steps.personalWriteToolsEnabled(),
        mailboxEnabled: !readOnly && mailboxTools.length > 0 && await steps.mailboxToolsEnabled(), mailboxTools,
        writeTools: { catalog: coordinatorWriteCatalogue, submit: async call => (await productRpc<{ output: unknown }>(scope, {
          ...binding, operation: 'execute', name: call.action, input: call.input, callId: call.toolCallId,
        })).output },
        ...(readOnly ? { readOnly: true, readToolIds: scheduledRead?.allowedActions } : {}),
      })
    return describeProductTools(Object.fromEntries(Object.entries(tools).filter(([name]) =>
      !['load_skill', 'read_personal_skill', 'list_personal_mcp_tools', 'call_personal_mcp_tool'].includes(name))))
  })
}

export async function readProductCatalogue(scope: Scope, input: ProductCatalogueOperation) {
  const { sourceEventId, planMode } = await readEveTurnSource(scope, input)
  const scheduledRead = sourceEventId ? await (await import('./scheduled-read')).loadScheduledRead(scope, sourceEventId) : null
  const runtime = { harness: input.runtime.harness, model: input.runtime.model }
  const binding = { sessionId: input.sessionId, turnId: input.turnId }
  const entries = await describeNativeCatalogue(scope, binding, input.policy, runtime,
    input.runtime.managed && supportsWritePlanning(runtime), { sourceEventId, scheduledRead, planMode })
  return { version: 1 as const, entries }
}

async function productExecution(scope: Scope, input: ExecutionBinding): Promise<AgentExecution | null> {
  const { agentKitEnabled, agentKitStore, agentScope } = await import('../agent-kit/service')
  if (!input.executionId) {
    if (agentKitEnabled()) throw new Error('agentExecutionClosed')
    return null
  }
  return agentKitStore.readExecution(await agentScope(scope.ownerId, scope.botId), input.executionId, `${input.sessionId}:${input.turnId}:0`)
}

export async function productContext(scope: Scope, binding: ExecutionBinding) {
  const execution = await productExecution(scope, binding)
  const { source, sourceEventId, planMode } = await readEveTurnSource(scope, binding)
  const requestSource = source ? await (await import('./retry-source')).eveOriginalRequestSource(scope, source.source_event_id, source.payload) : undefined
  const taskEventId = requestSource ? await (await import('./retry-source')).eveTaskRequestSource(scope, requestSource.id, requestSource.payload) : undefined
  const scheduledRead = sourceEventId ? await (await import('./scheduled-read')).loadScheduledRead(scope, sourceEventId) : null
  const entryOrigin = (await import('./run-origin')).eveRunOrigin(scope.surface, requestSource?.payload, Boolean(scheduledRead))
  return { execution, sourceEventId, scheduledRead, taskEventId, entryOrigin, planMode }
}

export async function productTools(scope: Scope, { execution, sourceEventId, scheduledRead, taskEventId, entryOrigin, planMode }: Awaited<ReturnType<typeof productContext>>,
  webSearchModel?: HostedApiKeySnapshot | null): Promise<ToolSet> {
  const steps = await import('../../workflows/coordinator/steps')
  const { coordinatorTools, readCoordinatorSwitches } = await import('../../workflows/coordinator/tools')
  const readOnly = Boolean(scheduledRead || planMode)
  const mailboxEnabled = !readOnly && snapshotMailboxTools(execution?.snapshot).length > 0 && await steps.mailboxToolsEnabled()
  const selection = scheduledRead ? null : webSearchModel
  const webSearchRuntime = selection === undefined ? null : {
    harness: 'ai_sdk', model: selection?.modelId ?? null, ...(selection && { modelSelection: selection }),
  }
  const tools = coordinatorTools(scope.ownerId, scope.botId, scheduledRead ? { scheduledRead: { botId: scope.botId, occurrence: scheduledRead } } : undefined, {
    execution, sourceEventId, ...(taskEventId ? { taskEventId } : {}),...entryOrigin,
    // The private Eve request binds the model actually used on this turn.
    // An older interactive request has no trusted model. Scheduled actions retain their read-only route.
    webSearchRuntime,
    switches: readCoordinatorSwitches(), coordinator: await steps.isCoordinatorChat(scope.ownerId, scope.botId),
    computerEnabled: !readOnly && await steps.computerToolsEnabled(), writeEnabled: !readOnly && await steps.personalWriteToolsEnabled(),
    mailboxEnabled, mailboxTools: mailboxEnabled ? await steps.mailboxCatalogue(scope.ownerId, scope.botId, execution?.id) : [],
    ...(readOnly ? { readOnly: true, readToolIds: scheduledRead?.allowedActions } : {}),
  })
  // Discovery, skills and generic MCP execution belong to eve's native capabilities.
  return Object.fromEntries(Object.entries(tools).filter(([name]) => !['load_skill', 'read_personal_skill', 'list_personal_mcp_tools', 'call_personal_mcp_tool'].includes(name)))
}
