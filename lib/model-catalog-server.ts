import 'server-only'
import { causeFields, CodedError } from '@mikka/protocol/coded-error'
import { managedSearchRoute } from './model-gateway/provider-config'
import { gatewayLiteLlm } from './model-gateway/config'
import { catalogModel, parseGatewayModel, type CatalogModel } from './model-catalog'

let pending: Promise<CatalogModel[]> | undefined

/** Concurrent readers can share a request. Only the Gateway can offer a model or a price. */
export function modelCatalog(fetcher: typeof fetch = fetch): Promise<CatalogModel[]> {
  return pending ??= read(fetcher).finally(() => { pending = undefined })
}

export async function managedSearchBackend(modelId: string) {
  const route = managedSearchRoute(modelId)
  if (!route) return
  const offer = catalogModel(modelId, await modelCatalog())
  if (offer?.pricing && offer.vendor === route.backend && offer.tags.includes('web-search')) return route.backend
}

async function read(fetcher: typeof fetch): Promise<CatalogModel[]> {
  const config = gatewayLiteLlm()
  if (!config) return []
  try {
    const response = await fetcher(config.url + '/v1/mikka/catalog', {
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json', authorization: 'Bearer ' + config.masterKey },
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok) throw new CodedError(`gateway_models_${response.status}`)
    const { data } = await response.json() as { data: unknown[] }
    return data.map(parseGatewayModel).filter((model): model is CatalogModel => model !== null)
  } catch (error) {
    console.warn('model catalog read failed', { causes: causeFields(error) })
    return []
  }
}
