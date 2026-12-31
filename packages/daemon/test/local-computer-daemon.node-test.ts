import { connect } from 'node:net'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Daemon } from '../src/main'
import { MemoryServer } from './memory-server'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { blueprintGrant, gatewayCredential, makeRepo } from './helpers'
import { createLogger } from '../src/log'
import { defaultRunPolicy } from '@mikka/protocol'
import { daemonTestMode } from '@mikka/protocol/repository'
import { test } from 'node:test'
test('actual daemon injects local authority and closes its own socket on stop', { timeout: 45000 }, async t => {
// This entry uses node:test, so it does not inherit vitest's isolated file-origin
// setting. The caller must opt in; production admission remains unchanged.
assert.ok(daemonTestMode(process.env), 'Temporary repository fixture requires NODE_ENV=test and MIKKA_TEST_MODE=1 outside production')
const root=mkdtempSync(join(tmpdir(),'pr161-host-')),bin=join(root,'cua-driver')
writeFileSync(bin,'#!/bin/sh\necho cua-driver 0.38.0\n');chmodSync(bin,0o700)
const oldPath=process.env.PATH
const restorePath=()=>{if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath}
t.after(()=>{restorePath();console.info(`Retained local computer daemon fixture: ${root}`)})
process.env.PATH=root+':'+(oldPath??'/usr/bin:/bin')
const device=randomUUID(),repoId=randomUUID(),botId=randomUUID(),workspaceId=randomUUID()
const server=new MemoryServer(device),repo=await makeRepo()
console.info(`Retained local computer daemon repository: ${repo}`)
server.addRepo(device,{repoId,name:'fixture',path:repo})
const authority={botId,workspaceId,ownerId:'owner',permission:'allow' as const}
const link=Object.assign(server.link(),{localComputerAuthority:async()=>authority})
// This configuration-only fake CLI needs the same scoped admission contract
// as production, without granting any real tool action or invoking a driver.
link.prepareRunToolApproval=async(assignment,signal,check)=>{
 const gate=new ToolApprovalGate(assignment.runId,{
  isLive:currentRunId=>{
   if(currentRunId!==assignment.runId||signal.aborted)return false
   try{check();return true}catch{return false}
  },
 })
 const abort=()=>gate.revoke()
 gate.onRevoke(()=>signal.removeEventListener('abort',abort))
 if(signal.aborted)gate.revoke()
 else signal.addEventListener('abort',abort,{once:true})
 return gate
}
const runId=server.queueRun(device,{issueId:randomUUID(),repoId,baseBranch:'main',harness:'codex',blueprint:blueprintGrant(),modelCredential:gatewayCredential('openai'),prompt:'COMPUTER_CONFIG_TEST',localComputer:authority,policy:{...defaultRunPolicy(),permissions:{...defaultRunPolicy().permissions,computer_use:'allow'}}})
let pipe = ''
const daemon=await new Daemon({dataDir:join(root,'daemon'),flavor:'dev',link,credential:'synthetic',harnesses:[{harness:'codex',installed:true,version:'fixture'}],harnessBinaries:{codex:resolve('test/fakes/fake-codex.mjs')},quotaSource:null,log:createLogger({level:'silent'})}).start()
try {
 await daemon.syncWithServer()
 let text=''
 for(let i=0;i<200;i++){
   text=(server.streams.get(runId)??[]).filter((c:any)=>c.type==='text-delta').map((c:any)=>c.delta).join('')
   if(text.includes('computer'))break
   const run=server.runs.get(runId)
   assert.notEqual(run?.state,'failed',run?.completion?.report.summary ?? run?.patches.at(-1)?.error ?? 'Daemon failed before the adapter emitted its computer configuration')
   await new Promise(r=>setTimeout(r,25))
 }
 assert.ok(text.includes('computer'),'Daemon did not emit the adapter computer configuration before the deadline')
 const computer=JSON.parse(text).computer
 assert.equal(computer.command,process.execPath)
 assert.equal(computer.args.length,3)
 assert.equal(computer.args[0],resolve('src/agents/mikka-mcp.mjs'))
 assert.equal(computer.args[1],'--pipe')
 assert.equal(typeof computer.args[2],'string')
 assert.ok(computer.args[2].length>0)
 assert.equal(JSON.stringify(computer).includes('cua-driver'),false)
 pipe=computer.args[2]
 console.log(JSON.stringify({actualDaemon:true,actualCodexAdapter:true,syntheticHarness:true,localGrantInjected:true,driverNotExposed:true,runId}))
} finally { await daemon.stop();restorePath() }

const refused=await new Promise<NodeJS.ErrnoException>((resolve,reject)=>{const socket=connect(pipe);socket.once('error',resolve);socket.once('connect',()=>{socket.destroy();reject(new Error('Local computer session socket still listening after stop'))});socket.setTimeout(2000,()=>{socket.destroy();reject(new Error('Session socket close check timed out'))})})
assert.ok(refused.code==='ENOENT'||refused.code==='ECONNREFUSED',`Expected closed socket error, got ${refused.code}`)
})
