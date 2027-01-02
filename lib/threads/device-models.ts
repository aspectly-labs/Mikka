import 'server-only'
import type { Pool } from 'pg'
import { storedForemanDevice, readDeviceModels, saveDeviceModel, type DeviceRow, type DeviceModelOwner as Owner } from '../tenant-data/device-turns'
import { ActionFailureError } from '../action-error'
import { NO_MODEL, type BotModelMenu } from '../bot-model-menu-view'
import { accountDisplayLabels } from '../model-account-labels'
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
  const {rowCount}=await pool.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM device_foremen f JOIN devices d ON d.id=f.device_id
      AND d."ownerId"=f.owner_id AND d.kind='local' AND d."removedAt" IS NULL WHERE f.owner_id=$1)
    OR EXISTS (SELECT 1 FROM bot_device_models WHERE owner_id=$1 AND bot_id=$2)`, [ownerId,botId])
  return Boolean(rowCount)
}

async function hasExplicitHostedPreference(client: Pick<Pool,'query'>, scope: Owner, botId: string) {
  const saved = await botModelPreference(client, scope, botId)
  return Boolean(saved.unavailable || saved.selected || saved.key)
}

/** Whether a Bot's default Foreman route is a local Device Foreman rather than an explicitly hosted Bot. */
export async function botUsesDeviceForeman(client: Pick<Pool,'query'>, scope: Owner, botId: string): Promise<boolean> {
  const rows = await readDeviceModels(client, scope, botId)
  const first = rows[0]
  if (!first) return Boolean(await storedForemanDevice(client, scope, botId))
  if (first.picked) return true
  return !(await hasExplicitHostedPreference(client, scope, botId))
}

export type ForemanHost =
  | { kind:'hosted' }
  | { kind:'device'; deviceId:string; optionId:string | null }
  | { kind:'worker'; deviceId:string | null }

/** A hosted Foreman has its own account. A Worker can anchor the first
 * local turn, but only a private Foreman turn binds an exact local model.
 * An empty list keeps an unavailable device blocked. */
async function eligibleDevices(scope:Owner, botId:string, host?:ForemanHost, client: Pick<Pool,'query'> = pool) {
  if (host?.kind === 'hosted') return null
  const rows = await readDeviceModels(client,scope,botId)
  const eligible = host ? rows.filter(row => row.id === host.deviceId) : rows
  // The first private turn may use its hosted Bot when another, unrelated
  // computer is paired. A saved local choice remains binding if unavailable.
  if (eligible.length || host?.kind === 'device') return { rows: eligible }
  const unavailableDeviceId = await storedForemanDevice(client,scope,botId)
  return unavailableDeviceId ? { rows: [], unavailableDeviceId } : null
}

/** Check the same unavailable selection under the admission transaction.
 * A draft from before removal or a different device's prompt cannot replace it. */
export async function assertHostedStart(client: Pick<Pool,'query'>, scope: Owner, botId: string, expected?: string) {
  const local = await eligibleDevices(scope,botId,undefined,client)
  if (local?.rows.length || local?.unavailableDeviceId !== expected)
    throw new ActionFailureError('threadModelUnavailable')
}

const optionId = (deviceId:string,model:string) => 'device:'+deviceId+':'+model
async function selected(scope:Owner, botId:string, rows:DeviceRow[], id?: string | null) {
  const first = rows[0]
  if (!first || id === null) return null
  if (id === undefined && !first.picked && await hasExplicitHostedPreference(pool, scope, botId)) return null
  const key=id??(first.picked && first.preferred ? optionId(first.picked,first.preferred) : optionId(first.id,first.model))
  for(const device of rows) {
    const model=device.models.find(name=>optionId(device.id,name)===key)
    if(model) return {device,model}
  }
  return null
}

/** Local execution is explicit. Never silently replace an unavailable device
 * with a subscription or a hosted provider. */
export async function deviceModelMenu(scope:Owner, botId:string,
  { host, save }: { host?:ForemanHost; save?:string } = {}): Promise<BotModelMenu|null> {
  const local = await eligibleDevices(scope,botId,host)
  const rows = local?.rows
  if (!rows?.length) {
    if (save?.startsWith('device:')) throw new ActionFailureError('threadModelUnavailable')
    if (!local || save) return null
    const current = { ...NO_MODEL, chosen: true }
    if (!host && local.unavailableDeviceId) current.unavailableDeviceId = local.unavailableDeviceId
    return { current, groups: [] }
  }
  const id = host?.kind === 'device' ? host.optionId : save
  const pick = await selected(scope,botId,rows,id)
  if(save) {
    if(!pick?.device.available)throw new ActionFailureError('threadModelUnavailable')
    const result=await saveDeviceModel(pool,scope,botId,pick.device.id,pick.model)
    if(result.rowCount!==1)throw new ActionFailureError('threadModelUnavailable')
  }
  const labels=accountDisplayLabels(rows.map(row=>[row.id,row.name] as const))
  const option=(row:DeviceRow,model:string)=>({
    id:optionId(row.id,model),provider:'local',modelId:model,name:model,available:row.available,
    route:{source:'device' as const,connectionId:row.id,label:labels.get(row.id)!},
  })
  return {
    current:pick ? {...option(pick.device,pick.model),kind:'device',chosen:Boolean(id || rows[0].picked)} :
      {...NO_MODEL,chosen:true},
    groups:rows.map(row=>({kind:'device',options:row.models.map(model=>option(row,model))})),
  }
}

export async function deviceModelForTurn(scope: Owner, botId:string, settings:ForemanSettings, host?: ForemanHost,
  expectedUnavailableDeviceId?: string) {
  const local = await eligibleDevices(scope,botId,host)
  if (!host && local?.unavailableDeviceId !== expectedUnavailableDeviceId)
    throw new ActionFailureError('threadModelUnavailable')
  const rows = local?.rows
  if (!rows || (!host && expectedUnavailableDeviceId && settings.foremanModel)) {
    if (settings.foremanModel?.id.startsWith('device:')) throw new ActionFailureError('threadModelUnavailable')
    return null
  }
  const id = settings.foremanModel?.id ?? (host?.kind === 'device' ? host.optionId : undefined)
  const pick = await selected(scope,botId,rows,id)
  if(!pick?.device.available || settings.foremanModel?.effort)
    throw new ActionFailureError('threadModelUnavailable')
  settings.foremanModel={id:optionId(pick.device.id,pick.model)}
  return {deviceId:pick.device.id,model:pick.model}
}
