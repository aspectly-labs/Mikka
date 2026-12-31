import assert from 'node:assert/strict'
import {test,before,mock} from 'node:test'
import {randomUUID} from 'node:crypto'
import { overrideDeploymentSwitch } from '@/lib/deployment-switches'
const intake=mock.fn(async()=>({task:{stage:'execute',status:'pending'}}))
mock.module('@/workflows/coordinator/steps',{namedExports:{intakeFactoryRequest:intake,listFactoryRequestsScoped:async()=>[],readFactoryTask:async()=>({}),resolveFactoryTaskScoped:async()=>({})}})
mock.module('@/workflows/coordinator/agent-kit-steps',{namedExports:{}})
mock.module('@/lib/composio-actions',{namedExports:{createComposioAITools:()=>({}),createGoogleAITools:()=>({})}})
let registry:typeof import('@/workflows/coordinator/tools')
before(async()=>{registry=await import('@/workflows/coordinator/tools')})
test('Bot dispatch tools describe work only. Workers and subscriptions are controlled by the owner',()=>{
 const tools=registry.coordinatorTools('owner',randomUUID(),undefined,{computerEnabled:true,switches:{issueTools:true,factoryRouting:true,factoryLifecycle:true}})
 assert.equal(tools.bind_bot_subscription,undefined)
 const issueId=randomUUID()
 for(const name of ['dispatch_run','dispatch_bot_computer','dispatch_factory_task']){
  const schema=tools[name]!.inputSchema as unknown as {safeParse:(value:unknown)=>{success:boolean}}
  const input=name==='dispatch_factory_task'
   ? {binding:{taskId:randomUUID(),issueId,attemptId:randomUUID(),revision:1,candidateId:null},deviceRepoId:randomUUID()}
   : {issueId,needsSpec:true}
  assert.equal(schema.safeParse(input).success,true,name)
  for(const override of [{profileId:randomUUID()},{plannerId:'default'},{agentId:randomUUID()},{target:'cloud'},
    {harness:'codex'},{model:{harness:'codex'}},{connectionId:randomUUID()},{defaultOnly:true}])
   assert.equal(schema.safeParse({...input,...override}).success,false,name)
 }
})
test('actual tool adapter keeps host owner/Bot/scope and requires both rollout flags',async()=>{
 const old=process.env.MIKKA_FACTORY_ROUTING_ENABLED
 try{
 process.env.MIKKA_FACTORY_ROUTING_ENABLED='0';overrideDeploymentSwitch('issueTools',true)
 assert.equal(registry.coordinatorTools('owner','bot').intake_factory_request,undefined)
 process.env.MIKKA_FACTORY_ROUTING_ENABLED='1';overrideDeploymentSwitch('issueTools',false)
 assert.equal(registry.coordinatorTools('owner','bot').intake_factory_request,undefined)
 overrideDeploymentSwitch('issueTools',true)
 const scope={holder:'host',turnId:'turn',callId:'call'},input={title:'Task',body:'',sourceEventId:randomUUID(),rationale:'User asked',missingInformation:[],missingPermissions:[],needsSpec:false}
 await registry.coordinatorTools('owner','bot',scope).intake_factory_request!.execute!(input,{toolCallId:'sdk-call',messages:[],context:{}})
 assert.deepEqual(intake.mock.calls[0].arguments,['owner',input,scope,'bot'])
 type Execution=NonNullable<NonNullable<Parameters<typeof registry.coordinatorTools>[3]>['execution']>
 const execution={id:'execution',snapshot:{effectiveTools:['get_issue']}} as unknown as Execution
 assert.deepEqual(Object.keys(registry.coordinatorTools('owner','bot',scope,{execution})),['get_issue'])
 }finally{overrideDeploymentSwitch('issueTools',undefined);if(old===undefined)delete process.env.MIKKA_FACTORY_ROUTING_ENABLED;else process.env.MIKKA_FACTORY_ROUTING_ENABLED=old}
})
