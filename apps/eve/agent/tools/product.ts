import { subscriptionCommand } from '../../../../lib/eve/subscription-command'
import { threadForeman } from '../../../../lib/eve/foreman/session'
import { defineDynamic } from 'eve/tools'
import { webSearch } from 'eve/tools/web_search'
import { turnModel, turnPolicy } from '../../../../lib/eve/runtime'
import { scopeFromAuth } from '../../../../lib/eve/scope'

/** Product actions keep their existing ownership, billing and audit boundaries. */
export default defineDynamic(async ctx => {
  if (threadForeman(ctx.session.auth.current) || subscriptionCommand(ctx.session.auth.current)) return {}
  const {evaluationForSession,evaluationNativeTools}=await import('../../../../lib/eve/evaluation-runtime')
  const evaluation=await evaluationForSession(ctx)
  if(evaluation)return evaluationNativeTools(evaluation)
  const scope = scopeFromAuth(ctx.session.auth.current)
  const policy = turnPolicy.get()
  const runtime = turnModel.get()!
  const binding = {sessionId:ctx.session.id,turnId:ctx.turn!.id}
  const [{ discoverProductCatalogue }, { createProductTool }] = await Promise.all([
    import('../../../../lib/eve/product-rpc'), import('../../../../lib/eve/product-tool'),
  ])
  const catalogue = await discoverProductCatalogue(scope,binding,policy,runtime)
  return Object.fromEntries(catalogue.map(definition => [definition.name,
    definition.name === 'web_search' && runtime.nativeWebSearchBackend
      ? webSearch({ provider: 'native' })
      : createProductTool(scope, { ...binding, runtime }, definition),
  ]))
})
