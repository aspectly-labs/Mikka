import 'server-only'
import { isCloudEdition } from './edition'
import { SELF_HOSTED_DEFAULT_CATALOG_ID } from './model-gateway/config'
import { managedSearchRoute } from './model-gateway/provider-config'
import type { CatalogModel } from './model-catalog'
import { modelCatalog } from './model-catalog-server'

/** Only the administrator's alias is eligible on a self-hosted server. Both editions require a quote. */
export async function creditsModels() {
  const models = await modelCatalog()
  const cloud = isCloudEdition()
  return models.filter(model => model.pricing && (cloud ? model.id !== SELF_HOSTED_DEFAULT_CATALOG_ID : model.id === SELF_HOSTED_DEFAULT_CATALOG_ID))
}

export async function creditsModel(id: string) {
  return (await creditsModels()).find(model => model.id === id)
}

export async function managedSearchBackend(modelId: string, currentOffer?: CatalogModel) {
  const route = managedSearchRoute(modelId)
  if (!route) return
  const offer = currentOffer ?? await creditsModel(modelId)
  if (offer?.id === modelId && offer.vendor === route.backend && offer.tags.includes('web-search')) return route.backend
}
