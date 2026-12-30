/** Every device credential, local model and session belongs to this exact
 * origin and application path. Never infer the issuer from a token. */
export const CLOUD_SERVER = 'https://app.aspectlylabs.com/mikka'

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}

export function canonicalDeviceServer(input: string): string {
  const url = URL.parse(input)
  if (!url || url.username || url.password || url.search || url.hash ||
    (url.protocol !== 'https:' && (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))
    throw new Error('Invalid device server')
  return trimTrailingSlashes(url.href)
}
