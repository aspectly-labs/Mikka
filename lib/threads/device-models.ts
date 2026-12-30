import 'server-only'
import type { Pool } from 'pg'
import { deviceChoiceStored, readDeviceModels, saveDeviceModel, type DeviceRow, type DeviceModelOwner as Owner } from '../tenant-data/device-turns'
import { ActionFailureError } from '../action-error'
import { NO_MODEL, type BotModelMenu } from '../bot-model-menu-view'
import { botModelPreference } from '../bot-model-choice'
import { pool } from '../db'
import type { ForemanSettings } from './foreman-input'

export async function registeredForemanModel(client: Pick<Pool,'query'>, ownerId:string, deviceId:string) {
  const result = await client.query<{model:string}>(`SELECT f.model FROM device_foremen f JOIN devices d
    ON d.id=f.device_id AND d."ownerId"=f.owner_id AND d.kind='local' AND d."removedAt" IS NULL
    WHERE f.device_id=$1 AND f.owner_id=$2`, [deviceId,ownerId])
  return result.rows[0]?.model ?? null
}

export async function hasDeviceForeman(ownerId:string, botId:string) {
  const {rowCount}=await pool.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM device_foremen WHERE owner_id=$1)
    OR EXISTS (SELECT 1 FROM bot_device_models WHERE owner_id=$1 AND bot_id=$2)`, [ownerId,botId])
  return Boolean(rowCount)
}

async function hasHostedChoice(scope: Owner, botId: string) {
  const saved = await botModelPreference(pool,scope,botId)
  return Boolean(saved.unavailable || saved.selected || saved.key)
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
  const rows=await readDeviceModels(pool,scope,botId)
  if(!rows.length){
    if(save?.startsWith('device:')) throw new ActionFailureError('threadModelUnavailable')
    if (!save && await deviceChoiceStored(pool, scope, botId)) return { current: { ...NO_MODEL, chosen: true }, groups: [] }
    return null
  }
  const pick = !save && !rows[0].picked && await hasHostedChoice(scope,botId) ? null : selected(rows,save)
  if(save) {
    if(!pick?.device.available)throw new ActionFailureError('threadModelUnavailable')
    const result=await saveDeviceModel(pool,scope,botId,pick.device.id,pick.model)
    if(result.rowCount!==1)throw new ActionFailureError('threadModelUnavailable')
  }
  const option=(row:DeviceRow,model:string)=>({
    id:optionId(row.id,model),provider:'local',modelId:model,name:model,available:row.available,
    route:{source:'device' as const,connectionId:row.id,label:row.name},
  })
  return {
    current:pick ? {...option(pick.device,pick.model),kind:'device',chosen:Boolean(save || rows[0].picked)} :
      {...NO_MODEL,chosen:true},
    groups:rows.map(row=>({kind:'device',options:row.models.map(model=>option(row,model))})),
  }
}

export async function deviceModelForTurn(scope: Owner, botId:string, settings:ForemanSettings) {
  const rows=await readDeviceModels(pool,scope,botId)
  if (!rows.length && !settings.foremanModel?.id.startsWith('device:')) {
    if (!settings.foremanModel && await deviceChoiceStored(pool,scope,botId)) throw new ActionFailureError('threadModelUnavailable')
    return null
  }
  if (!settings.foremanModel && !rows[0]?.picked && await hasHostedChoice(scope,botId))
    throw new ActionFailureError('threadModelUnavailable')
  const pick=selected(rows,settings.foremanModel?.id)
  if(!pick?.device.available || settings.foremanModel?.effort)
    throw new ActionFailureError('threadModelUnavailable')
  if(settings.machine && (settings.machine.kind!=='device'||settings.machine.deviceId!==pick.device.id))
    throw new ActionFailureError('executionPlaceInvalid')
  settings.foremanModel={id:optionId(pick.device.id,pick.model)}
  settings.machine={kind:'device',deviceId:pick.device.id}
  return {deviceId:pick.device.id,model:pick.model}
}
