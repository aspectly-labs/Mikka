import { modelKeyOf } from './model-capabilities'
import { isCatalogId } from './model-catalog'
import { sourceId, type OrderEntry } from './model-order-plan'

function nativeProvider(provider: string) {
  switch (provider) {
    case 'claude': case 'anthropic': return 'anthropic'
    case 'codex': case 'openai': return 'openai'
    case 'deepseek': return 'deepseek'
    case 'kimi': case 'moonshot': case 'moonshotai': return 'kimi'
  }
}

export function catalogueNativeProvider(model: string) {
  return isCatalogId(model) ? nativeProvider(model.slice(0, model.indexOf('/'))) : undefined
}

type NativeProvider = NonNullable<ReturnType<typeof nativeProvider>>

function modelInNamespace(model: string, provider: NativeProvider) {
  const slash = model.indexOf('/')
  if (slash >= 0 && catalogueNativeProvider(model) !== provider) return
  const bare = model.slice(slash + 1)
  return provider === 'anthropic' && bare.startsWith('claude-') ? modelKeyOf(bare, provider) : bare
}

/** The advertised id is the execution id. Either side can use a provider's
 * bare or qualified spelling; no other vendor or dated release is inferred. */
export function matchesModelRouteOffer(requested: string, provider: string, offered: string) {
  if (offered === requested) return true
  const native = nativeProvider(provider)
  if (!native) return false
  const wanted = modelInNamespace(requested, native)
  return wanted !== undefined && wanted === modelInNamespace(offered, native)
}

type ModelRoute = Pick<OrderEntry, 'harness' | 'model' | 'source'>

/** Re-observe an equivalent model on the same Agent and credential. A name
 * change is not a credential change, and a different key is never a match. */
export function currentModelRouteOffer<T extends ModelRoute & { provider: string }>(
  saved: ModelRoute, candidates: readonly T[], preferred = saved.model) {
  const matches = (offer: T) => offer.harness === saved.harness &&
    offer.source.kind === saved.source.kind && sourceId(offer.source) === sourceId(saved.source) &&
    matchesModelRouteOffer(saved.model, offer.provider, offer.model)
  return candidates.find(offer => offer.model === preferred && matches(offer)) ??
    (preferred !== saved.model ? candidates.find(offer => offer.model === saved.model && matches(offer)) : undefined) ??
    candidates.find(matches)
}

/** An unrelated preset cannot prove (or prevent confirming) a qualified
 * offer. An authorized custom proxy may still advertise that exact id. */
export function canObserveModelRouteOffer(model: string, provider: string, reported: readonly string[] = []) {
  if (!isCatalogId(model)) return true
  const native = catalogueNativeProvider(model)
  return (native !== undefined && native === nativeProvider(provider)) || provider === 'custom' || reported.includes(model)
}
