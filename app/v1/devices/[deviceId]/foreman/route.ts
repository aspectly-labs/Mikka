import { deviceForemanRequest, deviceForemanResponses } from '@mikka/protocol/device'
import { ActionFailureError } from '@/lib/action-error'
import { authenticateDevice, ownsDevice, tokenActsAsDevice } from '@/lib/device-link'
import { withDeviceRoute } from '@/lib/device-route'
import { withRequestLog } from '@/lib/request-log'
import { RouteResponse } from '@/lib/server-runtime/server'
import { relayForeman } from '@/lib/threads/device-relay'

const json = (body: unknown, status=200) => RouteResponse.json(body,{status,headers:{'Cache-Control':'private, no-store'}})

async function handlePOST(request:Request,{params}:{params:Promise<{deviceId:string}>}) {
  const caller=await authenticateDevice(request)
  if(!caller) return json({error:'Unauthorized'},401)
  const {deviceId}=await params
  if(caller.scopeDeviceId || caller.removingDeviceId || !await tokenActsAsDevice(caller,deviceId))
    return json({error:'Unknown device.'},404)
  const device=await ownsDevice(deviceId,caller.userId)
  if(!device) return json({error:'Unknown device.'},404)
  let body: unknown
  try { body = await request.json() }
  catch { return json({error:'Invalid JSON.'},400) }
  const parsed=deviceForemanRequest.safeParse(body)
  if(!parsed.success) return json({error:'Invalid request.'},400)
  const action=parsed.data
  if(!device.enabled) {
    if(action.action==='next') return json({job:null})
    if(action.action==='check') return json({active:false})
    if(action.action==='finish') return json({accepted:false})
    if(action.model!==null) return json({error:'Device disabled.'},409)
  }
  try {
    const reply=await relayForeman({ownerId:caller.userId,tokenId:caller.tokenId,deviceId},action)
    return json(deviceForemanResponses[action.action].parse(reply))
  } catch(error) {
    if(error instanceof ActionFailureError) return json({error:error.code},409)
    throw error
  }
}

export const POST=withRequestLog('/v1/devices/[deviceId]/foreman',withDeviceRoute(handlePOST))
