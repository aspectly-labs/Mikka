import 'server-only'
import { isCloudEdition } from './edition'
import { SELF_HOSTED_DEFAULT_CATALOG_ID } from './model-gateway/config'
import { defaultModelConfigured } from './default-model-config'
import type { CatalogModel } from './model-catalog'

/**
 * The models Mikka 额度 runs here (decision 2026-11-15-1900). Mikka Cloud:
 * the configured LiteLLM catalogue. A self-hosted server offers its default
 * LiteLLM alias.
 */
export async function creditsModels(ownerId?: string): Promise<CatalogModel[]> {
  if (isCloudEdition()) return (await import('./model-catalog-server')).modelCatalog()
  if (!(await (await import('./default-model')).defaultModelTarget(ownerId))) return []
  return [{ id: SELF_HOSTED_DEFAULT_CATALOG_ID, vendor: 'mikka', name: SELF_HOSTED_DEFAULT_CATALOG_ID,
    contextWindow: null, maxTokens: null, pricing: null, tags: [], reasoning: [] }]
}

/** Whether a Mikka 额度 pick names a model this server offers. */
export async function creditsModelOffered(model: string, ownerId?: string): Promise<boolean> {
  return (await creditsModels(ownerId)).some(item => item.id === model)
}

/** A review should retry an unknown credits route, not try billing on a
 * syntactic model ID. Its local default alias has a separate positive proof. */
export async function observeReviewCreditsOffer(model: string, refreshCatalogue = false) {
  if (!isCloudEdition()) {
    // Community offers only its configured default, just like the picker.
    return model === SELF_HOSTED_DEFAULT_CATALOG_ID && defaultModelConfigured()
      ? () => !isCloudEdition() && defaultModelConfigured() : undefined
  }
  const { modelCatalog, observeCachedGatewayCatalogueOffer } = await import('./model-catalog-server')
  // Background review may be the first request in this hosted process. Reuse
  // the existing metadata request and retry cache, not its unverified fallback.
  if (refreshCatalogue) await modelCatalog()
  const offer = observeCachedGatewayCatalogueOffer(model)
  return offer ? () => isCloudEdition() && offer() : undefined
}
