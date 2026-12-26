import { readEnv } from '@/lib/env/server'

export function composioCallbackVerifierURL(baseURL: string | undefined, basePath = '') {
  if (!baseURL) return undefined
  const origin = URL.parse(baseURL)?.origin
  if (!origin) return undefined
  return URL.parse(`${basePath.replace(/\/$/, '')}/api/integrations/composio/callback`, origin)?.toString()
}

export function isComposioCallbackVerifierConfigured(baseURL: string | undefined, basePath = '') {
  const expected = composioCallbackVerifierURL(baseURL, basePath)
  return Boolean(expected && readEnv('COMPOSIO_CALLBACK_VERIFIER_URL') === expected)
}
