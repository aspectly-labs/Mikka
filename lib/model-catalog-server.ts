import 'server-only'
import { causeFields, CodedError } from '@mikka/protocol/coded-error'
import { z } from 'zod'
import { gatewayLiteLlm } from './model-gateway/config'
import { isCatalogId, parseGatewayModel, type CatalogModel } from './model-catalog'
import { COORDINATOR_MODEL, TITLE_MODEL } from './coordinator/model'
import { DECISION_MODEL } from './coordinator/decision'
import { WRITE_PLANNING_MODEL } from './operations/write-planning-model'

const assignments = z.object({
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  roles: z.partialRecord(z.enum([COORDINATOR_MODEL, TITLE_MODEL, WRITE_PLANNING_MODEL, DECISION_MODEL]), z.string().refine(isCatalogId)),
})
let pending: ReturnType<typeof read> | undefined

/** Concurrent readers can share a request. Only the Gateway can offer a model or a price. */
function catalog(fetcher: typeof fetch) {
  return pending ??= read(fetcher).finally(() => { pending = undefined })
}

export async function modelCatalog(fetcher: typeof fetch = fetch): Promise<CatalogModel[]> {
  return (await catalog(fetcher))?.models ?? []
}

export async function modelQuote(label: string) {
  const snapshot = await catalog(fetch)
  if (!snapshot) return
  const id = snapshot.roles.get(label)
  const model = snapshot.models.find(item => item.id === (id ?? label))
  if (model?.pricing) return { model, roleSelector: id && label + '@' + snapshot.revision }
}

async function read(fetcher: typeof fetch) {
  const config = gatewayLiteLlm()
  if (!config) return
  try {
    const response = await fetcher(config.url + '/v1/mikka/catalog', {
      // Paid quotes and the picker share this read. Allow the converter its 50-second cold start.
      signal: AbortSignal.timeout(60_000),
      headers: { accept: 'application/json', authorization: 'Bearer ' + config.masterKey },
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) throw new CodedError(`gateway_models_${response.status}`)
    const body = await response.json() as { data: Array<{ id?: unknown } | null> }
    // An unpriced or unusable second row still makes the allocation ambiguous.
    const groups = Map.groupBy(body.data, item => item?.id)
    const models = Array.from(groups.values()).flatMap(rows => rows.length === 1 ? parseGatewayModel(rows[0]) ?? [] : [])
    const mapping = assignments.safeParse(body).data
    return { models, roles: new Map(Object.entries(mapping?.roles ?? {})), revision: mapping?.revision }
  } catch (error) {
    console.warn('model catalog read failed', { causes: causeFields(error) })
  }
}
