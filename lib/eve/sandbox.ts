import { defineSandboxProvider, type SandboxPrepareContext, type SandboxSessionContext, type SandboxSessionEndOptions } from 'eve/sandbox/provider'
import { z } from 'zod'
import { eveScopeSchema,scopeFromAuth } from './scope'
import { threadForeman } from './foreman/session'
import { emptyScratchSnapshot,scratchConnection,type ScratchSnapshot } from './sandbox-filesystem'
import type { ScratchIdentity,ScratchStore } from './sandbox-store'

type Artifact={version:1;templateKey:string;snapshot:ScratchSnapshot}
type State={version:1;sessionId:string;scope:z.infer<typeof eveScopeSchema>}
const stateSchema=z.object({version:z.literal(1),sessionId:z.string().min(1),scope:eveScopeSchema}).strict()
function identity(ctx:SandboxSessionContext,state?:Readonly<State>):ScratchIdentity {
  if(state) {
    const saved=stateSchema.parse(state)
    if(saved.sessionId!==ctx.session.id)throw new Error('workspaceAccessDenied')
    const auth=ctx.session.auth.current??ctx.session.auth.initiator
    if(auth&&JSON.stringify(scopeFromAuth(auth))!==JSON.stringify(saved.scope))throw new Error('workspaceAccessDenied')
    return {sessionId:saved.sessionId,scope:saved.scope}
  }
  return {sessionId:ctx.session.id,scope:scopeFromAuth(ctx.session.auth.current??ctx.session.auth.initiator)}
}

/** Public provider implementation: portable JSON preparation and the existing
 * application database replace machine-local template directories. */
export function createPortableScratchProvider(getStore:()=>Promise<ScratchStore>) {
  const connect=(id:ScratchIdentity)=>scratchConnection(async work=>(await getStore()).mutate(id,undefined,work))
  return {
    async prepare(ctx:SandboxPrepareContext):Promise<Artifact> {
      let snapshot=emptyScratchSnapshot()
      const connection=scratchConnection(async work=>{const result=await work(snapshot);snapshot=result.snapshot ?? snapshot;return result.value})
      try {await ctx.populate(connection)}finally {await connection.close?.()}
      return {version:1,templateKey:ctx.templateKey({version:1,engine:'just-bash-3.6.0'}),snapshot}
    },
    async start(ctx:SandboxSessionContext,_options:undefined,artifact:Readonly<Artifact>) {
      if(artifact.version!==1||artifact.snapshot.version!==1)throw new Error('operationBindingConflict')
      const id=identity(ctx),store=await getStore()
      await store.mutate(id,artifact.snapshot,async()=>({value:undefined}))
      return {connection:connect(id),state:{version:1 as const,...id}}
    },
    async resume(ctx:SandboxSessionContext,_artifact:Readonly<Artifact>,state:Readonly<State>) {
      const id=identity(ctx,state)
      await (await getStore()).mutate(id,undefined,async()=>({value:undefined}))
      return connect(id)
    },
    async onSessionEnd(ctx:SandboxSessionContext,state:Readonly<State>|null,_options:SandboxSessionEndOptions) {
      // Eve calls cleanup even when a session never acquired a sandbox.
      if(!state&&!ctx.session.auth.current&&!ctx.session.auth.initiator)return
      const id=identity(ctx,state??undefined)
      await (await getStore()).remove(id)
    },
  }
}
function scratchProvider() {
  return createPortableScratchProvider(async () => {
    const [{ pool, withDatabaseClient }, { assertEveScope }, { scratchStore }] = await Promise.all([
      import('../db'), import('./scope'), import('./sandbox-store'),
    ])
    return scratchStore(pool, (scope, tx) => withDatabaseClient(tx, () => assertEveScope(scope)))
  })
}

async function factoryProvider(ctx: SandboxSessionContext) {
  const { eveFactorySessionAuth } = await import('./factory/session')
  if (!eveFactorySessionAuth(ctx.session.auth.current ?? ctx.session.auth.initiator)) return null
  return (await import('./factory/sandbox')).createEveFactorySandboxProvider()
}

type FactoryProvider = ReturnType<typeof import('./factory/sandbox').createEveFactorySandboxProvider>
type FactoryState = Parameters<FactoryProvider['resume']>[2]

export const PortableScratchSandbox = defineSandboxProvider({
  name: 'mikka-just-bash',
  environment() {
    const scratch = scratchProvider()
    return {
      prepare: scratch.prepare,
      async start(ctx: SandboxSessionContext, options: undefined, artifact: Readonly<Artifact>) {
        const factory = await factoryProvider(ctx)
        return factory ? factory.start(ctx, options, { version: 2, kind: 'eve-factory' }) : scratch.start(ctx, options, artifact)
      },
      async resume(ctx: SandboxSessionContext, artifact: Readonly<Artifact>, state: Readonly<State | FactoryState>) {
        if ('runId' in state) {
          const factory = await factoryProvider(ctx)
          if (!factory) throw new Error('workspaceAccessDenied')
          return factory.resume(ctx, { version: 2, kind: 'eve-factory' }, state)
        }
        return scratch.resume(ctx, artifact, state)
      },
      async onSessionEnd(ctx: SandboxSessionContext, state: Readonly<State | FactoryState> | null, options: SandboxSessionEndOptions) {
        // A Foreman has no scratch identity. Eve also invokes this hook for
        // sessions that never started a sandbox.
        if (!state && threadForeman(ctx.session.auth.current ?? ctx.session.auth.initiator)) return
        const factory = await factoryProvider(ctx)
        if (state && 'runId' in state) {
          if (!factory) throw new Error('workspaceAccessDenied')
          return factory.onSessionEnd(ctx, state, options)
        }
        if (!state && factory) return factory.onSessionEnd(ctx, null, options)
        return scratch.onSessionEnd(ctx, state, options)
      },
    }
  },
})
