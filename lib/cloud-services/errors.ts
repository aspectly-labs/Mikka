import { CodedError } from '@mikka/protocol/coded-error'

export const CLOUD_ERROR_STATUS = Object.freeze({
  cloud_invalid_request: 400,
  cloud_not_connected: 401,
  cloud_server_revoked: 401,
  cloud_quota_exhausted: 402,
  cloud_access_denied: 403,
  cloud_scope_missing: 403,
  cloud_rate_limited: 429,
  cloud_unavailable: 503,
})
export type CloudErrorCode = keyof typeof CLOUD_ERROR_STATUS
export type CloudErrorDetail = 'configuration' | 'network' | 'response' | 'protocol' | 'state' | 'origin' | 'session' | 'administrator' | 'storage' | 'refresh_uncertain'
export class CloudServiceError extends CodedError<CloudErrorCode, CloudErrorDetail> {
  constructor(code: CloudErrorCode, detail?: CloudErrorDetail, cause?: unknown) { super(code, { detail, cause }) }
}
export function cloudErrorCode(value: unknown): CloudErrorCode | null {
  return typeof value === 'string' && Object.hasOwn(CLOUD_ERROR_STATUS, value) ? value as CloudErrorCode : null
}
export function cloudErrorStatus(code: CloudErrorCode) {
  return CLOUD_ERROR_STATUS[code]
}
