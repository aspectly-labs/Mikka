import { internalEveHeaders } from './auth'
import type { EveScope } from './scope'
import type { ThreadForemanOperation } from './foreman/contract'
import type { HostedApiKeySnapshot, HostedRuntimeSnapshot } from '../hosted-model-selection'
import type { TurnOutcome } from 'eve/events'
import type { asSchema } from 'ai'
import type { z } from 'zod'
import { CHAT_FILE_MAX_COUNT } from '@mikka/protocol/chat-attachments'
import { eveAttachmentOperation, eveAttachmentResult } from './attachment-operation'
import { resolveInternalProductOrigin } from '../env/hosts'
import { readEnv } from '../env/server'
import { productCatalogueResult, type ProductCatalogueOperation } from './catalogue-operation'
import type { DefinitionSnapshot } from '../agent-kit/definition'
import { snapshotMailboxTools } from '../personal-mailbox-capability'

export interface ProductCatalogueEntry { name:string; description:string; inputSchema:Awaited<ReturnType<typeof asSchema>['jsonSchema']>; needsApprovalReview?:boolean }
export type ProductOperation = {operation:'approval'|'execute'|'finish';sessionId:string;turnId:string;executionId?:string;name?:string;input?:unknown;callId?:string;outcome?:TurnOutcome;messages?:unknown[];webSearchModel?:HostedApiKeySnapshot|null} | ProductCatalogueOperation
  | z.input<typeof eveAttachmentOperation> | ThreadForemanOperation

/** Business actions execute on the app host, whose Workflow World owns task jobs. */
export async function productRpc<T>(scope:EveScope,operation:ProductOperation,signal?:AbortSignal):Promise<T> {
  const hosted = readEnv('MIKKA_EVE_HOST') === 'cloudflare'
  const origin = resolveInternalProductOrigin(hosted)
  const capability = hosted ? readEnv('MIKKA_EVE_PRODUCT_TOKEN') : undefined
  if (hosted && !capability) throw new Error('agentToolUnavailable')
  const response = await fetch(new URL('/mikka/api/internal/eve/tools',origin),{
    method:'POST',redirect:'error',headers:{...internalEveHeaders(scope),'content-type':'application/json',
      ...(capability ? {'x-mikka-product-capability':capability} : {})},
    body:JSON.stringify(operation),signal,
  })
  if (!response.ok) throw new Error('agentToolUnavailable')
  return await response.json() as T
}

export async function discoverProductCatalogue(scope: EveScope, binding: Pick<ProductCatalogueOperation, 'sessionId' | 'turnId'>,
  policy: Pick<DefinitionSnapshot, 'definition' | 'effectiveTools'> | null, runtime: HostedRuntimeSnapshot): Promise<ProductCatalogueEntry[]> {
  const result = await productRpc(scope, {
    ...binding,
    operation: 'catalogue', version: 1,
    policy: policy ? { effectiveTools: policy.effectiveTools, mailboxTools: snapshotMailboxTools(policy) } : null,
    runtime: { harness: runtime.harness, model: runtime.model, managed: runtime.modelSelection === undefined },
  })
  return productCatalogueResult.parse(result).entries as ProductCatalogueEntry[]
}

export async function validateEveChatAttachments(scope: EveScope, sessionId: string | undefined, ids: readonly string[], signal: AbortSignal) {
  if (!sessionId) throw new Error('attachmentChatRequired')
  if (ids.length > CHAT_FILE_MAX_COUNT) throw new Error('tooMany')
  const fileIds = eveAttachmentOperation.shape.fileIds.safeParse(ids)
  if (!fileIds.success) throw new Error('notFound')
  const result = eveAttachmentResult.parse(await productRpc(scope, {
    operation: 'validateChatAttachments', version: 1, sessionId, fileIds: fileIds.data,
  }, signal))
  if (result.status === 'rejected') throw new Error(result.code)
}
