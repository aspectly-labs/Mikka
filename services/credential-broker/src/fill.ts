import type { IncomingMessage, ServerResponse } from 'node:http'
import { Pool } from 'pg'
import { fillCredential } from '../../../lib/credentials/broker'
import { verifyAppOidc } from './app-oidc'
import { credentialBody, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import { credentialRuntimeEnvironment } from '@mikka/protocol/credential-identity'
import { awsKms } from '@mikka/credential-security/kms'
import { brokerEnv, readBrokerEnv } from './env'

const pool = new Pool({ connectionString: readBrokerEnv('MIKKA_DATABASE_URL'), max: 3, connectionTimeoutMillis: 10_000 })
async function fill(request: IncomingMessage, response: ServerResponse, privateTransport: boolean) {
  let result: Response
  try {
    if (request.method !== 'POST') throw new CredentialError('credential_denied', 404)
    if (privateTransport) {
      if (!credentialRuntimeEnvironment(brokerEnv())) throw new CredentialError('credential_denied', 403)
    } else {
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]
      if (!token) throw new CredentialError('credential_denied', 403)
      await verifyAppOidc(token, readBrokerEnv('VERCEL_ENV'))
    }
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 12_288) throw new CredentialError('credential_body_too_large', 413)
      chunks.push(Buffer.from(chunk))
    }
    const body = Buffer.concat(chunks)
    let input: unknown
    try { input = await credentialBody(new Request('https://broker.invalid/api/fill', { method: 'POST', headers: { 'content-type': String(request.headers['content-type'] ?? '') }, body })) }
    finally { body.fill(0); for (const chunk of chunks) chunk.fill(0) }
    if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'lease' || typeof (input as { lease?: unknown }).lease !== 'string') throw new CredentialError('credential_denied', 404)
    result = Response.json(await fillCredential(pool, (input as { lease: string }).lease, { kms: awsKms('broker', brokerEnv()) }), { headers: privateHeaders })
  } catch (error) { result = credentialFailure(error) }
  response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(await result.text())
}

export default function handler(request: IncomingMessage, response: ServerResponse) {
  return fill(request, response, false)
}

/** Only the private Cloudflare Node server routes to this handler. */
export function handlePrivateFill(request: IncomingMessage, response: ServerResponse) {
  return fill(request, response, true)
}
