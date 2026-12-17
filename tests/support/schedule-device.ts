import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'

/** A genuinely registered device and connected workspace subscription. No provider calls. */
export async function scheduleDevice(pool: Pool,owner: string,ws: string) {
  const deviceId=randomUUID(),agentId=randomUUID(),connection=randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
    VALUES ($1,$2,'Fixture','local','laptop',true,now(),$3,now())`,[deviceId,owner,JSON.stringify([{harness:'codex',installed:true,subscriptionBroker:true,modelSlots:[{slot:'gpt-5.5',model:'gpt-5.5',name:'gpt-5.5'}]}])])
  await pool.query(`INSERT INTO agents(id,"userId","deviceId",harness,name) VALUES($1,$2,$3,'codex',$4)`,[agentId,owner,deviceId,'fixture-'+agentId.slice(0,8)])
  await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
     VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'test-only',$6,$7)`,[connection,owner,ws,'fixture-'+connection,'a'.repeat(64),
     JSON.stringify({revision:'1',models:['gpt-5.5']}),JSON.stringify({vendor:'codex',source:'official',status:'ok',plan:'Pro',observedAt:new Date().toISOString(),windows:[{kind:'five_hour',used:.2,resetsAt:null}]})])
  await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5.5')`,[randomUUID(),owner,ws,connection])
  return {kind:'device' as const,deviceId,agentId}
}
