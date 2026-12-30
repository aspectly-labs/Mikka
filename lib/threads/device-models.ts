import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import type { BotModelMenu } from '../bot-model-menu-view'
import { pool } from '../db'
import type { ForemanSettings } from './foreman-input'

type Owner = { ownerId: string; workspaceId: string }
type DeviceRow = {
  id: string; name: string; model: string; models: string[]; available: boolean
  picked: string | null; preferred: string | null
}

export async function registeredForemanModel(client: Pick<Pool,'query'>, ownerId:string, deviceId:string) {
  const result = await client.query<{model:string}>(`SELECT f.model FROM device_foremen f JOIN devices d
    ON d.id=f.device_id AND d."ownerId"=f.owner_id AND d.kind='local' AND d."removedAt" IS NULL
    WHERE f.device_id=$1 AND f.owner_id=$2`, [deviceId,ownerId])
  return result.rows[0]?.model ?? null
}

async function profiles(client: Pick<PoolClient,'query'>, scope:Owner, botId:string) {
  const result = await client.query<DeviceRow>(`SELECT f.device_id AS id,d.name,f.model,f.models,
      d.enabled AND d."removedAt" IS NULL AND f.seen_at>clock_timestamp()-interval '60 seconds' AS available,
      p.device_id AS picked,p.model AS preferred
    FROM device_foremen f JOIN devices d ON d.id=f.device_id AND d."ownerId"=f.owner_id AND d.kind='local'
    JOIN bots b ON b.id=$3 AND b."workspaceId"=$2 AND b."ownerId"=f.owner_id AND b."archivedAt" IS NULL
    LEFT JOIN bot_device_models p ON p.bot_id=b.id AND p.owner_id=f.owner_id AND p.workspace_id=b."workspaceId"
    WHERE f.owner_id=$1 ORDER BY f.configured_at,f.device_id`, [scope.ownerId,scope.workspaceId,botId])
  return result.rows
}

export async function hasDeviceForeman(ownerId:string) {
  const {rowCount}=await pool.query('SELECT 1 FROM device_foremen WHERE owner_id=$1 LIMIT 1',[ownerId])
  return Boolean(rowCount)
}

const optionId = (deviceId:string,model:string) => 'device:'+deviceId+':'+model
function selected(rows:DeviceRow[], id?: string) {
  const first=rows[0]
  if(!first)return null
  const key=id??(first.picked && first.preferred ? optionId(first.picked,first.preferred) : optionId(first.id,first.model))
  for(const device of rows) {
    const model=device.models.find(name=>optionId(device.id,name)===key)
    if(model) return {device,model}
  }
  return null
}

/** Local execution is explicit. Never silently replace an unavailable device
 * with a subscription or a hosted provider. */
export async function deviceModelMenu(scope:Owner, botId:string, save?:string): Promise<BotModelMenu|null> {
  const rows=await profiles(pool,scope,botId)
  if(!rows.length){
    if(save?.startsWith('device:')) throw new ActionFailureError('threadModelUnavailable')
    return null
  }
  const pick=selected(rows,save)
  if(save) {
    if(!pick?.device.available)throw new ActionFailureError('threadModelUnavailable')
    const result=await pool.query(`INSERT INTO bot_device_models(bot_id,owner_id,workspace_id,device_id,model)
      SELECT b.id,f.owner_id,b."workspaceId",f.device_id,$5 FROM bots b
      JOIN device_foremen f ON f.owner_id=b."ownerId" AND f.device_id=$4 AND $5=ANY(f.models)
      WHERE b.id=$1 AND b."ownerId"=$2 AND b."workspaceId"=$3 AND b."archivedAt" IS NULL
      ON CONFLICT(bot_id) DO UPDATE SET device_id=EXCLUDED.device_id,model=EXCLUDED.model
      WHERE bot_device_models.owner_id=EXCLUDED.owner_id AND bot_device_models.workspace_id=EXCLUDED.workspace_id`,
    [botId,scope.ownerId,scope.workspaceId,pick.device.id,pick.model])
    if(result.rowCount!==1)throw new ActionFailureError('threadModelUnavailable')
  }
  const option=(row:DeviceRow,model:string)=>({
    id:optionId(row.id,model),provider:'local',modelId:model,name:model,available:row.available,
    route:{source:'device' as const,connectionId:row.id,label:row.name},
  })
  return {
    current:pick ? {...option(pick.device,pick.model),kind:'device',chosen:true} :
      {id:'',name:'',modelId:'',provider:'',kind:'none',chosen:false,available:false},
    groups:rows.map(row=>({kind:'device',options:row.models.map(model=>option(row,model))})),
  }
}

export async function deviceModelForTurn(scope: Owner, botId:string, settings:ForemanSettings) {
  const rows=await profiles(pool,scope,botId)
  if(!rows.length && !settings.foremanModel?.id.startsWith('device:'))return null
  const pick=selected(rows,settings.foremanModel?.id)
  if(!pick?.device.available || settings.foremanModel?.effort)
    throw new ActionFailureError('threadModelUnavailable')
  if(settings.machine && (settings.machine.kind!=='device'||settings.machine.deviceId!==pick.device.id))
    throw new ActionFailureError('executionPlaceInvalid')
  settings.foremanModel={id:optionId(pick.device.id,pick.model)}
  settings.machine={kind:'device',deviceId:pick.device.id}
  return {deviceId:pick.device.id,model:pick.model}
}
