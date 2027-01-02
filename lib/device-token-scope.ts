import { readJsonBodyResult } from './primitives/http-body'

/** Fail closed for a cloud credential: it may only register its pre-created
 * device, use that device's daemon routes, and report runs pinned to it. */
export async function cloudDeviceScopeAllows(request: Request, deviceId: string, runBelongs: (runId: string, deviceId: string) => Promise<boolean>): Promise<boolean> {
  let path = new URL(request.url).pathname
  if (path === '/mikka' || path.startsWith('/mikka/')) path = path.slice('/mikka'.length)
  if (path === '/v1/devices/register') {
    if (request.method !== 'POST') return false
    const body = await readJsonBodyResult(request.clone())
    const data = body.ok ? body.value : null
    return typeof data === 'object' && data !== null && 'deviceId' in data && (data as { deviceId?: unknown }).deviceId === deviceId
  }
  const device = /^\/v1\/devices\/([^/]+)\/(.+)$/.exec(path)
  if (device) {
    if (device[1] !== deviceId) return false
    const tail = device[2]
    if (/^(?:report|repos|runs|commands|commands\/ack|gateway|computer|github-token|fs\/requests(?:\/[^/]+)?)$/.test(tail)) return true
    const subscriptionLease = /^runs\/([^/]+)\/subscription-lease$/.exec(tail)
    if (subscriptionLease) return request.method === 'POST' && await runBelongs(subscriptionLease[1], deviceId)
    const nestedRun = /^runs\/([^/]+)\/(?:claim|subscription|attachments\/[0-9a-f-]{36})$/.exec(tail)
    return nestedRun ? await runBelongs(nestedRun[1], deviceId) : false
  }
  const run = /^\/v1\/runs\/([^/]+)(?:\/(?:events|complete|checkpoint|tool-approval|policy-snapshot|screen|captures(?:\/[0-9a-f-]{36}(?:\/complete)?)?))?$/.exec(path)
  return run ? await runBelongs(run[1], deviceId) : false
}
