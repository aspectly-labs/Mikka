import 'server-only'
import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  OPEN_ARTIFACT_BRIDGE_MAX_SKEW_SECONDS,
  OPEN_ARTIFACT_BRIDGE_SIGNATURE_HEADER,
  OPEN_ARTIFACT_BRIDGE_SIGNATURE_PREFIX,
  OPEN_ARTIFACT_BRIDGE_TIMESTAMP_HEADER,
} from '@mikka/protocol/open-artifact'
import type { WebhookVerifyResult } from '@/lib/primitives/define-route'
import { readOpenArtifactConfig } from './open-artifact-config'

export const OPEN_ARTIFACT_BRIDGE_MAX_BODY_BYTES = 262_144

const TIMESTAMP_PATTERN = /^\d{9,12}$/
const SIGNATURE_HEX_PATTERN = /^[0-9a-f]{64}$/i

export interface VerifiedOpenArtifactBridgeRequest {
  rawBody: string
  json: unknown
  timestamp: number
}

type BridgeSignatureVerifyResult =
  | { ok: true; timestamp: number }
  | {
      ok: false
      reason:
        | 'missing_secret'
        | 'missing_headers'
        | 'invalid_timestamp'
        | 'timestamp_out_of_window'
        | 'invalid_signature'
    }

type ParsedSignatureHeaders =
  | { ok: true; timestampRaw: string; timestamp: number; actualHex: string }
  | { ok: false; reason: 'missing_headers' | 'invalid_timestamp' | 'timestamp_out_of_window' | 'invalid_signature' }

function parseBridgeSignatureHeaders(input: {
  timestampHeader: string | null | undefined
  signatureHeader: string | null | undefined
  nowSeconds?: number
  maxSkewSeconds?: number
}): ParsedSignatureHeaders {
  const timestampRaw = input.timestampHeader?.trim() ?? ''
  const signatureRaw = input.signatureHeader?.trim() ?? ''
  if (!timestampRaw || !signatureRaw) return { ok: false, reason: 'missing_headers' }
  if (!TIMESTAMP_PATTERN.test(timestampRaw)) return { ok: false, reason: 'invalid_timestamp' }

  const timestamp = Number(timestampRaw)
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return { ok: false, reason: 'invalid_timestamp' }
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  const maxSkew = input.maxSkewSeconds ?? OPEN_ARTIFACT_BRIDGE_MAX_SKEW_SECONDS
  if (Math.abs(now - timestamp) > maxSkew) {
    return { ok: false, reason: 'timestamp_out_of_window' }
  }

  if (!signatureRaw.startsWith(OPEN_ARTIFACT_BRIDGE_SIGNATURE_PREFIX)) {
    return { ok: false, reason: 'invalid_signature' }
  }
  const actualHex = signatureRaw.slice(OPEN_ARTIFACT_BRIDGE_SIGNATURE_PREFIX.length)
  if (!SIGNATURE_HEX_PATTERN.test(actualHex)) {
    return { ok: false, reason: 'invalid_signature' }
  }
  return { ok: true, timestampRaw, timestamp, actualHex }
}

export function signOpenArtifactBridgePayload(
  rawBody: string,
  secret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): { timestamp: string; signature: string } {
  const timestamp = String(Math.trunc(timestampSeconds))
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  return {
    timestamp,
    signature: `${OPEN_ARTIFACT_BRIDGE_SIGNATURE_PREFIX}${digest}`,
  }
}

export function verifyOpenArtifactBridgeSignature(input: {
  rawBody: string
  timestampHeader: string | null | undefined
  signatureHeader: string | null | undefined
  secret: string | null | undefined
  nowSeconds?: number
  maxSkewSeconds?: number
}): BridgeSignatureVerifyResult {
  if (!input.secret) return { ok: false, reason: 'missing_secret' }
  const parsed = parseBridgeSignatureHeaders(input)
  if (!parsed.ok) return parsed

  const expectedHex = createHmac('sha256', input.secret)
    .update(`${parsed.timestampRaw}.${input.rawBody}`)
    .digest('hex')
  const actualBuf = Buffer.from(parsed.actualHex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid_signature' }
  }
  return { ok: true, timestamp: parsed.timestamp }
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // boundary-fallback: cancelling an oversized HTTP body stream can reject if peer already aborted
        })
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export async function verifyOpenArtifactBridgeHttpRequest(
  request: Request,
  options: {
    env?: Readonly<Record<string, string | undefined>>
    nowSeconds?: number
    maxSkewSeconds?: number
  } = {},
): Promise<WebhookVerifyResult<VerifiedOpenArtifactBridgeRequest>> {
  const config = readOpenArtifactConfig(options.env)
  if (!config.bridgeSecret) {
    return { ok: false, status: 503, error: 'openArtifactBridgeNotConfigured' }
  }
  const timestampHeader = request.headers.get(OPEN_ARTIFACT_BRIDGE_TIMESTAMP_HEADER)
  const signatureHeader = request.headers.get(OPEN_ARTIFACT_BRIDGE_SIGNATURE_HEADER)
  // Reject unsigned, malformed, or expired requests before reading any body bytes.
  if (
    !parseBridgeSignatureHeaders({
      timestampHeader,
      signatureHeader,
      nowSeconds: options.nowSeconds,
      maxSkewSeconds: options.maxSkewSeconds,
    }).ok
  ) {
    return { ok: false, status: 401, error: 'invalidBridgeSignature' }
  }
  const rawBody = await readBoundedText(request, OPEN_ARTIFACT_BRIDGE_MAX_BODY_BYTES)
  if (rawBody === null) {
    return { ok: false, status: 413, error: 'payloadTooLarge' }
  }
  const verified = verifyOpenArtifactBridgeSignature({
    rawBody,
    timestampHeader,
    signatureHeader,
    secret: config.bridgeSecret,
    nowSeconds: options.nowSeconds,
    maxSkewSeconds: options.maxSkewSeconds,
  })
  if (!verified.ok) {
    return { ok: false, status: 401, error: 'invalidBridgeSignature' }
  }
  let json: unknown
  try {
    json = JSON.parse(rawBody)
  } catch {
    return { ok: false, status: 400, error: 'invalidJson' }
  }
  return {
    ok: true,
    payload: {
      rawBody,
      json,
      timestamp: verified.timestamp,
    },
  }
}
