import 'server-only'
import { isCloudEdition } from './edition'
import { SELF_HOSTED_DEFAULT_CATALOG_ID } from './model-gateway/config'
import type { CatalogModel } from './model-catalog'

/** Only the administrator's alias is eligible on a self-hosted server. Both editions require a quote. */
export async function creditsModels(catalogue?: readonly CatalogModel[]): Promise<CatalogModel[]> {
  const models = catalogue ?? await (await import('./model-catalog-server')).modelCatalog()
  const cloud = isCloudEdition()
  return models.filter(model => model.pricing && (cloud ? model.id !== SELF_HOSTED_DEFAULT_CATALOG_ID : model.id === SELF_HOSTED_DEFAULT_CATALOG_ID))
}

export async function creditsModel(id: string) {
  return (await creditsModels()).find(model => model.id === id)
}
