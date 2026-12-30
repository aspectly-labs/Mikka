import { classifyProviderFailure, type ProviderFailure, type ProviderFailureCode } from '@mikka/protocol/provider-failure'
import { captureRunFailure, failureFrom, type RunFailureContext } from '@mikka/protocol/run-failure'

// Official app-server 0.163.0 ErrorNotification/TurnError schema. Native
// messages and additionalDetails are intentionally never retained or logged.
const ERROR_CLASSES = [
  'contextWindowExceeded', 'sessionBudgetExceeded', 'usageLimitExceeded', 'rateLimitExceeded',
  'flexUnavailable', 'serverOverloaded', 'cyberPolicy', 'misalignmentPolicyViolation',
  'tooManyDenials', 'internalServerError', 'unauthorized', 'badRequest',
  'threadRollbackFailed', 'sandboxError', 'other',
] as const
const HTTP_CLASSES = [
  'httpConnectionFailed', 'responseStreamConnectionFailed',
  'responseStreamDisconnected', 'responseTooManyFailedAttempts',
] as const

type Category = typeof ERROR_CLASSES[number] | typeof HTTP_CLASSES[number] | 'activeTurnNotSteerable' | 'unknown' | 'rpc_refused' | 'cli_exited_early'
export interface CodexFailureInfo { category: Category; httpStatus?: number; rpcCode?: number }
export type CodexFailurePhase = 'error_notification' | 'turn_completed' | 'turn_start' | 'child_exit'

const PROVIDER_CODES: Partial<Record<Category, ProviderFailureCode>> = {
  unauthorized: 'authentication_failed', rateLimitExceeded: 'rate_limit',
  serverOverloaded: 'overloaded', flexUnavailable: 'overloaded', internalServerError: 'server_error',
  httpConnectionFailed: 'connection_error', responseStreamConnectionFailed: 'connection_error',
  responseStreamDisconnected: 'connection_error', responseTooManyFailedAttempts: 'connection_error',
}
const RUN_ONLY_CODES: Partial<Record<Category, string>> = {
  usageLimitExceeded: 'usage_limit_exceeded', contextWindowExceeded: 'context_window_exceeded',
}
const API_PREFIX = /^(?:stream disconnected before completion:\s*)?(?:unexpected status|HTTP status|API Error:)\s*([1-5]\d{2})\b[ :,-]*([\s\S]*)$/i

/** Project unknown protocol values onto fixed names and bounded numbers only. */
export function codexFailureInfo(error: unknown): CodexFailureInfo {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {}
  const info = value.codexErrorInfo
  for (const category of ERROR_CLASSES) if (info === category) return { category }
  if (info && typeof info === 'object') {
    const active = (info as Record<string, unknown>).activeTurnNotSteerable
    if (active && typeof active === 'object') return { category: 'activeTurnNotSteerable' }
  }
  if (info && typeof info === 'object') for (const category of HTTP_CLASSES) {
    const detail = (info as Record<string, unknown>)[category]
    if (!detail || typeof detail !== 'object') continue
    const status = (detail as Record<string, unknown>).httpStatusCode
    return { category, ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {}) }
  }
  const code = value.code
  return typeof code === 'number' && Number.isInteger(code) && code >= -2147483648 && code <= 2147483647
    ? { category: 'rpc_refused', rpcCode: code } : { category: 'unknown' }
}

/** Run and provider failures share the TurnError. Subscription warnings describe the outer RPC. */
export function codexTurnFailure(error: unknown, context: RunFailureContext) {
  const info = codexFailureInfo(error)
  if (!error || typeof error !== 'object') return { info, failureDetails: captureRunFailure(error, context), providerFailure: undefined }
  const outer = error as Record<string, unknown>
  const data = outer.data
  const value = data && typeof data === 'object' && 'codexErrorInfo' in data ? data as Record<string, unknown> : outer
  const { category, httpStatus } = value === outer ? info : codexFailureInfo(value)
  const providerCode = PROVIDER_CODES[category]

  // A turn/start rejection can put the native API diagnostic on the RPC itself.
  const { message } = value
  const text = typeof message === 'string' ? message : typeof outer.message === 'string' ? outer.message : ''
  const [, statusText, body] = API_PREFIX.exec(text) ?? []
  const prefixStatus = statusText ? Number(statusText) : undefined
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  const responseBody = start >= 0 && end >= start ? text.slice(start, end + 1) : undefined

  const refusal = prefixStatus !== undefined && prefixStatus >= 400
  const status = httpStatus ?? (refusal ? prefixStatus : undefined)
  const code = providerCode ?? RUN_ONLY_CODES[category]
  const failureDetails = captureRunFailure(failureFrom(error) ? error : {
    provider: 'codex', status, cause: error,
    // A concrete HTTP refusal takes precedence over a generic connection label.
    code: status !== undefined && code === 'connection_error' ? undefined : code,
    message: refusal ? `API Error: ${prefixStatus} ${body}` : undefined,
    responseBody: refusal ? responseBody : undefined,
  }, context)

  const useNative = ['unknown', 'other', 'rpc_refused', 'badRequest'].includes(category)
  let providerFailure: ProviderFailure | undefined
  if (useNative && !prefixStatus) providerFailure = classifyProviderFailure(value)
  else if (useNative || providerCode === 'connection_error') {
    providerFailure = classifyProviderFailure({ status: httpStatus ?? prefixStatus, code: providerCode, responseBody })
  } else if (providerCode) providerFailure = classifyProviderFailure({ code: providerCode })
  if (category === 'badRequest' && providerFailure?.kind !== 'model') providerFailure = undefined
  return { info, failureDetails, providerFailure }
}

/** Only the classifier's fixed fields may enter the run's owner-facing error. */
export function codexFailureMessage(phase: CodexFailurePhase, info: CodexFailureInfo): string {
  return `Codex subscription execution failed (${phase}: ${info.category}${info.httpStatus === undefined ? '' : `; HTTP ${info.httpStatus}`}${info.rpcCode === undefined ? '' : `; RPC ${info.rpcCode}`})`
}
