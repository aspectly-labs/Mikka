import { boundedBytes } from '@mikka/protocol/bounded-json'
import { drainResponseBody } from './primitives/cleanup'

/** Total wire budget of a device report (deviceReportSchema): harnesses,
 * quotas and command receipts, with room to spare. */
export const DEVICE_REPORT_MAX_BODY_BYTES = 1024 * 1024

export type ReportBody = { ok: true; value: unknown } | { ok: false; status: 413 }

/** Must wrap withDeviceRoute: device authentication can update lastUsedAt.
 * Oversized requests must not enter even that database-writing boundary. */
export function withDeviceReportBody<Args extends unknown[]>(handler: (request: Request, value: unknown, ...args: Args) => Promise<Response>) {
  return async (request: Request, ...args: Args): Promise<Response> => {
    const body = await readDeviceReportBody(request)
    if (!body.ok) return Response.json({ error: 'Report too large.' }, { status: body.status, headers: { 'Cache-Control': 'private, no-store' } })
    return handler(request, body.value, ...args)
  }
}

/** Count the actual stream before JSON parsing or any report mutation.
 * Content-Length is only an early rejection hint, never the size authority.
 * Invalid JSON/read failures retain the route's existing invalid-body result. */
export async function readDeviceReportBody(request: Request): Promise<ReportBody> {
  const declared = request.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > DEVICE_REPORT_MAX_BODY_BYTES) {
    void drainResponseBody(request, 'device-report.body.cancel')
    return { ok: false, status: 413 }
  }
  if (!request.body) return { ok: true, value: null }

  try {
    const bytes = await boundedBytes(request.body, DEVICE_REPORT_MAX_BODY_BYTES)
    if (!bytes) return { ok: false, status: 413 }
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown }
  } catch {
    return { ok: true, value: null }
  }
}
