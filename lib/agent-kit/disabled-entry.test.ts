import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
let effects=0
const forbidden=()=>{effects++;throw new Error('Unexpected authority, database or provider access')}
const stub=(path:string,namedExports:Record<string,unknown>)=>mock.module(new URL(path,import.meta.url).href,{namedExports})
stub('./service.ts',{agentKitEnabled:()=>false,agentKitDefaults:forbidden,agentScope:forbidden,agentScopeWithBotMetadata:forbidden,agentKitStore:new Proxy({},{get:()=>forbidden})})
stub('../subscription-runtime.ts',{authorizeSubscriptionWorkspace:forbidden,subscriptionRuntime:forbidden})
stub('../coordinator/bot-instructions.ts',{botInstructions:forbidden,formatBotInstructions:forbidden})
stub('../coordinator/instructions.ts',{COORDINATOR_INSTRUCTIONS:'synthetic host'})
stub('../../workflows/coordinator/tool-scope.ts',{assertNativeToolScope:forbidden})
test('disabled execution entry returns before scope, binding or model access',async()=>{
  const {beginAgentExecution}=await import('../../workflows/coordinator/agent-kit-steps')
  assert.equal(await beginAgentExecution('synthetic-owner','20000000-0000-4000-8000-0000000c0de1','synthetic-workflow:0'),null)
  assert.equal(effects,0)
})
