import { modelKeyOf } from './model-capabilities'
import { isCatalogId } from './model-catalog'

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

/** A provider's own advertised id is the execution id, even when the
 * Gateway spells the same model differently. Never infer the vendor from
 * a model suffix, a custom proxy label, or the selected harness. */
export function matchesModelRouteOffer(requested: string, provider: string, offered: string) {
  if (offered === requested) return true
  const native = catalogueNativeProvider(requested)
  if (!native || native !== nativeProvider(provider)) return false
  const slash = offered.indexOf('/')
  if (slash >= 0 && catalogueNativeProvider(offered) !== native) return false
  const wanted = requested.slice(requested.indexOf('/') + 1)
  const actual = offered.slice(slash + 1)
  return native === 'anthropic' ? modelKeyOf(wanted, native) === modelKeyOf(actual, native) : wanted === actual
}

/** An unrelated preset cannot prove (or prevent confirming) a qualified
 * offer. An authorized custom proxy may still advertise that exact id. */
export function canObserveModelRouteOffer(model: string, provider: string, reported: readonly string[] = []) {
  const native = catalogueNativeProvider(model)
  return !native || native === nativeProvider(provider) || provider === 'custom' || reported.includes(model)
}
