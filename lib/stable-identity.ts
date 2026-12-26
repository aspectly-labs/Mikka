import { createHash } from 'node:crypto'

export function stableIdentity(seed: string) {
  const digest = createHash('sha256').update(seed).digest('hex')
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
  return { digest, id }
}
